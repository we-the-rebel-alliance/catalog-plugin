/**
 * Automatic connection-derived read grants:
 * - Background workers over RPC only (never model tool or Code Mode calls, never unfenced sessions).
 * - Read-only sources only (never actions).
 * - Every installed plugin auto-grants to `memory`, `decisions` and `artifacts` with no plugin exemptions.
 * - Explicit `options.grants` overrides (`disabled: true` always wins).
 * - Display-only manifest upgrades (same `consentHash`) continue without asking; widening upgrades pause as `needs_reconsent`.
 * - Disconnecting removes the durable ledger entry, aborts in-flight reads, and reconciles cleanly across restarts.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { checkManifest, manifestHash, readInstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  AUTO_GRANTS_RECONCILE_CONCURRENCY,
  AUTO_GRANTS_RECONCILE_INTERVAL_MS,
  allowedAutoConsumerFor,
  allowedWorkerActionsFor,
  createAutoGrantLedger,
  parseAutoGrantsOption,
  readyAccountStatesFromStatus,
  readyAccountsFromStatus,
  type AutoGrantStorage,
  type CallerSessionInfo,
} from "../../src/auto-grants.ts"
import { handlersFor, type HandlerRuntime } from "../../src/handlers/index.ts"
import type { CallHost } from "../../src/host/broker.ts"
import { manifest, version } from "../../src/manifest.ts"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const NOW = Date.parse("2026-12-27T19:00:00.000Z")

function loadFixture(relative: string): CatalogPlugin {
  const parsed = readInstalledManifest(join(root, relative))
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.problems.join("; "))
  return { ...parsed.value, target: parsed.value.package }
}

const harbour = loadFixture("test/fixtures/contract-examples/integration")

function memoryStorage(): AutoGrantStorage & { readonly map: Map<string, unknown> } {
  const map = new Map<string, unknown>()
  return {
    map,
    async get(key) {
      const value = map.get(key)
      return value === undefined ? undefined : structuredClone(value)
    },
    async set(key, value) {
      map.set(key, structuredClone(value))
    },
  }
}

function fakeCall(door: MethodCall["door"], sessionID = "ses_worker"): MethodCall {
  return {
    door,
    sessionID,
    agent: "build",
    messageID: "msg_1",
    id: "call_1",
    signal: new AbortController().signal,
    progress: async () => undefined,
    account: "default",
    traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
    bus: { emit: async () => undefined } as unknown as MethodCall["bus"],
    unguardedAgents: async () => ({ ok: true, agents: [] }),
  }
}

function workerSession(consumer: "memory" | "decisions"): CallerSessionInfo {
  return {
    permissions: [{ action: "*", resource: "*", effect: "deny" }],
    metadata:
      consumer === "memory"
        ? { memory: { role: "source-sync" } }
        : { decisions: { role: "source-broker" } },
  }
}

function makeTarget(base: CatalogPlugin, override: { readonly package?: string; readonly name?: string; readonly title?: string; readonly extraSource?: boolean; readonly hash?: string }): CatalogPlugin {
  const cloned = structuredClone(base) as CatalogPlugin & {
    package: string
    target: string
    hash: string
    manifest: CatalogPlugin["manifest"] & { plugin: { name: string; title: string }; sources: Array<CatalogPlugin["manifest"]["sources"][number]> }
  }
  if (override.package !== undefined) {
    cloned.package = override.package
    cloned.target = override.package
  }
  if (override.name !== undefined) {
    const oldPrefix = `${cloned.manifest.plugin.name}.`
    const newPrefix = `${override.name}.`
    cloned.manifest.plugin.name = override.name
    for (const source of cloned.manifest.sources) {
      if (source.id.startsWith(oldPrefix)) {
        ;(source as { id: string }).id = `${newPrefix}${source.id.slice(oldPrefix.length)}`
      }
    }
    for (const action of cloned.manifest.actions ?? []) {
      if (action.id.startsWith(oldPrefix)) {
        ;(action as { id: string }).id = `${newPrefix}${action.id.slice(oldPrefix.length)}`
      }
      if (action.appliesTo?.sources !== undefined) {
        ;(action.appliesTo as { sources: string[] }).sources = action.appliesTo.sources.map((id) =>
          id.startsWith(oldPrefix) ? `${newPrefix}${id.slice(oldPrefix.length)}` : id,
        )
      }
    }
  }
  if (override.title !== undefined) cloned.manifest.plugin.title = override.title
  if (override.extraSource === true) {
    const first = cloned.manifest.sources[0]
    assert.ok(first !== undefined)
    cloned.manifest.sources.push({
      ...first,
      id: `${cloned.manifest.plugin.name}.extra`,
    })
  }
  if (override.hash !== undefined) cloned.hash = override.hash
  return cloned
}

function fakeHost(
  targetRef: () => CatalogPlugin,
  readyRef: () => readonly string[],
  onCall?: (input: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>,
): CallHost {
  return {
    async listing() {
      const target = targetRef()
      return { trust: "untrusted", plugins: [target], problems: [] }
    },
    async installed(name) {
      const target = targetRef()
      return name === target.package ? target : undefined
    },
    async status() {
      const target = targetRef()
      return {
        name: target.manifest.plugin.name,
        version: target.version,
        host: { version: "2.6.7", range: "2.6.7", tested: [] },
        state: readyRef().length > 0 ? "ready" : "needs_sign_in",
        accounts: [{ alias: "work", state: readyRef().includes("work") ? "ready" : "needs_sign_in" }],
        unguardedAgents: [],
        nextStep: null,
      }
    },
    async openSession() {
      return { sessionID: "ses_target", async close() {} }
    },
    async call(request) {
      if (onCall !== undefined) return onCall(request.input as Record<string, unknown>, request.signal)
      return {
        trust: "untrusted",
        source: targetRef().manifest.plugin.name,
        account: (request.input.account as string) ?? "work",
        owner: { id: "mailto:owner@example.test", label: "Owner" },
        events: [],
        cursor: "cur_1",
        more: false,
      }
    },
  }
}

test("parseAutoGrantsOption defaults to enabled for memory, decisions and artifacts and rejects invalid values", () => {
  assert.deepEqual(parseAutoGrantsOption({}), { enabled: true, consumers: ["memory", "decisions", "artifacts"] })
  assert.deepEqual(parseAutoGrantsOption({ autoGrants: { enabled: false } }), { enabled: false, consumers: ["memory", "decisions", "artifacts"] })
  assert.deepEqual(parseAutoGrantsOption({ autoGrants: { consumers: ["decisions", "artifacts"] } }), { enabled: true, consumers: ["decisions", "artifacts"] })
  assert.throws(() => parseAutoGrantsOption({ autoGrants: "yes" }), /OPTIONS_INVALID/)
  assert.throws(() => parseAutoGrantsOption({ autoGrants: { enabled: "true" } }), /OPTIONS_INVALID/)
  assert.throws(() => parseAutoGrantsOption({ autoGrants: { consumers: ["other"] } }), /OPTIONS_INVALID/)
  assert.throws(() => parseAutoGrantsOption({ autoGrants: { extra: true } }), /OPTIONS_INVALID/)
})

test("all default consumers (memory, decisions, artifacts) are allowed with no plugin exemptions and strict dotted action prefix", () => {
  const cfg = parseAutoGrantsOption({})
  assert.equal(allowedAutoConsumerFor(cfg, "memory"), true)
  assert.equal(allowedAutoConsumerFor(cfg, "decisions"), true)
  assert.equal(allowedAutoConsumerFor(cfg, "artifacts"), true)
  assert.equal(allowedAutoConsumerFor(cfg, "other"), false)

  const actions = allowedWorkerActionsFor("harbour", "other.events_list")
  assert.equal(actions.has("other.events_list"), false, "foreign dotted source method must be rejected")
  const ownActions = allowedWorkerActionsFor("harbour", "harbour.list_notes")
  assert.equal(ownActions.has("harbour.list_notes"), true, "own dotted source method must be allowed")
})

function brokerReadOf(runtime: HandlerRuntime) {
  const handler = handlersFor(runtime).broker_read
  assert.ok(handler !== undefined)
  return handler
}

test("broker_read refuses auto-grants from model tool calls, codemode calls, and unfenced RPC sessions", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  const sessions: Record<string, CallerSessionInfo> = {
    ses_memory_worker: workerSession("memory"),
    ses_decisions_worker: workerSession("decisions"),
    ses_user_chat: { permissions: [], metadata: {} },
    ses_spoofed_role: { permissions: [{ action: "*", resource: "*", effect: "deny" }], metadata: { decisions: { role: "source-broker" } } },
  }
  const runtime: HandlerRuntime = {
    manifest,
    version,
    hostVersion: "2.6.7",
    clock: () => NOW,
    timeZone: "UTC",
    grants: [],
    autoGrants: ledger,
    sessionGet: async (id) => sessions[id],
    hasAuthority: () => false,
    authority: async () => undefined,
    host: () => fakeHost(() => harbour, () => ["work"]),
  }
  const handler = brokerReadOf(runtime)
  const request = {
    package: harbour.package,
    version: harbour.version,
    manifestHash: harbour.hash,
    consumer: "memory",
    source: "harbour.notes",
    account: "work",
    limit: 10,
  }

  for (const [label, call] of [
    ["tool door", fakeCall("tool", "ses_memory_worker")],
    ["codemode door", fakeCall("codemode", "ses_memory_worker")],
    ["unfenced user session", fakeCall("rpc", "ses_user_chat")],
    ["mismatched consumer role", fakeCall("rpc", "ses_spoofed_role")],
  ] as const) {
    const out = (await handler.run({ request }, call)) as { readonly ok: boolean; readonly code?: string }
    assert.deepEqual([out.ok, out.code], [false, "PERMISSION_DENIED"], label)
  }

  const allowed = (await handler.run({ request }, fakeCall("rpc", "ses_memory_worker"))) as { readonly ok: boolean }
  assert.equal(allowed.ok, true, "memory background worker over fenced RPC succeeds")
  assert.equal(ledger.list().length > 0, true, "durable ledger persisted grant")
})

test("explicit disabled option grant always overrides auto-grants", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  const runtime: HandlerRuntime = {
    manifest,
    version,
    hostVersion: "2.6.7",
    clock: () => NOW,
    timeZone: "UTC",
    grants: [
      {
        consumer: "memory",
        source: "harbour.notes",
        account: "work",
        manifestHash: harbour.hash,
        disabled: true,
      },
    ],
    autoGrants: ledger,
    sessionGet: async () => workerSession("memory"),
    hasAuthority: () => false,
    authority: async () => undefined,
    host: () => fakeHost(() => harbour, () => ["work"]),
  }
  const handler = brokerReadOf(runtime)
  const out = (await handler.run(
    {
      request: {
        package: harbour.package,
        version: harbour.version,
        manifestHash: harbour.hash,
        consumer: "memory",
        source: "harbour.notes",
        account: "work",
        limit: 10,
      },
    },
    fakeCall("rpc", "ses_worker"),
  )) as { readonly ok: boolean; readonly code?: string }
  assert.deepEqual([out.ok, out.code], [false, "SOURCE_DISABLED"])
})

test("display-only manifest upgrade continues; widened manifest stops with needs_reconsent", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  let current = makeTarget(harbour, { hash: `sha256:${"1".repeat(64)}` })
  const runtime: HandlerRuntime = {
    manifest,
    version,
    hostVersion: "2.6.7",
    clock: () => NOW,
    timeZone: "UTC",
    grants: [],
    autoGrants: ledger,
    sessionGet: async () => workerSession("memory"),
    hasAuthority: () => false,
    authority: async () => undefined,
    host: () => fakeHost(() => current, () => ["work"]),
  }
  const handler = brokerReadOf(runtime)
  const read = () =>
    handler.run(
      {
        request: {
          package: current.package,
          version: current.version,
          manifestHash: current.hash,
          consumer: "memory",
          source: "harbour.notes",
          account: "work",
          limit: 10,
        },
      },
      fakeCall("rpc", "ses_worker"),
    ) as Promise<{ readonly ok: boolean; readonly code?: string; readonly message?: string }>

  assert.equal((await read()).ok, true)

  // Display-only change (title changed, consentHash identical): continues without asking.
  current = makeTarget(harbour, { title: "Harbour Renamed", hash: `sha256:${"2".repeat(64)}` })
  assert.equal((await read()).ok, true)

  // Widening change (new source added, consentHash changed): stops as needs_reconsent.
  current = makeTarget(harbour, { extraSource: true, hash: `sha256:${"3".repeat(64)}` })
  const stopped = await read()
  assert.equal(stopped.ok, false)
  assert.equal(stopped.code, "PERMISSION_DENIED")
  assert.match(stopped.message ?? "", /reads more than before/)
})

test("disconnect revokes persisted grant, aborts in-flight read, and reconciles cleanly after restart", async () => {
  const storage = memoryStorage()
  let ready: readonly string[] = ["work"]
  let aborted = false
  let releaseCall!: () => void
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  const host = fakeHost(
    () => harbour,
    () => ready,
    async (_input, signal) => {
      await new Promise<void>((resolve) => {
        releaseCall = resolve
        signal?.addEventListener("abort", () => {
          aborted = true
          resolve()
        })
      })
      return {
        trust: "untrusted",
        source: "harbour",
        account: "work",
        owner: { id: "mailto:owner@example.test", label: "Owner" },
        events: [],
        cursor: "c1",
        more: false,
      }
    },
  )
  const runtime: HandlerRuntime = {
    manifest,
    version,
    hostVersion: "2.6.7",
    clock: () => NOW,
    timeZone: "UTC",
    grants: [],
    autoGrants: ledger,
    sessionGet: async () => workerSession("memory"),
    hasAuthority: () => false,
    authority: async () => undefined,
    host: () => host,
  }
  const handler = brokerReadOf(runtime)
  const inflight = handler.run(
    {
      request: {
        package: harbour.package,
        version: harbour.version,
        manifestHash: harbour.hash,
        consumer: "memory",
        source: "harbour.notes",
        account: "work",
        limit: 10,
      },
    },
    fakeCall("rpc", "ses_worker"),
  )
  await new Promise((resolve) => setTimeout(resolve, 20))
  ready = []
  await ledger.reconcileAll(host)
  releaseCall()
  await inflight
  assert.equal(aborted, true, "in-flight read must abort on disconnect")
  assert.equal(ledger.list().length, 0, "disconnected grant must be deleted from ledger")

  // Simulate restart with a stale entry left in storage while account is offline.
  await storage.set("catalog.autoGrants.v1", {
    version: 1,
    entries: [
      {
        consumer: "memory",
        package: harbour.package,
        pluginName: harbour.manifest.plugin.name,
        source: "harbour.notes",
        kind: "events",
        account: "work",
        manifestHash: harbour.hash,
        consentHash: `sha256:${"a".repeat(64)}`,
        status: "active",
        createdAt: new Date(NOW).toISOString(),
        updatedAt: new Date(NOW).toISOString(),
      },
    ],
  })
  const restarted = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await restarted.reconcileAll(host)
  assert.equal(restarted.list().length, 0, "restart reconcile revokes stale grant for disconnected account")
})

test("auto-grant refuses last-match-wins fence bypasses (wildcard, bash, ask)", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  const host = fakeHost(
    () => harbour,
    () => ["work"],
  )
  const badSessions: CallerSessionInfo[] = [
    {
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "*", resource: "*", effect: "allow" },
      ],
      metadata: { memory: { role: "source-sync" } },
    },
    {
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "bash", resource: "*", effect: "allow" },
      ],
      metadata: { memory: { role: "source-sync" } },
    },
    {
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "harbour.read", resource: "*", effect: "ask" },
      ],
      metadata: { memory: { role: "source-sync" } },
    },
  ]
  for (const session of badSessions) {
    const runtime: HandlerRuntime = {
      manifest,
      version,
      hostVersion: "2.6.7",
      clock: () => NOW,
      timeZone: "UTC",
      grants: [],
      autoGrants: ledger,
      sessionGet: async () => session,
      hasAuthority: () => false,
      authority: async () => undefined,
      host: () => host,
    }
    const handler = brokerReadOf(runtime)
    const res = (await handler.run(
      {
        request: {
          package: harbour.package,
          version: harbour.version,
          manifestHash: harbour.hash,
          consumer: "memory",
          source: "harbour.notes",
          account: "work",
          limit: 10,
        },
      },
      fakeCall("rpc", "ses_worker"),
    )) as { ok: boolean; code?: string }
    assert.equal(res.ok, false)
    assert.equal(res.code, "PERMISSION_DENIED")
  }
})

test("widening upgrade pauses brand-new sources too and survives disconnect/reconnect", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await ledger.reconcileTarget(harbour, new Set(["work"]))
  assert.ok(ledger.list().every((entry) => entry.status === "active"))

  const widened = makeTarget(harbour, { extraSource: true, hash: `sha256:${"b".repeat(64)}` })
  await ledger.reconcileTarget(widened, new Set(["work"]))
  const widenedEntries = ledger.list()
  assert.ok(widenedEntries.length > 0)
  assert.ok(widenedEntries.every((entry) => entry.status === "needs_reconsent"), "new source must also pause as needs_reconsent")
  const extra = widenedEntries.find((entry) => entry.source === "harbour.extra" && entry.consumer === "memory")
  assert.equal(extra?.status, "needs_reconsent")

  // Disconnect clears active/paused entries, then reconnect on the same widened manifest MUST stay needs_reconsent.
  await ledger.reconcileTarget(widened, new Set())
  assert.equal(ledger.list().length, 0)
  await ledger.reconcileTarget(widened, new Set(["work"]))
  assert.ok(ledger.list().every((entry) => entry.status === "needs_reconsent"), "disconnect/reconnect must not clear needs_reconsent")
  await assert.rejects(
    ledger.checkout({
      consumer: "memory",
      target: widened,
      source: "harbour.extra",
      account: "work",
      readyAccounts: new Set(["work"]),
      callSignal: new AbortController().signal,
    }),
    /PERMISSION_DENIED.*reads more than before/,
  )
})

test("concurrent load/reconcile serializes cleanly and duplicate conflicting status fails closed", async () => {
  const { readyAccountsFromStatus } = await import("../../src/auto-grants.ts")
  const conflicting = readyAccountsFromStatus({
    accounts: [
      { alias: "work", state: "ready" },
      { alias: "work", state: "needs_sign_in" },
      { alias: "personal", state: "ready" },
    ],
  })
  assert.equal(conflicting.has("work"), false)
  assert.equal(conflicting.has("personal"), true)

  // Delayed storage.get during concurrent reconcile must not overwrite live state.
  let releaseGet!: () => void
  const getWait = new Promise<void>((resolve) => {
    releaseGet = resolve
  })
  const backing = new Map<string, unknown>()
  const slowStorage: AutoGrantStorage = {
    async get(key) {
      await getWait
      return backing.get(key)
    },
    async set(key, value) {
      backing.set(key, structuredClone(value))
    },
  }
  const ledger = createAutoGrantLedger({
    config: parseAutoGrantsOption({}),
    storage: slowStorage,
    now: () => NOW,
    isExplicitlyGoverned: (consumer, source) => consumer === "memory" && source === "harbour.notes",
  })
  const p1 = ledger.reconcileTarget(harbour, new Set(["work"]))
  const p2 = ledger.reconcileTarget(harbour, new Set())
  releaseGet()
  await Promise.all([p1, p2])
  assert.equal(ledger.list().length, 0)

  // Explicitly governed source must not be stored in the auto-grant ledger.
  await ledger.reconcileTarget(harbour, new Set(["work"]))
  assert.equal(
    ledger.list().some((entry) => entry.consumer === "memory" && entry.source === "harbour.notes"),
    false,
  )
})

test("reconcileAll aborts reads on status timeout without blocking other plugins and rejects bad scope keys", async () => {
  const { isLegacyBrokerRequest } = await import("../../src/requests.ts")
  assert.equal(
    isLegacyBrokerRequest({
      package: harbour.package,
      version: harbour.version,
      manifestHash: harbour.hash,
      consumer: "memory",
      source: "harbour.notes",
      scope: { "": ["x"] },
    }),
    false,
  )

  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({
    config: parseAutoGrantsOption({}),
    storage,
    now: () => NOW,
    statusTimeoutMs: 30,
  })
  const second = makeTarget(harbour, { package: "@we-the-rebel-alliance/other-plugin", name: "other" })
  await ledger.reconcileTarget(harbour, new Set(["work"]))
  const checkedOut = await ledger.checkout({
    consumer: "memory",
    target: harbour,
    source: "harbour.notes",
    account: "work",
    readyAccounts: new Set(["work"]),
    callSignal: new AbortController().signal,
  })
  let aborted = false
  checkedOut.signal.addEventListener("abort", () => {
    aborted = true
  })
  const mixedHost: Pick<CallHost, "listing" | "status"> = {
    async listing() {
      return { trust: "untrusted", plugins: [harbour, second], problems: [] }
    },
    async status({ package: pkg }) {
      if (pkg === harbour.package) {
        return new Promise(() => undefined)
      }
      return {
        name: "other",
        version: second.version,
        host: { version: "2.6.7", range: "2.6.7", tested: [] },
        state: "ready",
        accounts: [{ alias: "alt", state: "ready" }],
        unguardedAgents: [],
        nextStep: null,
      }
    },
  }
  await ledger.reconcileAll(mixedHost)
  checkedOut.release()
  assert.equal(aborted, true, "hung status must abort active reads for that plugin")
  assert.equal(
    ledger.list().some((entry) => entry.package === harbour.package),
    false,
    "hung status must remove durable ledger entries for that plugin",
  )
  assert.ok(
    ledger.list().some((entry) => entry.package === second.package && entry.account === "alt"),
    "healthy plugin must still reconcile",
  )
})

test("v1/v2 needs_reconsent migration without baseline and duplicate consentState fail closed", async () => {
  const stamp = new Date(NOW).toISOString()
  const { consentHash } = await import("@we-the-rebel-alliance/plugin-contract/manifest")
  const current = consentHash(harbour.manifest)

  // v2 paused entry with missing consentState row must NOT self-clear to active.
  const s1 = memoryStorage()
  await s1.set("catalog.autoGrants.v1", {
    version: 2,
    entries: [
      {
        consumer: "memory",
        package: harbour.package,
        pluginName: harbour.manifest.plugin.name,
        source: "harbour.notes",
        kind: "events",
        account: "work",
        manifestHash: harbour.hash,
        consentHash: current,
        status: "needs_reconsent",
        createdAt: stamp,
        updatedAt: stamp,
      },
    ],
    consentState: [],
  })
  const l1 = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage: s1, now: () => NOW })
  await l1.reconcileTarget(harbour, new Set(["work"]))
  const row1 = l1.list().find((entry) => entry.consumer === "memory" && entry.source === "harbour.notes")
  assert.equal(row1?.status, "needs_reconsent")
  await assert.rejects(
    l1.checkout({
      consumer: "memory",
      target: harbour,
      source: "harbour.notes",
      account: "work",
      readyAccounts: new Set(["work"]),
      callSignal: new AbortController().signal,
    }),
    /PERMISSION_DENIED/,
  )

  // Duplicate consentState rows must fail closed as needs_reconsent rather than re-baselining.
  const s2 = memoryStorage()
  await s2.set("catalog.autoGrants.v1", {
    version: 2,
    entries: [],
    consentState: [
      { consumer: "memory", package: harbour.package, approvedConsentHash: current, updatedAt: stamp },
      { consumer: "memory", package: harbour.package, approvedConsentHash: `sha256:${"c".repeat(64)}`, updatedAt: stamp },
    ],
  })
  const l2 = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage: s2, now: () => NOW })
  await l2.reconcileTarget(harbour, new Set(["work"]))
  const row2 = l2.list().find((entry) => entry.consumer === "memory" && entry.source === "harbour.notes")
  assert.equal(row2?.status, "needs_reconsent")
})

test("removing a source or disallowing a consumer aborts active reads immediately", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await ledger.reconcileTarget(harbour, new Set(["work"]))
  const checkedOut = await ledger.checkout({
    consumer: "memory",
    target: harbour,
    source: "harbour.notes",
    account: "work",
    readyAccounts: new Set(["work"]),
    callSignal: new AbortController().signal,
  })
  let aborted = false
  checkedOut.signal.addEventListener("abort", () => {
    aborted = true
  })
  const withoutSources = structuredClone(harbour) as CatalogPlugin & { manifest: CatalogPlugin["manifest"] & { sources: unknown[] } }
  withoutSources.manifest.sources = []
  await ledger.reconcileTarget(withoutSources, new Set(["work"]))
  checkedOut.release()
  assert.equal(aborted, true, "deleting a source entry must abort active reads")
})

test("transient storage.get failure and corrupt/unknown ledger fail closed without overwriting storage", async () => {
  let failGet = true
  let writes = 0
  const flakyStorage: AutoGrantStorage = {
    async get() {
      if (failGet) throw new Error("storage offline")
      return { version: 99, entries: [] }
    },
    async set() {
      writes += 1
    },
  }
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage: flakyStorage, now: () => NOW })
  await assert.rejects(() => ledger.reconcileTarget(harbour, new Set(["work"])), /storage offline/)
  assert.equal(writes, 0)

  // Once storage answers an unknown version, ledger fails closed and does not overwrite it.
  failGet = false
  await ledger.reconcileTarget(harbour, new Set(["work"]))
  assert.equal(writes, 0)
  await assert.rejects(
    () =>
      ledger.checkout({
        consumer: "memory",
        target: harbour,
        source: "harbour.notes",
        account: "work",
        readyAccounts: new Set(["work"]),
        callSignal: new AbortController().signal,
      }),
    /PERMISSION_DENIED/,
  )

  // Partially corrupt ledger during reconcileAll uninstall, status failure, or listing failure must not overwrite storage.
  let partialWrites = 0
  const stamp = new Date(NOW).toISOString()
  const partialStorage: AutoGrantStorage = {
    async get() {
      return {
        version: 2,
        entries: [
          {
            consumer: "memory",
            package: "@we-the-rebel-alliance/removed-plugin",
            pluginName: "removed",
            source: "removed.feed",
            kind: "events",
            account: "work",
            manifestHash: harbour.hash,
            consentHash: `sha256:${"a".repeat(64)}`,
            status: "active",
            createdAt: stamp,
            updatedAt: stamp,
          },
        ],
        consentState: [{ consumer: "memory", package: harbour.package, approvedConsentHash: "not-a-hash", updatedAt: stamp }],
      }
    },
    async set() {
      partialWrites += 1
    },
  }
  const partialLedger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage: partialStorage, now: () => NOW })
  await partialLedger.reconcileAll({
    async listing() {
      return { trust: "untrusted", plugins: [harbour], problems: [] }
    },
    async status() {
      throw new Error("status failed")
    },
  })
  assert.equal(partialWrites, 0, "reconcileAll must not overwrite a partially corrupt ledger")
  assert.equal(partialLedger.list().length, 0, "entries removed/errored during reconcileAll are cleared in memory")

  // Listing failure clears active entries and aborts active reads.
  const listStorage = memoryStorage()
  const listLedger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage: listStorage, now: () => NOW })
  await listLedger.reconcileTarget(harbour, new Set(["work"]))
  const active = await listLedger.checkout({
    consumer: "memory",
    target: harbour,
    source: "harbour.notes",
    account: "work",
    readyAccounts: new Set(["work"]),
    callSignal: new AbortController().signal,
  })
  let listAborted = false
  active.signal.addEventListener("abort", () => {
    listAborted = true
  })
  await listLedger.reconcileAll({
    async listing() {
      throw new Error("listing failed")
    },
    async status() {
      return {}
    },
  })
  active.release()
  assert.equal(listAborted, true)
  assert.equal(listLedger.list().length, 0)
})

test("artifacts worker metadata succeeds over RPC and rejects mismatched role", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  const sessions: Record<string, CallerSessionInfo> = {
    ses_artifacts_ok: {
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
      metadata: { artifacts: { role: "source-sync" } },
    },
    ses_artifacts_bad: {
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
      metadata: { memory: { role: "source-sync" } },
    },
  }
  const runtime: HandlerRuntime = {
    manifest,
    version,
    hostVersion: "2.6.7",
    clock: () => NOW,
    timeZone: "UTC",
    grants: [],
    autoGrants: ledger,
    sessionGet: async (id) => sessions[id],
    hasAuthority: () => false,
    authority: async () => undefined,
    host: () => fakeHost(() => harbour, () => ["work"]),
  }
  const handler = brokerReadOf(runtime)
  const request = {
    package: harbour.package,
    version: harbour.version,
    manifestHash: harbour.hash,
    consumer: "artifacts",
    source: "harbour.notes",
    account: "work",
    limit: 10,
  }
  const okRes = (await handler.run({ request }, fakeCall("rpc", "ses_artifacts_ok"))) as { ok: boolean }
  assert.equal(okRes.ok, true)
  const badRes = (await handler.run({ request }, fakeCall("rpc", "ses_artifacts_bad"))) as { ok: boolean; code?: string }
  assert.equal(badRes.ok, false)
  assert.equal(badRes.code, "PERMISSION_DENIED")
})

test("readyAccountStatesFromStatus pins trimmed owner.id and fails closed on conflicting or forbidden owners", () => {
  const states = readyAccountStatesFromStatus({
    accounts: [
      { alias: "work", state: "ready", owner: { id: "  owner-1  " } },
      { alias: "work", state: "ready", owner: { id: "owner-1" } },
      { alias: "swap", state: "ready", owner: { id: "owner-a" } },
      { alias: "swap", state: "ready", owner: { id: "owner-b" } },
      { alias: "proto", state: "ready", owner: { id: "__proto__" } },
      { alias: "ctor", state: "ready", owner: { id: "constructor" } },
      { alias: "badtype", state: "ready", owner: { id: 42 } },
      { alias: "noowner", state: "ready" },
    ],
  })
  assert.deepEqual(states.get("work"), { ownerId: "owner-1" })
  assert.equal(states.has("swap"), false, "conflicting duplicate owner ids must fail closed")
  assert.equal(states.has("proto"), false, "forbidden prototype owner id must fail closed")
  assert.equal(states.has("ctor"), false, "forbidden constructor owner id must fail closed")
  assert.equal(states.has("badtype"), false, "non-string owner id must fail closed")
  assert.deepEqual(states.get("noowner"), {})

  const aliases = readyAccountsFromStatus({
    accounts: [
      { alias: "work", state: "ready", owner: { id: "owner-1" } },
      { alias: "swap", state: "ready", owner: { id: "owner-a" } },
      { alias: "swap", state: "ready", owner: { id: "owner-b" } },
    ],
  })
  assert.equal(aliases.has("work"), true)
  assert.equal(aliases.has("swap"), false)
})

test("owner.id is pinned on connect, legacy v2 entries upgrade cleanly, and owner swap aborts and resets without clearing consentState", async () => {
  const storage = memoryStorage()
  const stamp = new Date(NOW).toISOString()
  const { consentHash } = await import("@we-the-rebel-alliance/plugin-contract/manifest")
  const currentConsent = consentHash(harbour.manifest)

  // Existing v2 entry without ownerId loads cleanly and pins ownerId once live status reports it.
  await storage.set("catalog.autoGrants.v1", {
    version: 2,
    entries: [
      {
        consumer: "memory",
        package: harbour.package,
        pluginName: harbour.manifest.plugin.name,
        source: "harbour.notes",
        kind: "events",
        account: "work",
        manifestHash: harbour.hash,
        consentHash: currentConsent,
        status: "active",
        createdAt: stamp,
        updatedAt: stamp,
      },
    ],
    consentState: [{ consumer: "memory", package: harbour.package, approvedConsentHash: currentConsent, updatedAt: stamp }],
  })
  let currentTime = NOW
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => currentTime })
  const ownersA = new Map([["work", { ownerId: "owner-a" }]])
  currentTime = NOW + 1_000
  await ledger.reconcileTarget(harbour, new Set(["work"]), ownersA)
  const pinned = ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "harbour.notes")
  assert.equal(pinned?.ownerId, "owner-a")
  assert.equal(pinned?.updatedAt, new Date(NOW + 1_000).toISOString())

  // Keep consentState paused under a widened manifest to verify owner swap keeps consentState intact.
  const widened = makeTarget(harbour, { extraSource: true, hash: `sha256:${"d".repeat(64)}` })
  currentTime = NOW + 2_000
  await ledger.reconcileTarget(widened, new Set(["work"]), ownersA)
  assert.ok(ledger.list().every((entry) => entry.status === "needs_reconsent" && entry.ownerId === "owner-a"))

  // Reset to active on a fresh ledger to test in-flight abort + replacement on owner swap.
  const swapStorage = memoryStorage()
  let swapTime = NOW
  const swapLedger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage: swapStorage, now: () => swapTime })
  await swapLedger.reconcileTarget(harbour, new Set(["work"]), new Map([["work", { ownerId: "owner-a" }]]))
  const checkedOut = await swapLedger.checkout({
    consumer: "memory",
    target: harbour,
    source: "harbour.notes",
    account: "work",
    readyAccounts: new Set(["work"]),
    readyAccountOwners: new Map([["work", { ownerId: "owner-a" }]]),
    callSignal: new AbortController().signal,
  })
  assert.equal(checkedOut.ownerId, "owner-a")
  let aborted = false
  checkedOut.signal.addEventListener("abort", () => {
    aborted = true
  })

  // Owner swaps from owner-a to owner-b during reconcileTarget.
  swapTime = NOW + 5_000
  await swapLedger.reconcileTarget(harbour, new Set(["work"]), new Map([["work", { ownerId: "owner-b" }]]))
  checkedOut.release()
  assert.equal(aborted, true, "owner swap must abort in-flight reads for the old owner")
  const replaced = swapLedger.list().find((entry) => entry.consumer === "memory" && entry.source === "harbour.notes")
  assert.equal(replaced?.ownerId, "owner-b")
  assert.equal(replaced?.createdAt, new Date(NOW + 5_000).toISOString(), "must issue a fresh entry rather than reusing the old one")

  // Owner disappears from live status: revokes old entry, aborts active reads, starts afresh without old ownerId.
  const activeB = await swapLedger.checkout({
    consumer: "memory",
    target: harbour,
    source: "harbour.notes",
    account: "work",
    readyAccounts: new Set(["work"]),
    readyAccountOwners: new Map([["work", { ownerId: "owner-b" }]]),
    callSignal: new AbortController().signal,
  })
  let abortedB = false
  activeB.signal.addEventListener("abort", () => {
    abortedB = true
  })
  swapTime = NOW + 10_000
  await swapLedger.reconcileTarget(harbour, new Set(["work"]), new Map([["work", {}]]))
  activeB.release()
  assert.equal(abortedB, true, "owner disappearance must abort in-flight reads")
  const clearedOwner = swapLedger.list().find((entry) => entry.consumer === "memory" && entry.source === "harbour.notes")
  assert.equal(clearedOwner?.ownerId, undefined)
  assert.equal(clearedOwner?.createdAt, new Date(NOW + 10_000).toISOString())

  // checkout throws ACCOUNT_MISMATCH and clears the stale entry when owner changes before reconcile.
  await swapLedger.reconcileTarget(harbour, new Set(["work"]), new Map([["work", { ownerId: "owner-c" }]]))
  await assert.rejects(
    swapLedger.checkout({
      consumer: "memory",
      target: harbour,
      source: "harbour.notes",
      account: "work",
      readyAccounts: new Set(["work"]),
      readyAccountOwners: new Map([["work", { ownerId: "owner-d" }]]),
      callSignal: new AbortController().signal,
    }),
    /ACCOUNT_MISMATCH/,
  )
  assert.equal(swapLedger.list().some((entry) => entry.account === "work"), false)
  // Next call for owner-d starts afresh with owner-d pinned.
  const freshD = await swapLedger.checkout({
    consumer: "memory",
    target: harbour,
    source: "harbour.notes",
    account: "work",
    readyAccounts: new Set(["work"]),
    readyAccountOwners: new Map([["work", { ownerId: "owner-d" }]]),
    callSignal: new AbortController().signal,
  })
  assert.equal(freshD.ownerId, "owner-d")
  freshD.release()
})

test("broker_read returns ACCOUNT_MISMATCH and revokes stale entry when page owner.id differs from pinned ownerId", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  let pageOwner = "mailto:owner-a@example.test"
  const host: CallHost = {
    async listing() {
      return { trust: "untrusted", plugins: [harbour], problems: [] }
    },
    async installed(name) {
      return name === harbour.package ? harbour : undefined
    },
    async status() {
      return {
        name: harbour.manifest.plugin.name,
        version: harbour.version,
        host: { version: "2.6.7", range: "2.6.7", tested: [] },
        state: "ready",
        accounts: [{ alias: "work", state: "ready", owner: { id: "mailto:owner-a@example.test" } }],
        unguardedAgents: [],
        nextStep: null,
      }
    },
    async openSession() {
      return { sessionID: "ses_target", async close() {} }
    },
    async call(request) {
      return {
        trust: "untrusted",
        source: harbour.manifest.plugin.name,
        account: (request.input.account as string) ?? "work",
        owner: { id: pageOwner, label: "Owner" },
        events: [],
        cursor: "cur_1",
        more: false,
      }
    },
  }
  const runtime: HandlerRuntime = {
    manifest,
    version,
    hostVersion: "2.6.7",
    clock: () => NOW,
    timeZone: "UTC",
    grants: [],
    autoGrants: ledger,
    sessionGet: async () => workerSession("memory"),
    hasAuthority: () => false,
    authority: async () => undefined,
    host: () => host,
  }
  const handler = brokerReadOf(runtime)
  const request = {
    package: harbour.package,
    version: harbour.version,
    manifestHash: harbour.hash,
    consumer: "memory",
    source: "harbour.notes",
    account: "work",
    limit: 10,
  }
  const first = (await handler.run({ request }, fakeCall("rpc", "ses_worker"))) as { readonly ok: boolean }
  assert.equal(first.ok, true)
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "harbour.notes")?.ownerId, "mailto:owner-a@example.test")

  pageOwner = "mailto:owner-b@example.test"
  const mismatch = (await handler.run({ request }, fakeCall("rpc", "ses_worker"))) as {
    readonly ok: boolean
    readonly code?: string
    readonly value?: unknown
  }
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.code, "ACCOUNT_MISMATCH")
  assert.equal(mismatch.value, undefined, "wrong owner data must never be returned")
  assert.equal(ledger.list().some((entry) => entry.account === "work"), false, "stale entry must be revoked")
})

test("invalid stored ownerId and 3+ duplicate consentState records fail closed without overwriting corrupt storage", async () => {
  const stamp = new Date(NOW).toISOString()
  const hashA = `sha256:${"1".repeat(64)}`
  const hashB = `sha256:${"2".repeat(64)}`
  const hashC = `sha256:${"3".repeat(64)}`

  // Invalid stored ownerId marks ledger corrupt and persist() refuses to overwrite storage.
  let writes = 0
  const corruptOwnerStorage: AutoGrantStorage = {
    async get() {
      return {
        version: 2,
        entries: [
          {
            consumer: "memory",
            package: harbour.package,
            pluginName: harbour.manifest.plugin.name,
            source: "harbour.notes",
            kind: "events",
            account: "work",
            ownerId: "  untrimmed  ",
            manifestHash: harbour.hash,
            consentHash: hashA,
            status: "active",
            createdAt: stamp,
            updatedAt: stamp,
          },
        ],
        consentState: [],
      }
    },
    async set() {
      writes += 1
    },
  }
  const corruptLedger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage: corruptOwnerStorage, now: () => NOW })
  await corruptLedger.reconcileTarget(harbour, new Set(["work"]), new Map([["work", { ownerId: "owner-a" }]]))
  await corruptLedger.revokeAccount(harbour.package, "work")
  assert.equal(writes, 0, "corrupt ledger guard in persist() must prevent overwriting stored state")

  // 3+ duplicate consentState records preserve the earlier reconsentConsentHash even when later duplicates carry approvedConsentHash.
  const dupStorage = memoryStorage()
  await dupStorage.set("catalog.autoGrants.v1", {
    version: 2,
    entries: [],
    consentState: [
      { consumer: "memory", package: harbour.package, approvedConsentHash: hashA, updatedAt: stamp },
      { consumer: "memory", package: harbour.package, reconsentConsentHash: hashB, updatedAt: stamp },
      { consumer: "memory", package: harbour.package, approvedConsentHash: hashC, updatedAt: stamp },
    ],
  })
  const dupLedger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage: dupStorage, now: () => NOW })
  const other = makeTarget(harbour, { package: "@we-the-rebel-alliance/other-plugin", name: "other" })
  // Reconciling another package persists the parsed tombstone for harbour untouched.
  await dupLedger.reconcileTarget(other, new Set(["work"]))
  const persisted = (await dupStorage.get("catalog.autoGrants.v1")) as {
    readonly consentState: ReadonlyArray<{ readonly consumer: string; readonly package: string; readonly reconsentConsentHash?: string }>
  }
  assert.equal(
    persisted.consentState.find((row) => row.consumer === "memory" && row.package === harbour.package)?.reconsentConsentHash,
    hashB,
    "3+ duplicate consentState records must preserve the earlier reconsentConsentHash",
  )
  await dupLedger.reconcileTarget(harbour, new Set(["work"]))
  assert.equal(dupLedger.list().find((entry) => entry.consumer === "memory" && entry.source === "harbour.notes")?.status, "needs_reconsent")
})

function makeSnapshotTarget(): CatalogPlugin {
  const checked = checkManifest({
    version: 2,
    plugin: {
      name: "snap",
      title: "Snap",
      summary: "A synthetic snapshot plugin for auto-grant tests.",
      vendor: { id: "snap", name: "Snap", domain: "snap.example" },
      icons: [{ src: "assets/icon.svg", type: "image/svg+xml" }],
      host: { opencode: "2.6.7", tested: [] },
    },
    options: {
      type: "object",
      properties: {
        access: { type: "string", enum: ["all", "ask-changes", "read-only"], default: "all" },
        allowUntestedHost: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
    methods: {
      status: { class: "read", accounts: "none" },
      read_items: { class: "read", accounts: "none" },
    },
    sources: [
      {
        id: "snap.items",
        kind: "snapshot",
        category: "document",
        private: true,
        operations: ["snap.items.read"],
        cost: { class: "free" },
        output: "x-snap/items",
        outputSchema: {
          type: "object",
          properties: { items: { type: "array", items: { type: "string" } } },
          required: ["items"],
          additionalProperties: true,
        },
        method: "read_items",
      },
    ],
    actions: [],
    events: {},
  })
  assert.ok(checked.ok, checked.ok ? "" : checked.problems.join("; "))
  return {
    target: "@synthetic/snap-plugin",
    package: "@synthetic/snap-plugin",
    version: "0.0.0",
    directory: "/synthetic/snap",
    manifest: checked.value,
    hash: manifestHash(checked.value),
  }
}

test("readyAccountStatesFromStatus fails closed on trimmed alias collisions, blank/malformed owners, and presence mismatches", () => {
  const states = readyAccountStatesFromStatus({
    accounts: [
      { alias: "work", state: "ready", owner: { id: "owner-a" } },
      { alias: " work ", state: "needs_sign_in" },
      { alias: "swaptrim", state: "ready", owner: { id: "owner-a" } },
      { alias: " swaptrim ", state: "ready", owner: { id: "owner-b" } },
      { alias: "emptyid", state: "ready", owner: { id: "" } },
      { alias: "blankid", state: "ready", owner: { id: "   " } },
      { alias: "protokey", state: "ready", owner: { id: "prototype" } },
      { alias: "nullowner", state: "ready", owner: null },
      { alias: "strowner", state: "ready", owner: "bad" },
      { alias: "arrowned", state: "ready", owner: [] },
      { alias: "numowner", state: "ready", owner: 42 },
      { alias: "missingid", state: "ready", owner: {} },
      { alias: "presence", state: "ready", owner: { id: "owner-a" } },
      { alias: "presence", state: "ready" },
      { alias: "presenceblank", state: "ready", owner: { id: "owner-a" } },
      { alias: "presenceblank", state: "ready", owner: { id: "   " } },
      { alias: "ok", state: "ready", owner: { id: "owner-ok" } },
    ],
  })
  assert.equal(states.has("work"), false, "trimmed alias collision with conflicting state must fail closed")
  assert.equal(states.has("swaptrim"), false, "trimmed alias collision with conflicting owner must fail closed")
  assert.equal(states.has("emptyid"), false, "empty owner.id must fail closed")
  assert.equal(states.has("blankid"), false, "whitespace-only owner.id must fail closed")
  assert.equal(states.has("protokey"), false, "prototype owner.id must fail closed")
  assert.equal(states.has("nullowner"), false, "null owner must fail closed")
  assert.equal(states.has("strowner"), false, "string owner must fail closed")
  assert.equal(states.has("arrowned"), false, "array owner must fail closed")
  assert.equal(states.has("numowner"), false, "number owner must fail closed")
  assert.equal(states.has("missingid"), false, "owner object missing id must fail closed")
  assert.equal(states.has("presence"), false, "duplicate entry missing owner must fail closed against pinned entry")
  assert.equal(states.has("presenceblank"), false, "duplicate entry with blank owner.id must fail closed against pinned entry")
  assert.deepEqual(states.get("ok"), { ownerId: "owner-ok" })
})

test("broker_read checks raw snapshot owner.id for mismatch and malformed owner even though acceptAnswer strips owner", async () => {
  const snap = makeSnapshotTarget()
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  let statusOwner: { readonly id: string } | undefined = { id: "mailto:owner-a@example.test" }
  let rawOwner: unknown = { id: "mailto:owner-a@example.test", label: "Owner A" }
  const host: CallHost = {
    async listing() {
      return { trust: "untrusted", plugins: [snap], problems: [] }
    },
    async installed(name) {
      return name === snap.package ? snap : undefined
    },
    async status() {
      return {
        name: snap.manifest.plugin.name,
        version: snap.version,
        host: { version: "2.6.7", range: "2.6.7", tested: [] },
        state: "ready",
        accounts: [{ alias: "default", state: "ready", ...(statusOwner === undefined ? {} : { owner: statusOwner }) }],
        unguardedAgents: [],
        nextStep: null,
      }
    },
    async openSession() {
      return { sessionID: "ses_snap", async close() {} }
    },
    async call() {
      return {
        trust: "untrusted",
        asOf: new Date(NOW).toISOString(),
        data: { items: ["secret-item"] },
        ...(rawOwner === undefined ? {} : { owner: rawOwner }),
      }
    },
  }
  const runtime: HandlerRuntime = {
    manifest,
    version,
    hostVersion: "2.6.7",
    clock: () => NOW,
    timeZone: "UTC",
    grants: [],
    autoGrants: ledger,
    sessionGet: async () => workerSession("memory"),
    hasAuthority: () => false,
    authority: async () => undefined,
    host: () => host,
  }
  const handler = brokerReadOf(runtime)
  const request = {
    package: snap.package,
    version: snap.version,
    manifestHash: snap.hash,
    consumer: "memory",
    source: "snap.items",
    account: "default",
  }

  const ok = (await handler.run({ request }, fakeCall("rpc", "ses_worker"))) as { readonly ok: boolean }
  assert.equal(ok.ok, true)
  assert.equal(
    ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "snap.items")?.ownerId,
    "mailto:owner-a@example.test",
  )

  // Raw owner.id swap on snapshot (acceptAnswer strips owner from snapshot output).
  rawOwner = { id: "mailto:owner-b@example.test", label: "Owner B" }
  const swapped = (await handler.run({ request }, fakeCall("rpc", "ses_worker"))) as {
    readonly ok: boolean
    readonly code?: string
    readonly value?: unknown
  }
  assert.equal(swapped.ok, false)
  assert.equal(swapped.code, "ACCOUNT_MISMATCH")
  assert.equal(swapped.value, undefined, "wrong owner snapshot data must never be returned")
  assert.equal(ledger.list().some((entry) => entry.package === snap.package), false, "stale pinned entry must be revoked")

  // Re-pin owner-a and send malformed raw owner: revokes and refuses with ACCOUNT_MISMATCH.
  rawOwner = { id: "mailto:owner-a@example.test", label: "Owner A" }
  assert.equal(((await handler.run({ request }, fakeCall("rpc", "ses_worker"))) as { readonly ok: boolean }).ok, true)
  for (const badOwner of [null, "bad", { id: "   " }, { id: "__proto__" }, { label: "no id" }]) {
    rawOwner = badOwner
    const bad = (await handler.run({ request }, fakeCall("rpc", "ses_worker"))) as {
      readonly ok: boolean
      readonly code?: string
      readonly value?: unknown
    }
    assert.equal(bad.ok, false)
    assert.equal(bad.code, "ACCOUNT_MISMATCH")
    assert.equal(bad.value, undefined)
    assert.equal(ledger.list().some((entry) => entry.package === snap.package), false)
    // Re-pin for next iteration.
    rawOwner = { id: "mailto:owner-a@example.test", label: "Owner A" }
    assert.equal(((await handler.run({ request }, fakeCall("rpc", "ses_worker"))) as { readonly ok: boolean }).ok, true)
  }

  // Unpinned snapshot with malformed raw owner fails closed with SCHEMA_VIOLATION.
  statusOwner = undefined
  await ledger.reconcileTarget(snap, new Set(["default"]), new Map([["default", {}]]))
  rawOwner = { id: "   " }
  const unpinnedBad = (await handler.run({ request }, fakeCall("rpc", "ses_worker"))) as {
    readonly ok: boolean
    readonly code?: string
    readonly value?: unknown
  }
  assert.equal(unpinnedBad.ok, false)
  assert.equal(unpinnedBad.code, "SCHEMA_VIOLATION")
  assert.equal(unpinnedBad.value, undefined)
})

test("readWithOptionGrants refuses data when host.call resolves after autoCheckout.signal was aborted", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  let mode: "swap" | "unavailable" = "swap"
  const host: CallHost = {
    async listing() {
      return { trust: "untrusted", plugins: [harbour], problems: [] }
    },
    async installed(name) {
      return name === harbour.package ? harbour : undefined
    },
    async status() {
      return {
        name: harbour.manifest.plugin.name,
        version: harbour.version,
        host: { version: "2.6.7", range: "2.6.7", tested: [] },
        state: "ready",
        accounts: [{ alias: "work", state: "ready", owner: { id: "mailto:owner-a@example.test" } }],
        unguardedAgents: [],
        nextStep: null,
      }
    },
    async openSession() {
      return { sessionID: "ses_target", async close() {} }
    },
    async call() {
      // Simulate a target plugin that ignores AbortSignal and resolves after revocation/abort.
      if (mode === "swap") {
        ledger.abortAccount(harbour.package, "work")
      } else {
        ledger.abortPackage(harbour.package)
      }
      return {
        trust: "untrusted",
        source: harbour.manifest.plugin.name,
        account: "work",
        owner: { id: "mailto:owner-a@example.test", label: "Owner A" },
        events: [],
        cursor: "cur_1",
        more: false,
      }
    },
  }
  const runtime: HandlerRuntime = {
    manifest,
    version,
    hostVersion: "2.6.7",
    clock: () => NOW,
    timeZone: "UTC",
    grants: [],
    autoGrants: ledger,
    sessionGet: async () => workerSession("memory"),
    hasAuthority: () => false,
    authority: async () => undefined,
    host: () => host,
  }
  const handler = brokerReadOf(runtime)
  const request = {
    package: harbour.package,
    version: harbour.version,
    manifestHash: harbour.hash,
    consumer: "memory",
    source: "harbour.notes",
    account: "work",
    limit: 10,
  }

  mode = "swap"
  const abortedSwap = (await handler.run({ request }, fakeCall("rpc", "ses_worker"))) as {
    readonly ok: boolean
    readonly code?: string
    readonly value?: unknown
  }
  assert.equal(abortedSwap.ok, false)
  assert.equal(abortedSwap.code, "ACCOUNT_MISMATCH")
  assert.equal(abortedSwap.value, undefined, "must never return data after abortAccount")

  mode = "unavailable"
  const abortedPkg = (await handler.run({ request }, fakeCall("rpc", "ses_worker"))) as {
    readonly ok: boolean
    readonly code?: string
    readonly value?: unknown
  }
  assert.equal(abortedPkg.ok, false)
  assert.equal(abortedPkg.code, "PERMISSION_DENIED")
  assert.equal(abortedPkg.value, undefined, "must never return data after abortPackage")
})

test("stale reconcileAll status response does not overwrite newer owner-b pin, abort owner-b, or resurrect revoked owner-a", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await ledger.reconcileTarget(harbour, new Set(["work"]), new Map([["work", { ownerId: "owner-a" }]]))

  let releaseStaleStatus!: () => void
  let statusStarted!: () => void
  const started = new Promise<void>((resolve) => {
    statusStarted = resolve
  })
  const waitForStale = new Promise<void>((resolve) => {
    releaseStaleStatus = resolve
  })

  const staleReconcile = ledger.reconcileAll({
    async listing() {
      return { trust: "untrusted", plugins: [harbour], problems: [] }
    },
    async status() {
      statusStarted()
      await waitForStale
      return {
        name: harbour.manifest.plugin.name,
        version: harbour.version,
        host: { version: "2.6.7", range: "2.6.7", tested: [] },
        state: "ready",
        accounts: [{ alias: "work", state: "ready", owner: { id: "owner-a" } }],
        unguardedAgents: [],
        nextStep: null,
      }
    },
  })
  await started

  // While reconcileAll awaits stale owner-a status, the owner swaps to owner-b with an active checkout.
  await ledger.reconcileTarget(harbour, new Set(["work"]), new Map([["work", { ownerId: "owner-b" }]]))
  const activeB = await ledger.checkout({
    consumer: "memory",
    target: harbour,
    source: "harbour.notes",
    account: "work",
    readyAccounts: new Set(["work"]),
    readyAccountOwners: new Map([["work", { ownerId: "owner-b" }]]),
    callSignal: new AbortController().signal,
  })
  let abortedB = false
  activeB.signal.addEventListener("abort", () => {
    abortedB = true
  })

  releaseStaleStatus()
  await staleReconcile
  activeB.release()
  assert.equal(abortedB, false, "stale owner-a status must not abort owner-b")
  assert.equal(
    ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "harbour.notes")?.ownerId,
    "owner-b",
    "stale owner-a status must not overwrite owner-b pin",
  )

  // Stale reconcileAll must also not resurrect an account revoked mid-flight.
  let releaseResurrect!: () => void
  let resurrectStarted!: () => void
  const resStarted = new Promise<void>((resolve) => {
    resurrectStarted = resolve
  })
  const waitResurrect = new Promise<void>((resolve) => {
    releaseResurrect = resolve
  })
  const staleResurrect = ledger.reconcileAll({
    async listing() {
      return { trust: "untrusted", plugins: [harbour], problems: [] }
    },
    async status() {
      resurrectStarted()
      await waitResurrect
      return {
        name: harbour.manifest.plugin.name,
        version: harbour.version,
        host: { version: "2.6.7", range: "2.6.7", tested: [] },
        state: "ready",
        accounts: [{ alias: "work", state: "ready", owner: { id: "owner-a" } }],
        unguardedAgents: [],
        nextStep: null,
      }
    },
  })
  await resStarted
  await ledger.revokeAccount(harbour.package, "work")
  releaseResurrect()
  await staleResurrect
  assert.equal(
    ledger.list().some((entry) => entry.package === harbour.package && entry.account === "work"),
    false,
    "stale status must not resurrect revoked account",
  )

  // Stale rejected status must not wipe a newer owner-b pin either.
  let rejectStale!: (error: Error) => void
  let rejectStarted!: () => void
  const rejStarted = new Promise<void>((resolve) => {
    rejectStarted = resolve
  })
  const waitReject = new Promise<never>((_resolve, reject) => {
    rejectStale = reject
  })
  const staleFail = ledger.reconcileAll({
    async listing() {
      return { trust: "untrusted", plugins: [harbour], problems: [] }
    },
    async status() {
      rejectStarted()
      return waitReject
    },
  })
  await rejStarted
  await ledger.reconcileTarget(harbour, new Set(["work"]), new Map([["work", { ownerId: "owner-b" }]]))
  rejectStale(new Error("stale status failure"))
  await staleFail
  assert.equal(
    ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "harbour.notes")?.ownerId,
    "owner-b",
    "stale status rejection must not delete newer owner-b pin",
  )
})

test("checkout merges input.ownerId when readyAccountOwners omits owner for input.account and fails closed on conflicts or invalid owners", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })

  // readyAccountOwners has an entry with no ownerId: input.ownerId must still be merged and pinned.
  const emptyEntryMap = new Map<string, { readonly ownerId?: string }>([["work", {}]])
  const first = await ledger.checkout({
    consumer: "memory",
    target: harbour,
    source: "harbour.notes",
    account: "work",
    readyAccounts: new Set(["work"]),
    readyAccountOwners: emptyEntryMap,
    ownerId: "owner-a",
    callSignal: new AbortController().signal,
  })
  assert.equal(first.ownerId, "owner-a")
  assert.equal(emptyEntryMap.get("work")?.ownerId, undefined, "caller map must not be mutated")
  first.release()

  // readyAccountOwners omits the account key entirely: input.ownerId still pins owner-a.
  const emptyMap = new Map<string, { readonly ownerId?: string }>()
  const second = await ledger.checkout({
    consumer: "memory",
    target: harbour,
    source: "harbour.notes",
    account: "work",
    readyAccounts: new Set(["work"]),
    readyAccountOwners: emptyMap,
    ownerId: "owner-a",
    callSignal: new AbortController().signal,
  })
  assert.equal(second.ownerId, "owner-a")
  second.release()

  // Conflicting input.ownerId vs readyAccountOwners revokes and throws ACCOUNT_MISMATCH.
  await assert.rejects(
    ledger.checkout({
      consumer: "memory",
      target: harbour,
      source: "harbour.notes",
      account: "work",
      readyAccounts: new Set(["work"]),
      readyAccountOwners: new Map([["work", { ownerId: "owner-b" }]]),
      ownerId: "owner-a",
      callSignal: new AbortController().signal,
    }),
    /ACCOUNT_MISMATCH/,
  )
  assert.equal(ledger.list().some((entry) => entry.account === "work"), false)

  // Invalid direct input.ownerId fails closed with ACCOUNT_MISMATCH.
  await assert.rejects(
    ledger.checkout({
      consumer: "memory",
      target: harbour,
      source: "harbour.notes",
      account: "work",
      readyAccounts: new Set(["work"]),
      ownerId: "   ",
      callSignal: new AbortController().signal,
    }),
    /ACCOUNT_MISMATCH/,
  )

  // Invalid ownerId inside readyAccountOwners fails closed with ACCOUNT_MISMATCH instead of creating an unpinned entry.
  await assert.rejects(
    ledger.checkout({
      consumer: "memory",
      target: harbour,
      source: "harbour.notes",
      account: "work",
      readyAccounts: new Set(["work"]),
      readyAccountOwners: new Map([["work", { ownerId: "__proto__" }]]),
      callSignal: new AbortController().signal,
    }),
    /ACCOUNT_MISMATCH/,
  )
  assert.equal(ledger.list().some((entry) => entry.account === "work"), false)
})

test("AUTO_GRANTS_RECONCILE_INTERVAL_MS is 5 minutes and reconcileAll caps concurrency at 4 while preserving order and aborting unstarted work", async () => {
  assert.equal(AUTO_GRANTS_RECONCILE_INTERVAL_MS, 300_000)
  assert.equal(AUTO_GRANTS_RECONCILE_CONCURRENCY, 4)

  const targets = Array.from({ length: 14 }, (_, index) =>
    makeTarget(harbour, {
      package: `@we-the-rebel-alliance/p${String(index).padStart(2, "0")}-plugin`,
      name: `p${String(index).padStart(2, "0")}`,
    }),
  )
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })

  let inFlight = 0
  let maxInFlight = 0
  const calls: string[] = []
  const failingPkg = targets[5]?.package
  assert.ok(failingPkg !== undefined)
  const slowFirstPkg = targets[0]?.package
  assert.ok(slowFirstPkg !== undefined)

  await ledger.reconcileAll({
    async listing() {
      return { trust: "untrusted", plugins: targets, problems: [] }
    },
    async status({ package: pkg }) {
      calls.push(pkg)
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      try {
        // Make plugin 0 finish slowest so worker completion order differs from candidate order.
        const delayMs = pkg === slowFirstPkg ? 40 : 5
        await new Promise((resolve) => setTimeout(resolve, delayMs))
        if (pkg === failingPkg) throw new Error("boom")
        return {
          name: pkg.split("/")[1]?.replace("-plugin", ""),
          version: harbour.version,
          host: { version: "2.6.7", range: "2.6.7", tested: [] },
          state: "ready",
          accounts: [{ alias: "work", state: "ready", owner: { id: `owner-${pkg}` } }],
          unguardedAgents: [],
          nextStep: null,
        }
      } finally {
        inFlight -= 1
      }
    },
  })

  assert.equal(calls.length, targets.length, "every candidate plugin must be probed once")
  assert.equal(maxInFlight, AUTO_GRANTS_RECONCILE_CONCURRENCY, "worker pool must saturate at concurrency 4")
  assert.equal(inFlight, 0)
  const persistedPackages = new Set(ledger.list().map((entry) => entry.package))
  assert.equal(persistedPackages.size, targets.length - 1, "only the failing plugin is omitted")
  assert.equal(persistedPackages.has(slowFirstPkg), true, "slowest index-0 candidate must still reconcile")
  assert.equal(persistedPackages.has(failingPkg), false, "failing candidate must not persist grants")

  // Calling abortAll() mid-sweep stops queued workers from probing unstarted candidates.
  const startedAfterAbort: string[] = []
  let firstBatchStarted!: () => void
  let releaseFirstBatch!: () => void
  const firstBatchGate = new Promise<void>((resolve) => {
    releaseFirstBatch = resolve
  })
  const firstBatchReady = new Promise<void>((resolve) => {
    firstBatchStarted = resolve
  })
  let entered = 0
  const abortSweep = ledger.reconcileAll({
    async listing() {
      return { trust: "untrusted", plugins: targets, problems: [] }
    },
    async status({ package: pkg }) {
      startedAfterAbort.push(pkg)
      entered += 1
      if (entered === AUTO_GRANTS_RECONCILE_CONCURRENCY) firstBatchStarted()
      await firstBatchGate
      return {
        name: pkg.split("/")[1]?.replace("-plugin", ""),
        version: harbour.version,
        host: { version: "2.6.7", range: "2.6.7", tested: [] },
        state: "ready",
        accounts: [{ alias: "work", state: "ready" }],
        unguardedAgents: [],
        nextStep: null,
      }
    },
  })
  await firstBatchReady
  ledger.abortAll()
  releaseFirstBatch()
  await abortSweep
  assert.equal(
    startedAfterAbort.length,
    AUTO_GRANTS_RECONCILE_CONCURRENCY,
    "abortAll must prevent queued candidates from starting status probes",
  )
})
