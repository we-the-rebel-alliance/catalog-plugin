/**
 * Broker refusals, fallback containment, redaction, identity checks, scope/param selection, cache keys and no-effect proofs.
 *
 * Every test is synthetic: the targets are the repository's copied v2 example manifests, the Brass fixture and a
 * synthetic snapshot manifest; the fake host counts every status call, session and target RPC. A denial must be a
 * BrokerAnswer with no host effect, and the contract's `sourceReader` must not fall through to an embedded read after it.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { BrokerAnswer, BrokerRequest, CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import { sourceReader } from "@we-the-rebel-alliance/plugin-contract/catalog"
import type { HostPrincipal } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { checkManifest, consentHash, manifestHash, readInstalledManifest, type InstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { ReadHost, ReadRequest } from "@we-the-rebel-alliance/plugin-contract/read"
import { parseGrants, selectionFor, type GrantSpec } from "../../src/grants.ts"
import { handlersFor, type HandlerRuntime } from "../../src/handlers/index.ts"
import { createHostAuthorityRegistration, hostAuthorityOf, type HostCursorStore } from "../../src/host/authority.ts"
import type { CallHost } from "../../src/host/broker.ts"
import { catalogReadPolicy, verifiedCaller, type HostAuthoritySource } from "../../src/host/policy.ts"
import { manifest } from "../../src/manifest.ts"
import { cacheKeyFor } from "../support/cache-key.ts"
import { memoryCursorStore } from "../support/cursors.ts"
import { testPolicyHost } from "../support/policy.ts"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const fixtures = join(root, "test", "fixtures")

function installedAt(path: string): CatalogPlugin {
  const loaded = readInstalledManifest(path)
  assert.equal(loaded.ok, true, loaded.ok ? "" : loaded.problems.join("; "))
  if (!loaded.ok) throw new Error("fixture did not install")
  return { target: path, ...loaded.value }
}

const harbour = installedAt(join(fixtures, "contract-examples", "integration"))
const glyph = installedAt(join(fixtures, "contract-examples", "tools"))
const brass = installedAt(join(fixtures, "brass-plugin"))

const snapshotCapabilities = {
  version: 2,
  plugin: {
    name: "snap",
    title: "Snap",
    summary: "A synthetic snapshot plugin for catalogue policy tests.",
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
      scope: { keys: ["spaces", "labels"], describe: "Spaces and labels to read." },
      params: {
        window: { type: "string", relative: true, required: true, describe: "When the snapshot is taken." },
        owner: { type: "string", me: true, describe: "The verified signed-in owner." },
      },
    },
  ],
  actions: [],
  events: {},
}
const snapChecked = checkManifest(snapshotCapabilities)
assert.equal(snapChecked.ok, true, snapChecked.ok ? "" : snapChecked.problems.join("; "))
if (!snapChecked.ok) throw new Error("synthetic snapshot manifest is invalid")
const snap: CatalogPlugin = {
  target: "@synthetic/snap-plugin",
  package: "@synthetic/snap-plugin",
  version: "0.0.0",
  directory: "/synthetic/snap",
  manifest: snapChecked.value,
  hash: manifestHash(snapChecked.value),
}

const fixture = JSON.parse(readFileSync(join(fixtures, "contract-examples", "integration", "fixtures", "conformance.json"), "utf8")) as {
  readonly sources: Readonly<Record<string, { readonly cases: readonly { readonly input: { readonly source?: string }; readonly answer: unknown }[] }>>
}
const harbourPage = fixture.sources["harbour.notes"]?.cases.find((entry) => entry.input.source === "notes" && (entry.answer as { readonly events?: readonly unknown[] }).events?.length === 2)?.answer
const CACHE_KEY = `sha256:${"d".repeat(64)}`
const NOW = Date.parse("2026-12-22T12:00:00.000Z")
const CALLER_PRINCIPAL = "mailto:verified@example.test"
const CALLER_TENANT = "acc_verified"
const TARGETS: readonly CatalogPlugin[] = [snap, harbour, glyph, brass]

function targetFor(packageName: string): CatalogPlugin {
  const found = TARGETS.find((target) => target.package === packageName)
  assert.ok(found !== undefined, `${packageName} is a test target`)
  return found
}

interface Counts {
  status: number
  sessions: number
  calls: readonly Record<string, unknown>[]
  closed: number
}

function fakeHost(target: CatalogPlugin, options: {
  readonly statusError?: unknown
  readonly callError?: unknown
  readonly answer?: (request: Record<string, unknown>) => unknown
  readonly listingProblems?: readonly { readonly target: string; readonly problems: readonly string[] }[]
  readonly accounts?: readonly Record<string, unknown>[]
  readonly afterStatus?: () => void
} = {}) {
  const counts: Counts = { status: 0, sessions: 0, calls: [], closed: 0 }
  const status = {
    name: target.manifest.plugin.name,
    version: target.version,
    host: { version: "2.6.7", range: "2.6.7", tested: [] },
    state: "ready",
    accounts:
      options.accounts ??
      (target.manifest.accounts === undefined ? [] : [{ alias: "work", state: "ready" }, { alias: "personal", state: "ready" }]),
    unguardedAgents: [],
    nextStep: null,
  }
  const host: CallHost = {
    listing: async () => ({ plugins: [target], problems: options.listingProblems ?? [] }),
    installed: async (name) => (name === target.package ? target : undefined),
    status: async () => {
      counts.status += 1
      if (options.statusError !== undefined) throw options.statusError
      options.afterStatus?.()
      return status
    },
    openSession: async () => {
      counts.sessions += 1
      return {
        sessionID: `ses_fake_${counts.sessions}`,
        close: async () => {
          counts.closed += 1
        },
      }
    },
    call: async (request) => {
      ;(counts.calls as Record<string, unknown>[]).push(request)
      if (options.callError !== undefined) throw options.callError
      if (options.answer !== undefined) return options.answer(request)
      if (request.method === "events_list") return harbourPage
      if (request.method === "read_items") {
        const input = request.input as { readonly window?: string; readonly owner?: string }
        return { trust: "untrusted", asOf: "2026-12-22T11:00:00.000Z", data: { items: ["item-a"], window: input.window, owner: input.owner } }
      }
      if (request.method === "plan_note") return { trust: "untrusted", output: { text: "planned" }, planId: "plan-from-target", method: "save_note" }
      if (request.method === "save_note") return { trust: "untrusted", output: { text: "saved" } }
      throw new Error(`unexpected method ${String(request.method)}`)
    },
  }
  return { host, counts }
}

const VERIFIED_CALLER: HostPrincipal = {
  actor: { kind: "person", id: CALLER_PRINCIPAL },
  owner: { kind: "account", id: CALLER_TENANT },
}

function runtimeFor(
  host: CallHost,
  grants: readonly GrantSpec[] | (() => readonly GrantSpec[]),
  options: {
    readonly principal?: HostPrincipal | null
    readonly cursors?: HostCursorStore | null
    readonly authority?: HostAuthoritySource
    readonly clock?: () => number
    readonly destination?: { readonly id: string; readonly kind: "personal" | "shared" | "unknown"; readonly authorized: boolean; readonly audiences?: readonly string[] }
    readonly feedParameters?: Readonly<Record<string, unknown>>
    readonly authorities?: readonly string[]
  } = {},
): HandlerRuntime {
  const cursorStore = options.cursors === null ? undefined : options.cursors ?? memoryCursorStore()
  const principal = options.principal === undefined ? VERIFIED_CALLER : options.principal
  const authority: HostAuthoritySource =
    options.authority ??
    (() => {
      if (principal === null || principal === undefined) return undefined
      return {
        principal,
        grants: typeof grants === "function" ? grants() : grants,
        destination: options.destination ?? { id: "personal", kind: "personal", authorized: true },
        ...(options.feedParameters === undefined ? {} : { feedParameters: options.feedParameters }),
        ...(options.authorities === undefined ? {} : { authorities: options.authorities }),
        ...(cursorStore === undefined ? {} : { cursors: cursorStore }),
      }
    })
  return {
    manifest,
    version: "0.0.0-beta.2",
    hostVersion: "2.6.7",
    clock: options.clock ?? (() => NOW),
    timeZone: "UTC",
    authority,
    host: () => host,
  }
}

function makeCall(_principal?: HostPrincipal | null) {
  return {
    sessionID: "ses_caller",
    agent: "build",
    messageID: "msg",
    id: "call",
    signal: new AbortController().signal,
    progress: async () => {},
    account: "default",
    traceparent: "00-00000000000000000000000000000001-0000000000000001-01",
    bus: {},
    unguardedAgents: async () => ({ ok: true as const, agents: [] }),
    door: "rpc" as const,
  } as never
}

function grantsFor(target: CatalogPlugin, overrides: Readonly<Record<string, unknown>> = {}): readonly GrantSpec[] {
  const base = {
    consumer: "viewer-a",
    principal: CALLER_PRINCIPAL,
    tenant: CALLER_TENANT,
    source: target.manifest.sources[0]?.id ?? "harbour.notes",
    account: target.manifest.accounts === undefined ? "default" : "work",
    manifestHash: target.hash,
    grantId: "grn_active",
    ...overrides,
  }
  return parseGrants([base])
}

function brokerRequest(target: CatalogPlugin, grantId = "grn_active", overrides: Partial<BrokerRequest> = {}): BrokerRequest {
  const sourceId = target.manifest.sources[0]?.id ?? "harbour.notes"
  return {
    package: target.package,
    version: target.version,
    manifestHash: target.hash,
    consumer: "viewer-a",
    source: sourceId,
    account: target.manifest.accounts === undefined ? "default" : "work",
    grantId,
    selection: { kind: "whole" },
    cacheKey: CACHE_KEY,
    ...overrides,
  }
}

/** A broker request whose supplied cache key is the plan's actual partition key. */
async function sealedRequest(
  request: BrokerRequest,
  grants: readonly GrantSpec[],
  principal: HostPrincipal | null = VERIFIED_CALLER,
  me?: string,
  options: {
    readonly destination?: { readonly id: string; readonly kind: "personal" | "shared" | "unknown"; readonly authorized: boolean; readonly audiences?: readonly string[] }
    readonly feedParameters?: Readonly<Record<string, unknown>>
    readonly authorities?: readonly string[]
  } = {},
): Promise<BrokerRequest> {
  const cacheKey = await cacheKeyFor({
    target: targetFor(request.package),
    grants,
    request,
    principal,
    now: NOW,
    ...(me === undefined ? {} : { me }),
    ...(options.destination === undefined ? {} : { destination: options.destination }),
    ...(options.feedParameters === undefined ? {} : { feedParameters: options.feedParameters }),
    ...(options.authorities === undefined ? {} : { authorities: options.authorities }),
  })
  return { ...request, cacheKey }
}

