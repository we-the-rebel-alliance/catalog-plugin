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
import { readInstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  allowedAutoConsumerFor,
  allowedWorkerActionsFor,
  createAutoGrantLedger,
  parseAutoGrantsOption,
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