type OfferedAnswer =
  | { readonly offered: true; readonly ok: true; readonly value: unknown; readonly cached?: boolean; readonly cacheKey?: string }
  | { readonly offered: true; readonly ok: false; readonly code: string; readonly message: string; readonly next?: string; readonly retryAfterSec?: number }

function brokerAnswerOf(value: unknown): OfferedAnswer {
  assert.ok(typeof value === "object" && value !== null)
  const answer = value as BrokerAnswer
  assert.equal((answer as { readonly offered?: unknown }).offered, true)
  return answer as OfferedAnswer
}

test("foreign source and action identities are refused before any grant lookup or host call", async () => {
  const { host, counts } = fakeHost(harbour)
  const runtime = runtimeFor(host, [
    ...grantsFor(harbour, { consumer: "viewer-a", source: "brass.note", account: "work", grantId: "grn_foreign" }),
    ...parseGrants([
      {
        consumer: "viewer-a",
        principal: CALLER_PRINCIPAL,
        tenant: CALLER_TENANT,
        action: "brass.note",
        account: "default",
        manifestHash: harbour.hash,
      },
    ]),
  ])
  const handlers = handlersFor(runtime)
  const source = brokerAnswerOf(await handlers.broker_read?.run({ request: brokerRequest(harbour, "grn_foreign", { source: "brass.note" }) }, makeCall()))
  assert.equal(source.ok, false)
  assert.equal(source.ok === false ? source.code : "", "UNAVAILABLE")
  assert.deepEqual(counts, { status: 0, sessions: 0, calls: [], closed: 0 })

  const actionBase = {
    package: harbour.package,
    version: harbour.version,
    manifestHash: harbour.hash,
    consumer: "viewer-a",
    action: "brass.note",
  }
  const preview = await handlers.broker_act?.run({ request: { ...actionBase, input: { text: "foreign" } } }, makeCall()).catch((error: unknown) => error)
  assert.ok(preview instanceof Error)
  assert.match(preview.message, /^UNAVAILABLE: .*declares no act/)
  const commit = await handlers.broker_act_commit?.run({ request: { ...actionBase, planId: "plan", grant: "token" } }, makeCall()).catch((error: unknown) => error)
  assert.ok(commit instanceof Error)
  assert.match(commit.message, /^UNAVAILABLE: .*declares no act/)
  assert.deepEqual(counts, { status: 0, sessions: 0, calls: [], closed: 0 })
})

test("empty, partial, dropped, wider, legacy and stale scopes are refused before status or session", async () => {
  const complete = grantsFor(snap, { scope: { spaces: ["s1", "s2"], labels: ["x"] }, grantId: "grn_scoped" })
  const partialGrant = grantsFor(snap, { scope: { spaces: ["s1"] }, grantId: "grn_partial" })
  const cases: readonly { readonly name: string; readonly grants: readonly GrantSpec[]; readonly request: Partial<BrokerRequest>; readonly code: string }[] = [
    { name: "dropped grant key", grants: complete, request: { selection: { kind: "restricted", values: { spaces: ["s1"] } } }, code: "PERMISSION_DENIED" },
    { name: "empty list", grants: complete, request: { selection: { kind: "restricted", values: { spaces: [], labels: ["x"] } } }, code: "SCHEMA_VIOLATION" },
    { name: "empty values object", grants: complete, request: { selection: { kind: "restricted", values: {} } }, code: "INPUT_INVALID" },
    { name: "wider set", grants: complete, request: { selection: { kind: "restricted", values: { spaces: ["s1", "other"], labels: ["x"] } } }, code: "PERMISSION_DENIED" },
    { name: "explicit whole over restricted grant", grants: complete, request: { selection: { kind: "whole" } }, code: "PERMISSION_DENIED" },
    { name: "legacy scope map", grants: complete, request: { scope: { spaces: ["s1"] } } as never, code: "INPUT_INVALID" },
    { name: "partial grant missing declared key", grants: partialGrant, request: { selection: { kind: "restricted", values: { spaces: ["s1"], labels: ["x"] } }, grantId: "grn_partial" }, code: "PERMISSION_DENIED" },
  ]
  for (const entry of cases) {
    const { host, counts } = fakeHost(snap)
    const handlers = handlersFor(runtimeFor(host, entry.grants))
    const request = brokerRequest(snap, entry.request.grantId ?? "grn_scoped", { params: { window: "-1h" }, ...entry.request })
    const answer = brokerAnswerOf(await handlers.broker_read?.run({ request }, makeCall()))
    assert.equal(answer.ok, false, entry.name)
    assert.equal(answer.ok === false ? answer.code : "", entry.code, entry.name)
    assert.deepEqual(counts, { status: 0, sessions: 0, calls: [], closed: 0 }, entry.name)
  }
})

test("a host grant cannot enable a disabled source", async () => {
  const grants = grantsFor(harbour)
  const request = await sealedRequest(brokerRequest(harbour), grants)
  const { host, counts } = fakeHost(harbour, { accounts: [{ alias: request.account, state: "ready", disabledSources: [request.source] }] })
  const answer = brokerAnswerOf(await handlersFor(runtimeFor(host, grants)).broker_read?.run({ request }, makeCall()))
  assert.equal(answer.ok, false)
  if (!answer.ok) assert.equal(answer.code, "SOURCE_DISABLED")
  assert.equal(counts.sessions, 0)
  assert.equal(counts.calls.length, 0)
})

test("a full restricted selection reads, and declared required/optional snapshot params are preserved", async () => {
  const scoped = grantsFor(snap, { scope: { spaces: ["s2", "s1"], labels: ["x"] }, grantId: "grn_scoped" })
  const { host, counts } = fakeHost(snap)
  const handlers = handlersFor(runtimeFor(host, scoped))
  const request = await sealedRequest(
    brokerRequest(snap, "grn_scoped", {
      selection: { kind: "restricted", values: { spaces: ["s1", "s2"], labels: ["x"] } },
      params: { window: "-1h", owner: "$me" },
    }),
    scoped,
  )
  const answer = brokerAnswerOf(await handlers.broker_read?.run({ request }, makeCall(VERIFIED_CALLER)))
  assert.equal(answer.ok, true, answer.ok ? "" : answer.message)
  assert.equal(counts.sessions, 1)
  assert.equal(counts.calls.length, 1)
  const call = counts.calls[0] as { readonly method: string; readonly input: Record<string, unknown> }
  assert.equal(call.method, "read_items")
  assert.equal(call.input.window, "2026-12-22T11:00:00.000Z")
  assert.equal(call.input.owner, "mailto:verified@example.test")
  assert.deepEqual(call.input.scope, { labels: ["x"], spaces: ["s1", "s2"] })

  const whole = grantsFor(snap, { grantId: "grn_whole" })
  const optional = fakeHost(snap)
  const optionalHandlers = handlersFor(runtimeFor(optional.host, whole))
  const optionalRequest = await sealedRequest(brokerRequest(snap, "grn_whole", { params: { window: "-1h" } }), whole)
  const optionalAnswer = brokerAnswerOf(await optionalHandlers.broker_read?.run({ request: optionalRequest }, makeCall()))
  assert.equal(optionalAnswer.ok, true, optionalAnswer.ok ? "" : optionalAnswer.message)
  const optionalCall = optional.counts.calls[0] as { readonly input: Record<string, unknown> }
  assert.equal(optionalCall.input.window, "2026-12-22T11:00:00.000Z")
  assert.equal(Object.hasOwn(optionalCall.input, "owner"), false)
})

test("managed picks validate the complete target snapshot but return only selected data", async () => {
  const grants = grantsFor(snap)
  const request = await sealedRequest(brokerRequest(snap, "grn_active", { params: { window: "-1h" }, pick: ["window"] }), grants)
  for (const items of [["private"], [123]]) {
    const { host } = fakeHost(snap, { answer: () => ({
      trust: "untrusted", asOf: "2026-12-22T11:00:00.000Z", data: { items, window: "selected" },
    }) })
    const handlers = handlersFor(runtimeFor(host, grants))
    const answer = brokerAnswerOf(await handlers.broker_read?.run({ request }, makeCall()))
    if (typeof items[0] === "string") {
      assert.ok(answer.ok, answer.ok ? "" : answer.message)
      assert.deepEqual(answer.value, { trust: "untrusted", asOf: "2026-12-22T11:00:00.000Z", data: { window: "selected" } })
    } else assert.equal(answer.ok ? "ok" : answer.code, "SCHEMA_VIOLATION")
  }
})

test("required, unknown and empty snapshot params are refused before status or session", async () => {
  const whole = grantsFor(snap, { grantId: "grn_whole" })
  for (const [name, params, code] of [
    ["missing required window", {}, "SCHEMA_VIOLATION"],
    ["unknown param", { window: "-1h", unknown: "x" }, "SCHEMA_VIOLATION"],
    ["empty window", { window: "" }, "SCHEMA_VIOLATION"],
    ["bad relative window", { window: "not-a-time" }, "SCHEMA_VIOLATION"],
  ] as const) {
    const { host, counts } = fakeHost(snap)
    const handlers = handlersFor(runtimeFor(host, whole))
    const answer = brokerAnswerOf(await handlers.broker_read?.run({ request: brokerRequest(snap, "grn_whole", { params }), }, makeCall()))
    assert.equal(answer.ok, false, name)
    assert.equal(answer.ok === false ? answer.code : "", code, name)
    assert.deepEqual(counts, { status: 0, sessions: 0, calls: [], closed: 0 }, name)
  }
})

test("$me resolves only the verified caller, and a request cannot supply a principal, me or context", async () => {
  const whole = grantsFor(snap, { grantId: "grn_whole" })
  for (const [key, value] of [
    ["me", "mailto:spoof@example.test"],
    ["principal", "mailto:spoof@example.test"],
    ["context", { now: 0, timeZone: "UTC", me: "mailto:spoof@example.test" }],
    ["agent", "admin"],
    ["onBehalfOf", { kind: "person", id: "acct_spoof" }],
    ["grant", "forged-token"],
    ["viewer", "viewer-b"],
  ] as const) {
    const { host, counts } = fakeHost(snap)
    const handlers = handlersFor(runtimeFor(host, whole))
    const request = { ...brokerRequest(snap, "grn_whole", { params: { window: "-1h", owner: "$me" } }), [key]: value }
    const answer = brokerAnswerOf(await handlers.broker_read?.run({ request }, makeCall()))
    assert.equal(answer.ok, false, key)
    assert.equal(answer.ok === false ? answer.code : "", "INPUT_INVALID", key)
    assert.deepEqual(counts, { status: 0, sessions: 0, calls: [], closed: 0 }, key)
  }
  const noCaller = fakeHost(snap)
  const noCallerHandlers = handlersFor(runtimeFor(noCaller.host, whole, { principal: null }))
  const refused = brokerAnswerOf(
    await noCallerHandlers.broker_read?.run({ request: brokerRequest(snap, "grn_whole", { params: { window: "-1h", owner: "$me" } }) }, makeCall()),
  )
  assert.equal(refused.ok, false)
  assert.equal(refused.ok === false ? refused.code : "", "PERMISSION_DENIED")
  assert.deepEqual(noCaller.counts, { status: 0, sessions: 0, calls: [], closed: 0 })

  // A principal without a verified tenant is not a verified caller.
  const noTenantHost = fakeHost(snap)
  const noTenant = brokerAnswerOf(
    await handlersFor(runtimeFor(noTenantHost.host, whole, { principal: { actor: { kind: "agent", id: "agt_unverified" } } as HostPrincipal }))
      .broker_read?.run({ request: brokerRequest(snap, "grn_whole", { params: { window: "-1h", owner: "$me" } }) }, makeCall()),
  )
  assert.equal(noTenant.ok, false)
  assert.equal(noTenant.ok === false ? noTenant.code : "", "PERMISSION_DENIED")
  assert.deepEqual(noTenantHost.counts, { status: 0, sessions: 0, calls: [], closed: 0 })
})

test("$me requires an affirmative verified owner and no status access happens before param validation", async () => {
  const agentCaller: HostPrincipal = { actor: { kind: "agent", id: "agt_agent" }, owner: { kind: "account", id: CALLER_TENANT } }
  const agentGrant = grantsFor(snap, { grantId: "grn_agent", principal: "agt_agent" })
  for (const [name, params] of [
    ["unknown param with $me", { window: "-1h", unknown: "x", owner: "$me" }],
    ["missing required param with $me", { owner: "$me" }],
    ["$me on an undeclared param", { window: "-1h", unknown: "$me" }],
  ] as const) {
    const invalid = fakeHost(snap, {
      accounts: [{ alias: "default", state: "ready", owner: { id: "mailto:owner@example.test", verified: true } }],
    })
    const invalidAnswer = brokerAnswerOf(
      await handlersFor(runtimeFor(invalid.host, agentGrant, { principal: agentCaller })).broker_read?.run(
        { request: brokerRequest(snap, "grn_agent", { params }) },
        makeCall(),
      ),
    )
    assert.equal(invalidAnswer.ok, false, name)
    assert.equal(invalidAnswer.ok === false ? invalidAnswer.code : "", "SCHEMA_VIOLATION", name)
    assert.deepEqual(invalid.counts, { status: 0, sessions: 0, calls: [], closed: 0 }, `${name} never touches status or session`)
  }

  for (const owner of [undefined, { id: "mailto:owner@example.test" }, { id: "mailto:owner@example.test", verified: false }]) {
    const unverified = fakeHost(snap, {
      accounts: [{ alias: "default", state: "ready", ...(owner === undefined ? {} : { owner }) }],
    })
    const request = await sealedRequest(
      brokerRequest(snap, "grn_agent", { params: { window: "-1h", owner: "$me" } }),
      agentGrant,
      agentCaller,
      "mailto:owner@example.test",
    )
    const refused = brokerAnswerOf(
      await handlersFor(runtimeFor(unverified.host, agentGrant, { principal: agentCaller })).broker_read?.run({ request }, makeCall()),
    )
    assert.equal(refused.ok, false)
    assert.equal(refused.ok === false ? refused.code : "", "SCHEMA_VIOLATION")
    assert.equal(unverified.counts.sessions, 0)
    assert.equal(unverified.counts.calls.length, 0)
  }

  const verified = fakeHost(snap, {
    accounts: [{ alias: "default", state: "ready", owner: { id: "mailto:owner@example.test", verified: true } }],
  })
  const verifiedRequest = await sealedRequest(
    brokerRequest(snap, "grn_agent", { params: { window: "-1h", owner: "$me" } }),
    agentGrant,
    agentCaller,
    "mailto:owner@example.test",
  )
  const allowed = brokerAnswerOf(
    await handlersFor(runtimeFor(verified.host, agentGrant, { principal: agentCaller })).broker_read?.run({ request: verifiedRequest }, makeCall()),
  )
  assert.equal(allowed.ok, true, allowed.ok ? "" : allowed.message)
  const targetCall = verified.counts.calls[0] as { readonly input: Record<string, unknown> }
  assert.equal(targetCall.input.owner, "mailto:owner@example.test")

  // Authority-backed $me snapshot read rejects raw owner.id mismatch even though acceptAnswer strips owner.
  const swappedSnapshot = fakeHost(snap, {
    accounts: [{ alias: "default", state: "ready", owner: { id: "mailto:owner@example.test", verified: true } }],
    answer: () => ({
      trust: "untrusted",
      asOf: "2026-12-22T11:00:00.000Z",
      owner: { id: "mailto:other@example.test", label: "Other" },
      data: { items: ["secret-item"] },
    }),
  })
  const swappedAnswer = brokerAnswerOf(
    await handlersFor(runtimeFor(swappedSnapshot.host, agentGrant, { principal: agentCaller })).broker_read?.run({ request: verifiedRequest }, makeCall()),
  )
  assert.equal(swappedAnswer.ok, false)
  assert.equal(swappedAnswer.ok === false ? swappedAnswer.code : "", "ACCOUNT_MISMATCH")

  // verifiedOwner rejects duplicate alias entries (including trimmed matches) and forbidden prototype owner ids.
  for (const accounts of [
    [
      { alias: "default", state: "ready", owner: { id: "mailto:owner@example.test", verified: true } },
      { alias: " default ", state: "ready", owner: { id: "mailto:other@example.test", verified: false } },
    ],
    [{ alias: "default", state: "ready", owner: { id: "__proto__", verified: true } }],
  ]) {
    const badStatus = fakeHost(snap, { accounts })
    const badAnswer = brokerAnswerOf(
      await handlersFor(runtimeFor(badStatus.host, agentGrant, { principal: agentCaller })).broker_read?.run({ request: verifiedRequest }, makeCall()),
    )
    assert.equal(badAnswer.ok, false)
    assert.equal(badAnswer.ok === false ? badAnswer.code : "", "SCHEMA_VIOLATION")
    assert.equal(badStatus.counts.sessions, 0)
    assert.equal(badStatus.counts.calls.length, 0)
  }
})

test("stale, disabled, expired, foreign-consumer and stale-manifest grants are refused before any host call", async () => {
  const active = grantsFor(snap, { grantId: "grn_active" })
  const cases: readonly { readonly name: string; readonly grants: readonly GrantSpec[]; readonly request: Partial<BrokerRequest>; readonly code: string }[] = [
    { name: "stale grant id", grants: active, request: { grantId: "grn_stale" }, code: "PERMISSION_DENIED" },
    { name: "disabled grant", grants: grantsFor(snap, { grantId: "grn_active", disabled: true }), request: {}, code: "SOURCE_DISABLED" },
    { name: "expired grant", grants: grantsFor(snap, { grantId: "grn_active", expiresAt: "2026-12-22T11:59:59.000Z" }), request: {}, code: "PERMISSION_DENIED" },
    { name: "another consumer", grants: grantsFor(snap, { grantId: "grn_active", consumer: "viewer-b" }), request: {}, code: "PERMISSION_DENIED" },
    { name: "stale manifest", grants: active, request: { manifestHash: `sha256:${"0".repeat(64)}` }, code: "PERMISSION_DENIED" },
    { name: "wrong account", grants: active, request: { account: "work" }, code: "PERMISSION_DENIED" },
  ]
  for (const entry of cases) {
    const { host, counts } = fakeHost(snap)
    const handlers = handlersFor(runtimeFor(host, entry.grants))
    const answer = brokerAnswerOf(await handlers.broker_read?.run({ request: brokerRequest(snap, "grn_active", { params: { window: "-1h" }, ...entry.request }) }, makeCall()))
    assert.equal(answer.ok, false, entry.name)
    assert.equal(answer.ok === false ? answer.code : "", entry.code, entry.name)
    assert.deepEqual(counts, { status: 0, sessions: 0, calls: [], closed: 0 }, entry.name)
  }
})

test("a denied Harbour read is a BrokerAnswer and never throws, with zero host calls for preflight refusals", async () => {
  const realGrant = grantsFor(harbour, { grantId: "grn_harbour" })
  const cases: readonly { readonly name: string; readonly grants: readonly GrantSpec[]; readonly request: Partial<BrokerRequest>; readonly code: string }[] = [
    { name: "missing grant", grants: [], request: {}, code: "PERMISSION_DENIED" },
    { name: "another viewer's grant", grants: grantsFor(harbour, { consumer: "viewer-b", grantId: "grn_harbour" }), request: {}, code: "PERMISSION_DENIED" },
    { name: "disabled grant", grants: grantsFor(harbour, { grantId: "grn_harbour", disabled: true }), request: {}, code: "SOURCE_DISABLED" },
    { name: "stale grant id", grants: realGrant, request: { grantId: "grn_stale" }, code: "PERMISSION_DENIED" },
    { name: "stale manifest hash", grants: realGrant, request: { manifestHash: `sha256:${"0".repeat(64)}` }, code: "PERMISSION_DENIED" },
    { name: "stale version", grants: realGrant, request: { version: "9.9.9" }, code: "PERMISSION_DENIED" },
    { name: "foreign source", grants: realGrant, request: { source: "trellis.messages" }, code: "UNAVAILABLE" },
    { name: "dangling account grant", grants: grantsFor(harbour, { account: "personal", grantId: "grn_harbour" }), request: {}, code: "PERMISSION_DENIED" },
  ]
  for (const entry of cases) {
    const { host, counts } = fakeHost(harbour)
    const handlers = handlersFor(runtimeFor(host, entry.grants))
    const answer = brokerAnswerOf(await handlers.broker_read?.run({ request: brokerRequest(harbour, "grn_harbour", entry.request) }, makeCall()))
    assert.equal(answer.ok, false, entry.name)
    assert.equal(answer.ok === false ? answer.code : "", entry.code, entry.name)
    assert.equal(counts.calls.length, 0, `${entry.name} calls no target method`)
    assert.equal(counts.status, 0, `${entry.name} reads no target status`)
    assert.equal(counts.sessions, 0, `${entry.name} opens no session`)
  }
})

test("sourceReader passes a catalogue refusal through and never reads embedded behind it", async () => {
  const catalogue = fakeHost(harbour)
  const handler = handlersFor(runtimeFor(catalogue.host, [])).broker_read
  assert.ok(handler !== undefined)
  const broker = async (request: BrokerRequest): Promise<BrokerAnswer> => brokerAnswerOf(await handler.run({ request }, makeCall()))
  const policy = testPolicyHost({ consentHash: consentHash(harbour.manifest) })
  const embeddedCounts = { sessions: 0, calls: 0, status: 0 }
  const embeddedHost: ReadHost = {
    policy: policy.hostPolicy,
    openSession: async () => {
      embeddedCounts.sessions += 1
      return { sessionID: "ses_embedded", close: async () => undefined }
    },
    status: async () => {
      embeddedCounts.status += 1
      return { accounts: [{ alias: "work", state: "ready" }] }
    },
    call: async () => {
      embeddedCounts.calls += 1
      return harbourPage
    },
  }
  const reader = sourceReader({ host: embeddedHost, broker })
  const outcome = await reader.read({
    installed: harbour as InstalledManifest,
    source: "harbour.notes",
    grant: { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: harbour.hash },
    consumer: "viewer-a",
    policy: { grantId: "grn_missing", selection: { kind: "whole" } },
    limit: 10,
    context: { now: Date.parse("2026-12-22T12:00:00.000Z"), timeZone: "UTC" },
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.via, "broker")
  assert.equal(outcome.ok === false ? outcome.failure.code : "", "PERMISSION_DENIED")
  assert.deepEqual(embeddedCounts, { sessions: 0, calls: 0, status: 0 })
})

test("sourceReader uses the broker for an allowed read and checks its answer without embedded calls", async () => {
  const catalogue = fakeHost(harbour)
  const grants = grantsFor(harbour, { grantId: "grn_harbour" })
  const handler = handlersFor(runtimeFor(catalogue.host, grants)).broker_read
  assert.ok(handler !== undefined)
  const broker = async (request: BrokerRequest): Promise<BrokerAnswer> => brokerAnswerOf(await handler.run({ request }, makeCall()))
  let embeddedCalls = 0
  const caller = verifiedCaller(VERIFIED_CALLER)
  assert.ok(caller !== undefined)
  const policy = catalogReadPolicy({
    target: harbour,
    authority: () => ({
      principal: VERIFIED_CALLER,
      grants,
      destination: { id: "personal", kind: "personal", authorized: true },
    }),
    invocation: {
      sessionID: "ses_consumer",
      agent: "build",
      messageID: "msg_consumer",
      callID: "call_consumer",
      door: "rpc",
      traceparent: "00-00000000000000000000000000000001-0000000000000001-01",
      consumer: "viewer-a",
      package: harbour.package,
      source: "harbour.notes",
      account: "work",
    },
    clock: () => NOW,
  })
  const embeddedHost: ReadHost = {
    policy,
    openSession: async () => {
      embeddedCalls += 1
      return { sessionID: "ses_never", close: async () => undefined }
    },
    status: async () => {
      embeddedCalls += 1
      return { accounts: [] }
    },
    call: async () => {
      embeddedCalls += 1
      return harbourPage
    },
  }
  const reader = sourceReader({ host: embeddedHost, broker })
  const outcome = await reader.read({
    installed: harbour,
    source: "harbour.notes",
    grant: { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: harbour.hash },
    consumer: "viewer-a",
    policy: { grantId: "grn_harbour", selection: { kind: "whole" } },
    limit: 10,
    context: { now: Date.parse("2026-12-22T12:00:00.000Z"), timeZone: "UTC" },
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.via, "broker")
  assert.equal(embeddedCalls, 0)
  assert.equal(catalogue.counts.sessions, 1)
  assert.equal(catalogue.counts.calls.length, 1)
  assert.equal(catalogue.counts.closed, 1)
})

test("the broker checks exact host-approved parameter values alongside the capability", async () => {
  const parsed = checkManifest({
    ...snapshotCapabilities,
    sources: [{
      ...snapshotCapabilities.sources[0],
      params: { repo: { type: "string", required: true, binding: { kind: "authority", capability: "snap.items.repo" }, describe: "Repository name." } },
    }],
  })
  if (!parsed.ok) throw new Error(parsed.problems.join("; "))
  const target = { ...snap, manifest: parsed.value, hash: manifestHash(parsed.value) }
  const grants = grantsFor(target)
  const permission = {
    principal: VERIFIED_CALLER, grants,
    destination: { id: "personal", kind: "personal" as const, authorized: true },
    authorities: ["snap.items.repo"],
    authorisedParams: { repo: "approved" },
  }
  for (const mode of ["ok", "missing proof", "other repo", "missing capability", "revoked"]) {
    const catalogue = fakeHost(target, {
      answer(request) {
        assert.deepEqual(request.input, { repo: "approved" })
        return { trust: "untrusted", asOf: "2026-12-22T11:00:00.000Z", data: { items: ["item-a"] } }
      },
    })
    let saw = false
    const authority: HostAuthoritySource = (query) => {
      if (query.requestedParams?.repo === "approved") saw = true
      return {
        ...permission,
        ...(mode === "missing capability" ? { authorities: [] } : {}),
        ...(mode === "missing proof" || (mode === "revoked" && query.check === "dispatch") ? { authorisedParams: {} } : {}),
        ...(mode === "other repo" ? { authorisedParams: { repo: "other" } } : {}),
      }
    }
    const policy = catalogReadPolicy({
      target, clock: () => NOW, authority: () => permission,
      invocation: { sessionID: "test", callID: "consumer", messageID: "message", agent: "build", door: "rpc", traceparent: "", consumer: "viewer-a", package: target.package },
    })
    const broker = handlersFor(runtimeFor(catalogue.host, grants, { authority })).broker_read
    assert.ok(broker)
    const reader = sourceReader({
      host: { ...catalogue.host, policy },
      broker: async (request) => brokerAnswerOf(await broker.run({ request }, makeCall())),
    })
    const result = await reader.read({
      installed: target, source: "snap.items", consumer: "viewer-a", params: { repo: "approved" },
      grant: { consumer: "viewer-a", source: "snap.items", account: "default", manifestHash: target.hash },
      policy: { grantId: "grn_active", selection: { kind: "whole" } },
      context: { now: NOW, timeZone: "UTC" },
    })
    assert.equal(result.ok, mode === "ok", `${mode}: ${JSON.stringify(result)}`)
    assert.ok(saw)
    assert.equal(catalogue.counts.calls.length, mode === "ok" ? 1 : 0, mode)
  }
})

test("shared read policy isolates concurrent prices and releases unused quotes", async () => {
  const { authority } = catalogReadPolicy({
    target: harbour,
    invocation: { sessionID: "test", callID: "consumer", messageID: "message", agent: "build", door: "rpc", traceparent: "", consumer: "viewer-a", package: harbour.package },
    clock: () => NOW,
    authority: ({ usageInvocationId: id }) => ({
      principal: VERIFIED_CALLER, grants: grantsFor(harbour),
      destination: { id: "personal", kind: "personal", authorized: true },
      ...(id === undefined ? {} : {
        readUsage: { invocationId: id, usd_micros: 1000 },
        readUnitPrices: { invocationId: id === "wrong" ? "foreign" : id, units: [{ per: "call", usd: 0.001 }] },
      }),
    }),
  })
  const results = await Promise.all(["a", "b", "unused", "wrong"].map((usageInvocationId) => authority.resolve({
    check: "delivery", plugin: harbour.manifest.plugin.name, package: harbour.package, version: harbour.version, manifestHash: harbour.hash,
    consumer: "viewer-a", account: "work", source: "harbour.notes", grantId: "grn_active", usageInvocationId,
  })))
  assert.ok(results.every((result) => result.ok))
  // 0.8.3 does not declare the newer optional hook.
  const { unitPrices } = authority as typeof authority & { unitPrices(id: string): { invocationId: string } | undefined }
  for (const id of ["a", "b"]) {
    assert.equal(unitPrices(id)?.invocationId, id)
    assert.equal(unitPrices(id), undefined)
  }
  assert.equal(unitPrices("foreign"), undefined)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(unitPrices("unused"), undefined)
})

test("the broker settles paid pages and verifies the cursor against the actual target dispatch", async () => {
  const cost = { class: "metered" as const, units: [{ per: "call", usd: 0.001 }] }
  const paidManifest = { ...harbour.manifest, sources: harbour.manifest.sources.map((source) => ({ ...source, cost })) }
  const target = { ...harbour, manifest: paidManifest, hash: manifestHash(paidManifest) }
  const grants = grantsFor(target)
  const readCost = { bound: { usd_micros: 2_000 }, ceiling: { usd_micros: 3_000 } }
  const destination = { id: "personal", kind: "personal" as const, authorized: true }
  for (const mode of ["ok", "missing bound", "changed bound", "missing usage", "wrong dispatch", "over limit", "wrong cursor proof", "foreign input", "owner mismatch", "thrown"]) {
    const cursors = memoryCursorStore()
    let stored = 0
    let outer: string | undefined
    let dispatched: string | undefined
    let booked: string | undefined
    let preflights = 0
    const catalogue = fakeHost(target, {
      answer(request) {
        dispatched = request.invocationId as string
        if (mode === "thrown") throw Object.assign(new Error("Try again later"), { retryAfterSec: 5 })
        return { ...(harbourPage as object), cost: { units: [{ per: "call", count: 1 }] } }
      },
    })
    const authority: HostAuthoritySource = (query) => {
      if (query.check === "preflight") preflights++
      if (query.check === "dispatch" && query.targetSessionID === "ses_fake_1" && query.brokerInvocationId === outer) booked = query.invocationId
      const wrong = mode === "wrong dispatch" || (mode === "wrong cursor proof" && query.check === "cursor")
      const measured = query.usageInvocationId !== undefined && dispatched !== undefined && query.usageInvocationId === dispatched
      return {
        principal: VERIFIED_CALLER,
        grants,
        destination,
        ...(mode === "owner mismatch" ? { readOwnerId: "different-owner" } : {}),
        cursors: {
          get: (key) => cursors.get(key),
          set(key, record) {
            stored++
            return cursors.set(key, record)
          },
        },
        ...(mode === "missing bound" ? {} : { readCost: mode === "changed bound" && preflights > 1 ? { ...readCost, bound: { usd_micros: 1_500 } } : readCost }),
        ...(measured && mode !== "missing usage" ? { readUsage: { invocationId: wrong ? "unrelated" : query.usageInvocationId, usd_micros: mode === "over limit" ? 2_001 : 1_000 } } : {}),
      }
    }
    const handler = handlersFor(runtimeFor(catalogue.host, grants, { authority })).broker_read
    assert.ok(handler)
    const consumerPolicy = catalogReadPolicy({
      target,
      authority: (query) => ({
        principal: VERIFIED_CALLER, grants, destination, readCost,
        ...(mode === "owner mismatch" ? { readOwnerId: "different-owner" } : {}),
        ...(query.usageInvocationId === undefined ? {} : { readUsage: { invocationId: query.usageInvocationId, usd_micros: 1_000 } }),
      }),
      invocation: { sessionID: "test", callID: "consumer", messageID: "message", agent: "build", door: "rpc", traceparent: "", consumer: "viewer-a", package: target.package },
      clock: () => NOW,
    })
    let brokerResult: OfferedAnswer | undefined
    const reader = sourceReader({
      host: { ...catalogue.host, policy: consumerPolicy },
      broker: async (request) => {
        outer = request.invocationId
        const forwarded = mode === "foreign input" ? { ...request, sourceInput: { source: "other" } } : request
        brokerResult = brokerAnswerOf(await handler.run({ request: forwarded }, makeCall()))
        return brokerResult
      },
    })
    const result = await reader.read({
      installed: target, source: "harbour.notes", consumer: "viewer-a",
      grant: { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: target.hash },
      policy: { grantId: "grn_active", selection: { kind: "whole" } },
      context: { now: NOW, timeZone: "UTC" },
    })
    assert.ok(outer, mode)
    assert.equal(brokerResult?.ok, mode === "ok", `${mode}: ${JSON.stringify(brokerResult)}`)
    assert.equal(result.ok, mode === "ok", mode)
    assert.equal(stored, mode === "ok" ? 1 : 0, mode)
    assert.equal(catalogue.counts.calls.length, ["missing bound", "changed bound", "foreign input"].includes(mode) ? 0 : 1, mode)
    if (dispatched) {
      if (brokerResult && !brokerResult.ok) {
        assert.match(brokerResult.next ?? "", /reconcile/i)
        assert.doesNotMatch(brokerResult.message, /try again|re-read|retry/i)
        assert.equal(brokerResult.retryAfterSec, undefined)
        if (mode === "owner mismatch") assert.equal(brokerResult.code, "ACCOUNT_MISMATCH")
      }
      assert.notEqual(dispatched, outer)
      assert.equal(booked, dispatched)
    }
  }
})

test("a cached broker answer must echo the matching cache key and fresh authority", async () => {
  const policy = testPolicyHost({ consentHash: consentHash(harbour.manifest) })
  const request = (grantId: string) => ({
    installed: harbour,
    source: "harbour.notes",
    grant: { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: harbour.hash },
    consumer: "viewer-a",
    policy: { grantId, selection: { kind: "whole" } as const },
    limit: 10,
    context: { now: Date.parse("2026-12-22T12:00:00.000Z"), timeZone: "UTC" },
  })
  const embeddedHost: ReadHost = {
    policy: policy.hostPolicy,
    openSession: async () => {
      throw new Error("cached broker answer must not fall through to embedded")
    },
    status: async () => ({ accounts: [] }),
    call: async () => {
      throw new Error("cached broker answer must not call a target")
    },
  }
  let seen: BrokerRequest | undefined
  const matching = sourceReader({
    host: embeddedHost,
    broker: async (brokerRequest) => {
      seen = brokerRequest
      return brokerAnswerOf({ offered: true, ok: true, value: harbourPage, cached: true, cacheKey: brokerRequest.cacheKey }) as BrokerAnswer
    },
  })
  const accepted = await matching.read(request("grn_harbour") as ReadRequest)
  assert.equal(accepted.ok, true)
  assert.equal(accepted.via, "broker")
  assert.equal(accepted.cached, true)
  assert.ok(seen !== undefined)

  const wrongKey = sourceReader({
    host: embeddedHost,
    broker: async () => brokerAnswerOf({ offered: true, ok: true, value: harbourPage, cached: true, cacheKey: `sha256:${"0".repeat(64)}` }) as BrokerAnswer,
  })
  const refusedWrong = await wrongKey.read(request("grn_harbour") as ReadRequest)
  assert.equal(refusedWrong.ok, false)
  assert.equal(refusedWrong.ok === false ? refusedWrong.failure.code : "", "PERMISSION_DENIED")

  const missingKey = sourceReader({
    host: embeddedHost,
    broker: async () => brokerAnswerOf({ offered: true, ok: true, value: harbourPage, cached: true }) as BrokerAnswer,
  })
  const refusedMissing = await missingKey.read(request("grn_harbour") as ReadRequest)
  assert.equal(refusedMissing.ok, false)
  assert.equal(refusedMissing.ok === false ? refusedMissing.failure.code : "", "PERMISSION_DENIED")

  const revoked = testPolicyHost({
    consentHash: consentHash(harbour.manifest),
    resolve: (query) =>
      query.check === "cache"
        ? { ok: false, code: "PERMISSION_DENIED", what: "the grant was revoked", next: "Ask the person to grant it again." }
        : undefined,
  })
  const revokedReader = sourceReader({
    host: { ...embeddedHost, policy: revoked.hostPolicy },
    broker: async (brokerRequest) => brokerAnswerOf({ offered: true, ok: true, value: harbourPage, cached: true, cacheKey: brokerRequest.cacheKey }) as BrokerAnswer,
  })
  const refusedRevoked = await revokedReader.read(request("grn_harbour") as ReadRequest)
  assert.equal(refusedRevoked.ok, false)
  assert.equal(refusedRevoked.via, "broker")
  assert.equal(refusedRevoked.ok === false ? refusedRevoked.failure.code : "", "PERMISSION_DENIED")
})

test("a broker read verifies the supplied cache key before any status or session", async () => {
  const grants = grantsFor(snap, { grantId: "grn_active" })
  const { host, counts } = fakeHost(snap)
  const handlers = handlersFor(runtimeFor(host, grants))
  const valid = await sealedRequest(brokerRequest(snap, "grn_active", { params: { window: "-1h" } }), grants)
  const otherParams = await sealedRequest(brokerRequest(snap, "grn_active", { params: { window: "-2h" } }), grants)
  assert.notEqual(valid.cacheKey, otherParams.cacheKey)
  for (const [name, cacheKey] of [
    ["foreign key", `sha256:${"0".repeat(64)}`],
    ["another request's key", otherParams.cacheKey],
  ] as const) {
    const answer = brokerAnswerOf(await handlers.broker_read?.run({ request: { ...valid, cacheKey } }, makeCall()))
    assert.equal(answer.ok, false, name)
    assert.equal(answer.ok === false ? answer.code : "", "PERMISSION_DENIED", name)
    assert.deepEqual(counts, { status: 0, sessions: 0, calls: [], closed: 0 }, name)
  }
})

test("broker reads and actions fail closed without a private trusted host authority provider", async () => {
  const grants = grantsFor(snap, { grantId: "grn_active" })
  const readHost = fakeHost(snap)
  const read = brokerAnswerOf(
    await handlersFor(runtimeFor(readHost.host, grants, { authority: () => undefined })).broker_read?.run(
      { request: brokerRequest(snap, "grn_active", { params: { window: "-1h" } }) },
      { ...(makeCall() as Record<string, unknown>), principal: VERIFIED_CALLER } as never,
    ),
  )
  assert.equal(read.ok, false)
  assert.equal(read.ok === false ? read.code : "", "PERMISSION_DENIED")
  assert.match(read.message, /trusted host authority resolver/i)
  assert.match(read.next ?? "", /trusted host/i)
  assert.deepEqual(readHost.counts, { status: 0, sessions: 0, calls: [], closed: 0 })

  const actionGrant: GrantSpec = {
    consumer: "viewer-a",
    principal: CALLER_PRINCIPAL,
    tenant: CALLER_TENANT,
    action: "brass.note",
    account: "default",
    manifestHash: brass.hash,
    selection: { kind: "whole" },
  }
  const actionHost = fakeHost(brass)
  const action = await handlersFor(runtimeFor(actionHost.host, [actionGrant], { authority: () => undefined }))
    .broker_act?.run(
      { request: { package: brass.package, version: brass.version, manifestHash: brass.hash, consumer: "viewer-a", action: "brass.note", input: { text: "denied" } } },
      makeCall(),
    )
    .catch((error: unknown) => error)
  assert.ok(action instanceof Error)
  assert.match(action.message, /^PERMISSION_DENIED: .*trusted host authority/i)
  assert.deepEqual(actionHost.counts, { status: 0, sessions: 0, calls: [], closed: 0 })
})

test("the trusted host authority provider is installed privately on the plugin context", () => {
  const registration = createHostAuthorityRegistration({ authorize: () => undefined })
  const context: Record<string, unknown> = {}
  assert.equal(hostAuthorityOf(context), undefined)
  registration.install(context)
  assert.equal(typeof hostAuthorityOf(context)?.authorize, "function")
  assert.equal(Object.hasOwn(context, "authority"), false)
  assert.equal(Object.getOwnPropertySymbols(context).length, 0)
  assert.throws(() => createHostAuthorityRegistration({ authorize: () => undefined }).install(context), /OPTIONS_INVALID/)
  assert.throws(() => createHostAuthorityRegistration({} as never), /OPTIONS_INVALID/)
})

test("trusted host feed parameters change the authority binding and cache key consistently", async () => {
  const grants = grantsFor(snap, { grantId: "grn_feed" })
  const feedParameters = { feed: "jobs" }
  const request = brokerRequest(snap, "grn_feed", { params: { window: "-1h" } })
  const withoutFeed = await sealedRequest(request, grants)
  const withFeed = await sealedRequest(request, grants, VERIFIED_CALLER, undefined, { feedParameters })
  assert.notEqual(withoutFeed.cacheKey, withFeed.cacheKey)

  const { host, counts } = fakeHost(snap)
  const handlers = handlersFor(runtimeFor(host, grants, { feedParameters }))
  const refused = brokerAnswerOf(await handlers.broker_read?.run({ request: withoutFeed }, makeCall()))
  assert.equal(refused.ok, false)
  assert.equal(refused.ok === false ? refused.code : "", "PERMISSION_DENIED")
  assert.deepEqual(counts, { status: 0, sessions: 0, calls: [], closed: 0 })

  const accepted = brokerAnswerOf(await handlers.broker_read?.run({ request: withFeed }, makeCall()))
  assert.equal(accepted.ok, true, accepted.ok ? "" : accepted.message)
  assert.equal(counts.sessions, 1)
})

test("a trusted host cursor store is required and cursor expiry is bound to the grant", async () => {
  const expiresAt = "2026-12-22T12:30:00.000Z"
  const current = grantsFor(harbour, { grantId: "grn_harbour", expiresAt })
  const store = memoryCursorStore()
  const { host, counts } = fakeHost(harbour, {
    answer: (request) => {
      const input = request.input as { readonly cursor?: string }
      const page = harbourPage as { readonly events: readonly unknown[] }
      return {
        ...(harbourPage as Record<string, unknown>),
        events: page.events.slice(0, 1),
        cursor: input.cursor === undefined ? "expiry-cursor-2" : "expiry-cursor-3",
        more: true,
      }
    },
  })
  const handlers = handlersFor(runtimeFor(host, () => current, { cursors: store }))
  const base = brokerRequest(harbour, "grn_harbour", { limit: 1 })
  const first = brokerAnswerOf(await handlers.broker_read?.run({ request: await sealedRequest(base, current) }, makeCall()))
  assert.equal(first.ok, true, first.ok ? "" : first.message)
  const entries = [...store.records.entries()]
  assert.equal(entries.length, 1)
  const entry = entries[0]
  assert.ok(entry !== undefined)
  const [storeKey, record] = entry
  assert.equal(record.cursor, "expiry-cursor-2")
  assert.equal(record.expiresAt, expiresAt)
  assert.equal(record.bindingHash.length > 0, true)

  store.records.set(storeKey, { ...record, expiresAt: "2026-12-22T11:59:59.000Z" })
  const expired = brokerAnswerOf(
    await handlers.broker_read?.run({ request: await sealedRequest({ ...base, cursor: "expiry-cursor-2" }, current) }, makeCall()),
  )
  assert.equal(expired.ok, false)
  assert.equal(expired.ok === false ? expired.code : "", "CURSOR_EXPIRED")
  assert.match(expired.next ?? "", /Restart/i)
  assert.equal(counts.sessions, 1)
  assert.equal(counts.calls.length, 1)

  store.records.delete(storeKey)
  const missing = brokerAnswerOf(
    await handlers.broker_read?.run({ request: await sealedRequest({ ...base, cursor: "expiry-cursor-2" }, current) }, makeCall()),
  )
  assert.equal(missing.ok, false)
  assert.equal(missing.ok === false ? missing.code : "", "CURSOR_INVALID")
  assert.match(missing.next ?? "", /Restart/i)
  assert.equal(counts.sessions, 1)
  assert.equal(counts.calls.length, 1)

  const noStoreHost = fakeHost(harbour)
  const noStore = brokerAnswerOf(
    await handlersFor(runtimeFor(noStoreHost.host, current, { cursors: null })).broker_read?.run(
      { request: brokerRequest(harbour, "grn_harbour", { limit: 1 }) },
      makeCall(),
    ),
  )
  assert.equal(noStore.ok, false)
  assert.equal(noStore.ok === false ? noStore.code : "", "UNAVAILABLE")
  assert.match(noStore.next ?? "", /cursor store/i)
  assert.deepEqual(noStoreHost.counts, { status: 0, sessions: 0, calls: [], closed: 0 })
})

test("the broker issues a continuation only when the cursor retains every failed event", async () => {
  const current = grantsFor(harbour, { grantId: "grn_harbour" })
  const kept = { external_id: "retry", code: "UNAVAILABLE", kept: true }
  const missing = { external_id: "missing", code: "RATE_LIMITED" }
  for (const failed of [[missing], [kept, missing], [kept]]) {
    const store = memoryCursorStore()
    const { host, counts } = fakeHost(harbour, {
      answer: () => ({ ...(harbourPage as Record<string, unknown>), events: [], cursor: "next", failed, more: false }),
    })
    const handlers = handlersFor(runtimeFor(host, current, { cursors: store }))
    const base = brokerRequest(harbour, "grn_harbour", { limit: 1 })
    const load = async (request: typeof base) => brokerAnswerOf(await handlers.broker_read?.run({ request: await sealedRequest(request, current) }, makeCall()))
    const first = await load(base)
    assert.equal(first.ok, true, first.ok ? "" : first.message)
    const mayAdvance = !failed.includes(missing)
    assert.equal(store.records.size, mayAdvance ? 1 : 0)
    const resumed = await load({ ...base, cursor: "next" })
    assert.equal(resumed.ok ? "ok" : resumed.code, mayAdvance ? "ok" : "CURSOR_INVALID")
    assert.equal(counts.calls.length, mayAdvance ? 2 : 1)
  }
})

test("a cursor keeps its actual prior binding; changed cursors and changed bindings refuse", async () => {
  let current = grantsFor(harbour, { grantId: "grn_harbour" })
  const { host, counts } = fakeHost(harbour, {
    answer: (request) => {
      const input = request.input as { readonly cursor?: string }
      const page = harbourPage as { readonly events: readonly unknown[] }
      return {
        ...(harbourPage as Record<string, unknown>),
        events: page.events.slice(0, 1),
        cursor: input.cursor === undefined ? "cursor-page-2" : "cursor-page-3",
        more: true,
      }
    },
  })
  const handlers = handlersFor(runtimeFor(host, () => current))
  const base = brokerRequest(harbour, "grn_harbour", { limit: 1 })
  const firstRequest = await sealedRequest(base, current)
  const first = brokerAnswerOf(await handlers.broker_read?.run({ request: firstRequest }, makeCall()))
  assert.equal(first.ok, true, first.ok ? "" : first.message)
  assert.equal(counts.sessions, 1)
  assert.equal(counts.calls.length, 1)

  const secondRequest = await sealedRequest({ ...base, cursor: "cursor-page-2" }, current)
  const second = brokerAnswerOf(await handlers.broker_read?.run({ request: secondRequest }, makeCall()))
  assert.equal(second.ok, true, second.ok ? "" : second.message)
  assert.equal(counts.sessions, 2)
  assert.equal((counts.calls[1] as { readonly input: { readonly cursor?: string } }).input.cursor, "cursor-page-2")

  const foreignRequest = await sealedRequest({ ...base, cursor: "cursor-never-issued" }, current)
  const foreign = brokerAnswerOf(await handlers.broker_read?.run({ request: foreignRequest }, makeCall()))
  assert.equal(foreign.ok, false)
  assert.equal(foreign.ok === false ? foreign.code : "", "CURSOR_INVALID")
  assert.match(foreign.ok === false ? (foreign.next ?? "") : "", /Restart/i)
  assert.equal(counts.sessions, 2)
  assert.equal(counts.calls.length, 2)

  const revised = grantsFor(harbour, { grantId: "grn_harbour", revision: 2 })
  current = revised
  const changedRequest = await sealedRequest({ ...base, cursor: "cursor-page-2" }, revised)
  const changed = brokerAnswerOf(await handlers.broker_read?.run({ request: changedRequest }, makeCall()))
  assert.equal(changed.ok, false, "a cursor from another binding is not restamped with the current binding")
  assert.equal(changed.ok === false ? changed.code : "", "CURSOR_INVALID")
  assert.match(changed.ok === false ? (changed.next ?? "") : "", /Restart/i)
  assert.equal(counts.sessions, 2)
  assert.equal(counts.calls.length, 2)
})

test("rechecks consult current authority and refuse revocation or an unavailable grant store", async () => {
  const active = grantsFor(snap, { grantId: "grn_active" })
  let current = active
  const revoked = fakeHost(snap, {
    afterStatus: () => {
      current = []
    },
  })
  const handlers = handlersFor(runtimeFor(revoked.host, () => current))
  const request = await sealedRequest(brokerRequest(snap, "grn_active", { params: { window: "-1h" } }), active)
  const revokedAnswer = brokerAnswerOf(await handlers.broker_read?.run({ request }, makeCall()))
  assert.equal(revokedAnswer.ok, false)
  assert.equal(revokedAnswer.ok === false ? revokedAnswer.code : "", "PERMISSION_DENIED")
  assert.equal(revoked.counts.sessions, 0)
  assert.equal(revoked.counts.calls.length, 0)

  let reads = 0
  const unavailableHost = fakeHost(snap)
  const unavailableHandlers = handlersFor(
    runtimeFor(unavailableHost.host, () => {
      reads += 1
      if (reads > 1) throw new Error("the grant store is unavailable")
      return active
    }),
  )
  const unavailableRequest = await sealedRequest(brokerRequest(snap, "grn_active", { params: { window: "-1h" } }), active)
  const unavailable = brokerAnswerOf(await unavailableHandlers.broker_read?.run({ request: unavailableRequest }, makeCall()))
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.ok === false ? unavailable.code : "", "UNAVAILABLE")
  assert.ok(reads > 1, "the authority resolver re-read the current grant store")
  assert.deepEqual(unavailableHost.counts, { status: 0, sessions: 0, calls: [], closed: 0 })
})

test("a target read failure is redacted before it crosses the broker boundary", async () => {
  const credential = ["sk", "live", "a".repeat(24)].join("_")
  const { host, counts } = fakeHost(harbour, { callError: new Error(`provider failed: Bearer ${credential}?signature=secret-value`) })
  const grants = grantsFor(harbour, { grantId: "grn_harbour" })
  const handlers = handlersFor(runtimeFor(host, grants))
  const request = await sealedRequest(brokerRequest(harbour, "grn_harbour"), grants)
  const answer = brokerAnswerOf(await handlers.broker_read?.run({ request }, makeCall()))
  assert.equal(answer.ok, false)
  const text = JSON.stringify(answer)
  assert.doesNotMatch(text, /sk_live_/)
  assert.doesNotMatch(text, /signature=secret-value/)
  assert.equal(counts.sessions, 1, "the allowed read did open its one fenced session")
})

test("catalogue.list relays a complete and a partial plugin answer with strict status and redacted problems", async () => {
  const credential = ["sk", "live", "b".repeat(24)].join("_")
  const statusError = new Error(`status failed: Bearer ${credential}?signature=secret-value`)
  const host: CallHost = {
    listing: async () => ({
      plugins: [harbour, glyph],
      problems: [{ target: "@scope/broken", problems: [`failed with Bearer ${credential}`] }],
    }),
    installed: async (name) => [harbour, glyph].find((entry) => entry.package === name),
    status: async ({ package: name }) => {
      if (name === glyph.package) throw statusError
      return {
        name: "harbour",
        version: "0.0.0",
        host: { version: "2.6.7", range: "2.6.7", tested: [] },
        state: "ready",
        accounts: [{ alias: "work", state: "ready" }],
        unguardedAgents: [],
        nextStep: null,
      }
    },
    openSession: async () => {
      throw new Error("list must not open a session")
    },
    call: async () => {
      throw new Error("list must not call a target method")
    },
  }
  const handlers = handlersFor(runtimeFor(host, []))
  const answer = (await handlers.list?.run({}, makeCall())) as {
    readonly trust: string
    readonly plugins: readonly {
      readonly package: string
      readonly directory?: unknown
      readonly status: { readonly ok: boolean; readonly code?: string; readonly message?: string }
    }[]
    readonly problems: readonly { readonly problems: readonly string[] }[]
  }
  assert.equal(answer.trust, "untrusted")
  assert.equal(answer.plugins.length, 2)
  const complete = answer.plugins.find((plugin) => plugin.package === harbour.package)
  const partial = answer.plugins.find((plugin) => plugin.package === glyph.package)
  assert.equal(complete?.status.ok, true)
  assert.equal(partial?.status.ok, false)
  assert.equal(partial?.status.code, "UNAVAILABLE")
  assert.ok(answer.plugins.every((plugin) => plugin.directory === undefined), "no filesystem directory is exposed")
  const text = JSON.stringify(answer)
  assert.doesNotMatch(text, /sk_live_/)
  assert.doesNotMatch(text, /signature=secret-value/)
})

test("action preview and commit refusals leave zero target effects; a valid commit passes the grant through unchanged", async () => {
  const actionBase = {
    package: brass.package,
    version: brass.version,
    manifestHash: brass.hash,
    consumer: "viewer-a",
    action: "brass.note",
  }
  const grantSpec: GrantSpec = {
    consumer: "viewer-a",
    principal: CALLER_PRINCIPAL,
    tenant: CALLER_TENANT,
    action: "brass.note",
    account: "default",
    manifestHash: brass.hash,
    selection: { kind: "whole" },
  }

  const disabled = fakeHost(brass)
  const disabledHandlers = handlersFor(runtimeFor(disabled.host, [{ ...grantSpec, disabled: true }]))
  const previewDenied = await disabledHandlers.broker_act?.run({ request: { ...actionBase, input: { text: "no" } } }, makeCall()).catch((error: unknown) => error)
  assert.ok(previewDenied instanceof Error)
  assert.match(previewDenied.message, /^SOURCE_DISABLED:/)
  assert.deepEqual(disabled.counts, { status: 0, sessions: 0, calls: [], closed: 0 })

  const noToken = fakeHost(brass)
  const noTokenHandlers = handlersFor(runtimeFor(noToken.host, [grantSpec]))
  const missing = await noTokenHandlers.broker_act_commit?.run({ request: { ...actionBase, planId: "plan-1" } }, makeCall()).catch((error: unknown) => error)
  assert.ok(missing instanceof Error)
  assert.match(missing.message, /^PERMISSION_DENIED:/)
  assert.deepEqual(noToken.counts, { status: 0, sessions: 0, calls: [], closed: 0 })

  const stale = fakeHost(brass)
  const staleHandlers = handlersFor(runtimeFor(stale.host, [grantSpec]))
  const staleAnswer = await staleHandlers.broker_act_commit
    ?.run({ request: { ...actionBase, manifestHash: `sha256:${"0".repeat(64)}`, planId: "plan-1", grant: "token" } }, makeCall())
    .catch((error: unknown) => error)
  assert.ok(staleAnswer instanceof Error)
  assert.match(staleAnswer.message, /^PERMISSION_DENIED:/)
  assert.deepEqual(stale.counts, { status: 0, sessions: 0, calls: [], closed: 0 })

  const wrongPreviewVersion = fakeHost(brass)
  const wrongPreviewHandlers = handlersFor(runtimeFor(wrongPreviewVersion.host, [grantSpec]))
  const wrongPreviewAnswer = await wrongPreviewHandlers.broker_act
    ?.run({ request: { ...actionBase, version: "9.9.9", input: { text: "example-wrong-version" } } }, makeCall())
    .catch((error: unknown) => error)
  assert.ok(wrongPreviewAnswer instanceof Error)
  assert.match(wrongPreviewAnswer.message, /^PERMISSION_DENIED:/)
  assert.match(wrongPreviewAnswer.message, /is installed at .*, not 9\.9\.9/)
  assert.deepEqual(wrongPreviewVersion.counts, { status: 0, sessions: 0, calls: [], closed: 0 })

  const wrongCommitVersion = fakeHost(brass)
  const wrongCommitHandlers = handlersFor(runtimeFor(wrongCommitVersion.host, [grantSpec]))
  const wrongCommitAnswer = await wrongCommitHandlers.broker_act_commit
    ?.run({ request: { ...actionBase, version: "9.9.9", planId: "plan-1", grant: "example-grant" } }, makeCall())
    .catch((error: unknown) => error)
  assert.ok(wrongCommitAnswer instanceof Error)
  assert.match(wrongCommitAnswer.message, /^PERMISSION_DENIED:/)
  assert.match(wrongCommitAnswer.message, /is installed at .*, not 9\.9\.9/)
  assert.deepEqual(wrongCommitVersion.counts, { status: 0, sessions: 0, calls: [], closed: 0 })

  const allowed = fakeHost(brass)
  const allowedHandlers = handlersFor(runtimeFor(allowed.host, [grantSpec]))
  const preview = (await allowedHandlers.broker_act?.run({ request: { ...actionBase, input: { text: "approved" } } }, makeCall())) as {
    readonly phase: string
    readonly preview: { readonly planId: string; readonly method: string; readonly trust: string }
  }
  assert.equal(preview.phase, "preview")
  assert.equal(preview.preview.trust, "untrusted")
  const forwardedGrant = "synthetic-grant-fixture"
  const committed = (await allowedHandlers.broker_act_commit?.run({ request: { ...actionBase, planId: preview.preview.planId, grant: forwardedGrant } }, makeCall())) as {
    readonly phase: string
    readonly result: { readonly output: { readonly text: string }; readonly trust: string }
  }
  assert.equal(committed.phase, "commit")
  assert.equal(committed.result.trust, "untrusted")
  const commitCall = allowed.counts.calls.at(-1)
  assert.equal(commitCall?.method, "save_note")
  assert.deepEqual(commitCall?.input, { planId: preview.preview.planId })
  assert.equal(commitCall?.grant, forwardedGrant)
  assert.equal(commitCall?.consumer, "viewer-a")
  assert.equal(allowed.counts.sessions, 2)
  assert.equal(allowed.counts.closed, 2)
})

test("an installed version change between preview and commit refuses the commit before any target status, session or call", async () => {
  const initial: CatalogPlugin = { ...brass, version: "1.0.0" }
  let installed: CatalogPlugin | undefined = initial
  const f = fakeHost(initial)
  f.host.installed = async (name) => (name === initial.package ? installed : undefined)
  const grantSpec: GrantSpec = {
    consumer: "viewer-a",
    principal: CALLER_PRINCIPAL,
    tenant: CALLER_TENANT,
    action: "brass.note",
    account: "default",
    manifestHash: initial.hash,
    selection: { kind: "whole" },
  }
  const handlers = handlersFor(runtimeFor(f.host, [grantSpec]))
  const request = {
    package: initial.package,
    version: "1.0.0",
    manifestHash: initial.hash,
    consumer: "viewer-a",
    action: "brass.note",
  }
  const preview = (await handlers.broker_act?.run({ request: { ...request, input: { text: "approved" } } }, makeCall())) as {
    readonly preview: { readonly planId: string }
  }
  assert.equal(preview.preview.planId, "plan-from-target")
  const afterPreview = { ...f.counts, calls: [...f.counts.calls] }
  assert.equal(f.counts.calls.length, 1)

  installed = { ...initial, version: "2.0.0" }
  const stale = await handlers.broker_act_commit
    ?.run({ request: { ...request, planId: preview.preview.planId, grant: "synthetic-grant-fixture" } }, makeCall())
    .catch((error: unknown) => error)
  assert.ok(stale instanceof Error)
  assert.match(stale.message, /^PERMISSION_DENIED:/)
  assert.match(stale.message, /is installed at 2\.0\.0, not 1\.0\.0/)
  assert.deepEqual(f.counts, afterPreview, "the stale commit adds no target status, session or call")
})

test("expired, foreign-caller and unverified action grants are refused before any target call", async () => {
  const actionBase = {
    package: brass.package,
    version: brass.version,
    manifestHash: brass.hash,
    consumer: "viewer-a",
    action: "brass.note",
  }
  const baseGrant: GrantSpec = {
    consumer: "viewer-a",
    principal: CALLER_PRINCIPAL,
    tenant: CALLER_TENANT,
    action: "brass.note",
    account: "default",
    manifestHash: brass.hash,
    selection: { kind: "whole" },
  }
  for (const [name, grant, match] of [
    ["expired", { ...baseGrant, expiresAt: "2026-12-22T11:59:59.000Z" }, /^PERMISSION_DENIED: .*expired/],
    ["expiry equal to now", { ...baseGrant, expiresAt: "2026-12-22T12:00:00.000Z" }, /^PERMISSION_DENIED: .*expired/],
    ["another principal", { ...baseGrant, principal: "mailto:other@example.test" }, /^PERMISSION_DENIED:/],
    ["another tenant", { ...baseGrant, tenant: "acc_other" }, /^PERMISSION_DENIED:/],
  ] as const) {
    const previewHost = fakeHost(brass)
    const preview = await handlersFor(runtimeFor(previewHost.host, [grant]))
      .broker_act?.run({ request: { ...actionBase, input: { text: name } } }, makeCall())
      .catch((error: unknown) => error)
    assert.ok(preview instanceof Error, name)
    assert.match(preview.message, match, name)
    assert.deepEqual(previewHost.counts, { status: 0, sessions: 0, calls: [], closed: 0 }, name)

    const commitHost = fakeHost(brass)
    const commit = await handlersFor(runtimeFor(commitHost.host, [grant]))
      .broker_act_commit?.run({ request: { ...actionBase, planId: "plan", grant: "token" } }, makeCall())
      .catch((error: unknown) => error)
    assert.ok(commit instanceof Error, name)
    assert.match(commit.message, match, name)
    assert.deepEqual(commitHost.counts, { status: 0, sessions: 0, calls: [], closed: 0 }, name)
  }

  const unverifiedHost = fakeHost(brass)
  const unverified = await handlersFor(runtimeFor(unverifiedHost.host, [baseGrant], { principal: null }))
    .broker_act?.run({ request: { ...actionBase, input: { text: "no caller" } } }, makeCall())
    .catch((error: unknown) => error)
  assert.ok(unverified instanceof Error)
  assert.match(unverified.message, /^PERMISSION_DENIED:/)
  assert.deepEqual(unverifiedHost.counts, { status: 0, sessions: 0, calls: [], closed: 0 })
})

test("the grant parser refuses malformed grant records and accepts canonical expiry", () => {
  assert.deepEqual(parseGrants(undefined), [], "no grants is an empty grant list")
  const hash = harbour.hash
  const binding = { principal: CALLER_PRINCIPAL, tenant: CALLER_TENANT }
  for (const malformed of [
    { consumer: "viewer-a", account: "work", manifestHash: hash },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, tenant: CALLER_TENANT },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, principal: CALLER_PRINCIPAL },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, ...binding, principal: "" },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, ...binding, tenant: "" },
    { consumer: "viewer-a", source: "harbour.notes", action: "brass.note", account: "work", manifestHash: hash, ...binding },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: "sha256:short", ...binding },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, ...binding, disabled: "yes" },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, ...binding, scope: {} },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, ...binding, scope: { spaces: [] } },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, ...binding, selection: { kind: "restricted", values: {} } },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, ...binding, selection: { kind: "restricted", values: { spaces: [] } } },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, ...binding, scope: { spaces: ["s1"] }, selection: { kind: "whole" } },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, ...binding, selection: { kind: "whole" }, revision: -1 },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, ...binding, actor: "spoof" },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, ...binding, expiresAt: "2026-12-22T11:00:00Z" },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, ...binding, expiresAt: "2026-12-22T11:00:00.000+00:00" },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, ...binding, expiresAt: "2026-12-22" },
    { consumer: "viewer-a", source: "harbour.notes", account: "work", manifestHash: hash, ...binding, expiresAt: "2026-02-30T11:00:00.000Z" },
  ]) {
    assert.throws(() => parseGrants([malformed]), /OPTIONS_INVALID/, JSON.stringify(malformed))
  }
  const canonical = parseGrants([
    {
      consumer: "viewer-a",
      source: "harbour.notes",
      account: "work",
      manifestHash: hash,
      ...binding,
      expiresAt: "2026-12-22T11:00:00.000Z",
    },
  ])[0]
  assert.equal(canonical?.expiresAt, "2026-12-22T11:00:00.000Z")
  const grant = parseGrants([
    {
      consumer: "viewer-a",
      source: "snap.items",
      account: "default",
      manifestHash: snap.hash,
      selection: { kind: "restricted", values: { spaces: ["s2", "s1"], labels: ["x"] } },
      grantId: "grn_explicit",
      revision: 3,
      ...binding,
    },
  ])[0]
  assert.ok(grant !== undefined)
  assert.equal(grant.grantId, "grn_explicit")
  assert.equal(grant.revision, 3)
  assert.deepEqual(selectionFor(grant), { kind: "restricted", values: { spaces: ["s2", "s1"], labels: ["x"] } })
})
