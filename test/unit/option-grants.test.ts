/**
 * `options.grants` on plain OpenCode: parsing, allowed reads/actions, and every refusal.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  optionActGrant,
  optionGrantsOf,
  optionReadGrant,
  precheckOptionActGrant,
  precheckOptionReadGrant,
} from "../../src/grants.ts"
import { handlersFor, type HandlerRuntime } from "../../src/handlers/index.ts"
import type { CallHost } from "../../src/host/broker.ts"
import { manifest, version } from "../../src/manifest.ts"
import { isLegacyBrokerRequest } from "../../src/requests.ts"
import { readInstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { fileURLToPath } from "node:url"
import { dirname, join, resolve } from "node:path"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const NOW = Date.parse("2026-12-27T01:00:00.000Z")
const FUTURE = "2027-01-01T00:00:00.000Z"
const PAST = "2026-12-01T00:00:00.000Z"
const HASH_A = `sha256:${"a".repeat(64)}`
const HASH_B = `sha256:${"b".repeat(64)}`

function loadFixture(relative: string) {
  const parsed = readInstalledManifest(join(root, relative))
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.problems.join("; "))
  return { ...parsed.value, target: parsed.value.package }
}

const harbour = loadFixture("test/fixtures/contract-examples/integration")
const brass = loadFixture("test/fixtures/brass-plugin")

function fakeHost(
  target: typeof harbour,
  accounts: readonly string[] = ["work", "personal"],
  onCall?: (input: Record<string, unknown>) => unknown,
) {
  const counts = { status: 0, sessions: 0, closed: 0, calls: [] as Record<string, unknown>[] }
  const host: CallHost = {
    async listing() {
      return { trust: "untrusted", plugins: [target], problems: [] }
    },
    async installed(name) {
      return name === target.package ? target : undefined
    },
    async status() {
      counts.status++
      return {
        name: target.manifest.plugin.name,
        version: target.version,
        host: { version: "2.6.7", range: "2.6.7", tested: [] },
        state: "ready",
        accounts: accounts.map((alias) => ({ alias, state: "ready" })),
        unguardedAgents: [],
        nextStep: null,
      }
    },
    async openSession() {
      counts.sessions++
      return {
        sessionID: `ses_${counts.sessions}`,
        async close() {
          counts.closed++
        },
      }
    },
    async call(request) {
      counts.calls.push(request.input as Record<string, unknown>)
      if (onCall !== undefined) return onCall(request.input as Record<string, unknown>)
      if (target.package === harbour.package) {
        return {
          source: "notes",
          account: (request.input.account as string) ?? "work",
          owner: { id: "mailto:owner@example.test", label: "Owner" },
          events: [],
          cursor: "cur_next",
          more: false,
          trust: "untrusted",
        }
      }
      return {
        planId: "plan_1",
        output: { text: "ok" },
        account: "default",
        trust: "untrusted",
      }
    },
  }
  return { host, counts }
}

function makeCall() {
  return {
    sessionID: "ses_caller",
    agent: "build",
    messageID: "msg_1",
    id: "call_1",
    door: "rpc" as const,
    traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
    signal: new AbortController().signal,
    progress: async () => undefined,
    account: "default",
    bus: {} as never,
    unguardedAgents: async () => ({ ok: true as const, agents: [] }),
  }
}

function runtimeFor(host: CallHost, grants: ReturnType<typeof optionGrantsOf>): HandlerRuntime {
  return {
    manifest,
    version,
    hostVersion: "2.6.7",
    clock: () => NOW,
    timeZone: "UTC",
    grants,
    hasAuthority: () => false,
    authority: () => undefined,
    host: () => host,
  }
}

function harbourReadRequest(extra: Readonly<Record<string, unknown>> = {}) {
  return {
    package: harbour.package,
    version: harbour.version,
    manifestHash: harbour.hash,
    consumer: "decisions",
    source: "harbour.notes",
    account: "work",
    limit: 10,
    ...extra,
  }
}

function brassActRequest(extra: Readonly<Record<string, unknown>> = {}) {
  return {
    package: brass.package,
    version: brass.version,
    manifestHash: brass.hash,
    consumer: "test-app",
    action: "brass.note",
    ...extra,
  }
}

function errorCode(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    const record = error as { readonly refusal?: { readonly code?: string }; readonly message?: string }
    return record.refusal?.code ?? (record.message?.split(":")[0] ?? "")
  }
  assert.fail("expected refusal")
}

test("optionGrantsOf validates option grants strictly", () => {
  assert.deepEqual(optionGrantsOf({}), [])
  assert.throws(() => optionGrantsOf({ grants: "bad" }), /OPTIONS_INVALID/)
  assert.throws(() => optionGrantsOf({ grants: [null] }), /OPTIONS_INVALID/)
  assert.throws(() => optionGrantsOf({ grants: [{ consumer: "a", source: "s", account: "work", manifestHash: HASH_A, extra: true }] }), /OPTIONS_INVALID/)
  assert.throws(() => optionGrantsOf({ grants: [{ consumer: "a", source: "s", account: "work", manifestHash: "sha256:short" }] }), /OPTIONS_INVALID/)
  assert.throws(() => optionGrantsOf({ grants: [{ consumer: "a", account: "work", manifestHash: HASH_A }] }), /OPTIONS_INVALID/)
  assert.throws(() => optionGrantsOf({ grants: [{ consumer: "a", source: "s", action: "x", account: "work", manifestHash: HASH_A }] }), /OPTIONS_INVALID/)
  assert.throws(() => optionGrantsOf({ grants: [{ consumer: "a", source: "s", account: "work", manifestHash: HASH_A, scope: { spaces: [] } }] }), /OPTIONS_INVALID/)
  assert.throws(() => optionGrantsOf({ grants: [{ consumer: "a", action: "x", account: "work", manifestHash: HASH_A, scope: { spaces: ["s1"] } }] }), /OPTIONS_INVALID/)
  assert.throws(() => optionGrantsOf({ grants: [{ consumer: "a", source: "s", account: "work", manifestHash: HASH_A, disabled: "yes" }] }), /OPTIONS_INVALID/)
  assert.throws(() => optionGrantsOf({ grants: [{ consumer: "a", source: "s", account: "work", manifestHash: HASH_A, expiresAt: "" }] }), /OPTIONS_INVALID/)
  const parsed = optionGrantsOf({
    grants: [{ consumer: "decisions", source: "harbour.notes", account: "work", manifestHash: HASH_A, scope: { spaces: ["s1"] }, expiresAt: FUTURE }],
  })
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0]?.expiresAt, FUTURE)
})

test("isLegacyBrokerRequest accepts the base request and rejects unknown or v2-only fields", () => {
  const valid = harbourReadRequest()
  assert.equal(isLegacyBrokerRequest(valid), true)
  assert.equal(isLegacyBrokerRequest({ ...valid, scope: { spaces: ["s1"] }, cursor: "c1", since: "-1d" }), true)
  assert.equal(isLegacyBrokerRequest({ ...valid, consumer: undefined }), false)
  assert.equal(isLegacyBrokerRequest({ ...valid, consumer: "" }), false)
  assert.equal(isLegacyBrokerRequest({ ...valid, source: "" }), false)
  assert.equal(isLegacyBrokerRequest({ ...valid, manifestHash: "sha256:bad" }), false)
  assert.equal(isLegacyBrokerRequest({ ...valid, grantId: "grn_1" }), false)
  assert.equal(isLegacyBrokerRequest({ ...valid, selection: { kind: "whole" } }), false)
  assert.equal(isLegacyBrokerRequest({ ...valid, cacheKey: HASH_B }), false)
  assert.equal(isLegacyBrokerRequest({ ...valid, extra: 1 }), false)
  assert.equal(isLegacyBrokerRequest({ ...valid, scope: { spaces: [] } }), false)
  assert.equal(isLegacyBrokerRequest({ ...valid, limit: 0 }), false)
  assert.equal(isLegacyBrokerRequest({ ...valid, thumbnails: false }), false)
})

test("optionReadGrant refuses missing source, other consumer, other manifest, other account, disabled, expired and widened scope", () => {
  const grants = optionGrantsOf({
    grants: [
      { consumer: "decisions", source: "harbour.notes", account: "work", manifestHash: HASH_A, scope: { spaces: ["s1", "s2"], channels: ["c1"] }, expiresAt: FUTURE },
      { consumer: "disabled-app", source: "harbour.notes", account: "work", manifestHash: HASH_A, disabled: true },
      { consumer: "expired-app", source: "harbour.notes", account: "work", manifestHash: HASH_A, expiresAt: PAST },
      { consumer: "boundary-app", source: "harbour.notes", account: "work", manifestHash: HASH_A, scope: { spaces: ["s1"] }, expiresAt: new Date(NOW).toISOString() },
      { consumer: "bad-date-app", source: "harbour.notes", account: "work", manifestHash: HASH_A, expiresAt: "not-a-date" },
    ],
  })
  assert.equal(errorCode(() => optionReadGrant(grants, { consumer: "decisions", source: "harbour.other", account: "work", manifestHash: HASH_A }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => optionReadGrant(grants, { consumer: "other-app", source: "harbour.notes", account: "work", manifestHash: HASH_A }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => optionReadGrant(grants, { consumer: "decisions", source: "harbour.notes", account: "work", manifestHash: HASH_B }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => optionReadGrant(grants, { consumer: "decisions", source: "harbour.notes", account: "personal", manifestHash: HASH_A }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => optionReadGrant(grants, { consumer: "disabled-app", source: "harbour.notes", account: "work", manifestHash: HASH_A }, NOW)), "SOURCE_DISABLED")
  assert.equal(errorCode(() => optionReadGrant(grants, { consumer: "expired-app", source: "harbour.notes", account: "work", manifestHash: HASH_A }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => optionReadGrant(grants, { consumer: "boundary-app", source: "harbour.notes", account: "work", manifestHash: HASH_A }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => optionReadGrant(grants, { consumer: "bad-date-app", source: "harbour.notes", account: "work", manifestHash: HASH_A }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => optionReadGrant(grants, { consumer: "decisions", source: "harbour.notes", account: "work", manifestHash: HASH_A, scope: { spaces: ["s3"] } }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => optionReadGrant(grants, { consumer: "decisions", source: "harbour.notes", account: "work", manifestHash: HASH_A, scope: { extra: ["x"] } }, NOW)), "PERMISSION_DENIED")
  // Narrowing one key preserves the other granted restriction.
  const narrowed = optionReadGrant(grants, { consumer: "decisions", source: "harbour.notes", account: "work", manifestHash: HASH_A, scope: { spaces: ["s1"] } }, NOW,
    { keys: [{ key: "spaces", kind: "set", independent: true, describe: "Spaces." }, "channels"], describe: "Filters." })
  assert.deepEqual(narrowed.effectiveScope, { spaces: ["s1"], channels: ["c1"] })
  // An empty scope object never drops the granted restriction.
  const emptyScope = optionReadGrant(grants, { consumer: "decisions", source: "harbour.notes", account: "work", manifestHash: HASH_A, scope: {} }, NOW)
  assert.deepEqual(emptyScope.effectiveScope, { spaces: ["s1", "s2"], channels: ["c1"] })
  // Prechecks also catch missing, other manifest, disabled and expired grants before status.
  assert.equal(errorCode(() => precheckOptionReadGrant(grants, { consumer: "other-app", source: "harbour.notes", manifestHash: HASH_A }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => precheckOptionReadGrant(grants, { consumer: "decisions", source: "harbour.notes", manifestHash: HASH_B }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => precheckOptionReadGrant(grants, { consumer: "disabled-app", source: "harbour.notes", manifestHash: HASH_A }, NOW)), "SOURCE_DISABLED")
  assert.equal(errorCode(() => precheckOptionReadGrant(grants, { consumer: "expired-app", source: "harbour.notes", manifestHash: HASH_A }, NOW)), "PERMISSION_DENIED")
})

test("incomplete grants require explicit exact consent even for independent sets", () => {
  const base = { consumer: "decisions", source: "harbour.notes", account: "work", manifestHash: HASH_A }
  const grant = { ...base, scope: { spaces: ["a", "b"] } }
  const declaration = { keys: [{ key: "spaces", kind: "set" as const, independent: true, describe: "Spaces." }, "channels"], describe: "Filters." }
  for (const request of [base, { ...base, scope: {} }, { ...base, scope: { spaces: ["a"] } }]) {
    assert.equal(errorCode(() => optionReadGrant([grant], request, NOW, declaration)), "PERMISSION_DENIED")
  }
  assert.deepEqual(optionReadGrant([grant], grant, NOW, declaration).effectiveScope, grant.scope)
})

test("equivalent sets have one meaning for matching and inheritance, even when narrowing is forbidden", () => {
  const base = { consumer: "decisions", source: "harbour.notes", account: "work", manifestHash: HASH_A }
  const grant = { ...base, scope: { spaces: ["a", "b"] } }
  const reversed = { ...base, scope: { spaces: ["b", "a"] } }
  for (const dynamic of [true, false]) {
    const declaration = { keys: [{ key: "spaces", kind: "set" as const, dynamic, independent: false, describe: "Spaces." }], describe: "Spaces." }
    assert.deepEqual(optionReadGrant([grant], reversed, NOW, declaration).effectiveScope, reversed.scope)
    assert.deepEqual(optionReadGrant([grant, reversed], base, NOW, declaration).effectiveScope, grant.scope)
    for (const spaces of [["a"], ["b", "c"], ["a", "b", "c"]]) {
      assert.equal(errorCode(() => optionReadGrant([grant], { ...base, scope: { spaces } }, NOW, declaration)), "PERMISSION_DENIED")
    }
  }
})

test("stock set cardinality and dispatch use the same unique members", async () => {
  const keys = [{ key: "spaces", kind: "set" as const, independent: true, cardinality: { min: 2, max: 2 }, describe: "Two spaces." }]
  const sources = harbour.manifest.sources.map((s) => ({ ...s, scope: { keys, describe: "Spaces." } }))
  const f = fakeHost({ ...harbour, manifest: { ...harbour.manifest, sources } })
  const grants = optionGrantsOf({ grants: [{ consumer: "decisions", source: "harbour.notes", account: "work", manifestHash: harbour.hash, scope: { spaces: ["a", "b"] } }] })
  const broker = handlersFor(runtimeFor(f.host, grants)).broker_read
  assert.ok(broker)
  for (const spaces of [["a", "a"], ["b", "a", "b"]]) {
    const answer = await broker.run({ request: harbourReadRequest({ scope: { spaces } }) }, makeCall()) as { ok: boolean }
    assert.equal(answer.ok, spaces.includes("b"))
  }
  assert.deepEqual(f.counts.calls.map((call) => call.scope), [{ spaces: ["a", "b"] }])
})

test("stock grants preserve exact query strings, scalar order and opaque arrays through dispatch", async () => {
  const keys = [
    { key: "query", kind: "opaque" as const, describe: "The complete query." },
    { key: "order", kind: "scalar" as const, describe: "The read order." },
    { key: "paths", kind: "opaque" as const, describe: "The complete ordered list.", cardinality: { min: 1, max: 4 } },
  ]
  const sources = harbour.manifest.sources.map((s) => ({ ...s, scope: { keys, describe: "Exact filters." } }))
  const target = { ...harbour, manifest: { ...harbour.manifest, sources } }
  const base = { consumer: "decisions", source: "harbour.notes", account: "work", manifestHash: harbour.hash }
  const scope = { query: "  label:work OR from:agent  ", order: "newest", paths: ["b", "a"] }
  const grants = optionGrantsOf({ grants: [{ ...base, scope }, { ...base, scope: { ...scope, query: "other", order: "oldest" } }] })
  for (const [requested, ok] of [
    [{ query: scope.query }, true],
    [scope, true],
    [{ ...scope, query: scope.query.trim() }, false],
    [{ query: scope.query, order: "oldest" }, false],
    [{ ...scope, paths: ["a"] }, false],
    [{ ...scope, paths: ["a", "b"] }, false],
    [{ ...scope, order: ["newest"] }, false],
    [{}, false],
  ] as const) {
    const f = fakeHost(target)
    const answer = await handlersFor(runtimeFor(f.host, grants)).broker_read?.run(
      { request: harbourReadRequest({ scope: requested }) }, makeCall(),
    ) as { ok: boolean }
    assert.equal(answer.ok, ok, JSON.stringify(answer))
    assert.equal(f.counts.calls.length, ok ? 1 : 0)
    if (ok) assert.deepEqual(f.counts.calls[0]?.scope, scope)
  }
  const f = fakeHost(target)
  const whole = optionGrantsOf({ grants: [base] })
  for (const invalid of [{ order: ["newest"] }, { paths: "a" }, { wrong: "a" }]) {
    const result = await handlersFor(runtimeFor(f.host, whole)).broker_read?.run(
      { request: harbourReadRequest({ scope: invalid }) }, makeCall(),
    ) as { ok: boolean }
    assert.equal(result.ok, false)
  }
  assert.equal(f.counts.sessions, 0)
})

test("stock snapshots check scope-bound parameters against the inherited scalar", async () => {
  const source = {
    id: "harbour.item", kind: "snapshot" as const, method: "read_note", private: true, category: "document" as const,
    operations: ["harbour.notes.get"], cost: { class: "free" as const }, output: "x-harbour/item" as const,
    outputSchema: { type: "object", properties: { text: { type: "string" } }, additionalProperties: false },
    scope: { keys: [{ key: "file", kind: "scalar" as const, describe: "File id." }], describe: "One file." },
    params: { fileId: { type: "string" as const, binding: { kind: "scope" as const, key: "file" }, required: true, describe: "File id." } },
  }
  const target = { ...harbour, manifest: { ...harbour.manifest, sources: [source] } }
  const grant = { consumer: "decisions", source: source.id, account: "work", manifestHash: harbour.hash }
  const grants = optionGrantsOf({ grants: [{ ...grant, scope: { file: "granted" } }] })
  const f = fakeHost(target, ["work"], () => ({ trust: "untrusted", account: "work", asOf: "2026-12-27T00:00:00.000Z", data: { text: "ok" } }))
  const broker = handlersFor(runtimeFor(f.host, grants)).broker_read
  assert.ok(broker)
  for (const fileId of ["other", "granted"]) {
    const request = { ...grant, package: target.package, version: target.version, params: { fileId } }
    const result = await broker.run({ request }, makeCall()) as { ok: boolean }
    assert.equal(result.ok, fileId === "granted", JSON.stringify(result))
  }
  assert.deepEqual(f.counts.calls, [{ account: "work", scope: { file: "granted" }, fileId: "granted" }])
})

test("optionActGrant refuses missing method, other consumer, other manifest, other account, disabled and expired grants", () => {
  const grants = optionGrantsOf({
    grants: [
      { consumer: "test-app", action: "brass.note", account: "default", manifestHash: HASH_A, expiresAt: FUTURE },
      { consumer: "disabled-app", action: "brass.note", account: "default", manifestHash: HASH_A, disabled: true },
      { consumer: "expired-app", action: "brass.note", account: "default", manifestHash: HASH_A, expiresAt: PAST },
    ],
  })
  assert.equal(errorCode(() => optionActGrant(grants, { consumer: "test-app", action: "brass.other", account: "default", manifestHash: HASH_A }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => optionActGrant(grants, { consumer: "other-app", action: "brass.note", account: "default", manifestHash: HASH_A }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => optionActGrant(grants, { consumer: "test-app", action: "brass.note", account: "default", manifestHash: HASH_B }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => optionActGrant(grants, { consumer: "test-app", action: "brass.note", account: "work", manifestHash: HASH_A }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => optionActGrant(grants, { consumer: "disabled-app", action: "brass.note", account: "default", manifestHash: HASH_A }, NOW)), "SOURCE_DISABLED")
  assert.equal(errorCode(() => optionActGrant(grants, { consumer: "expired-app", action: "brass.note", account: "default", manifestHash: HASH_A }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => precheckOptionActGrant(grants, { consumer: "other-app", action: "brass.note", manifestHash: HASH_A }, NOW)), "PERMISSION_DENIED")
  assert.equal(errorCode(() => precheckOptionActGrant(grants, { consumer: "disabled-app", action: "brass.note", manifestHash: HASH_A }, NOW)), "SOURCE_DISABLED")
  assert.equal(errorCode(() => precheckOptionActGrant(grants, { consumer: "expired-app", action: "brass.note", manifestHash: HASH_A }, NOW)), "PERMISSION_DENIED")
  assert.deepEqual(optionActGrant(grants, { consumer: "test-app", action: "brass.note", account: "default", manifestHash: HASH_A }, NOW), {
    consumer: "test-app",
    action: "brass.note",
    account: "default",
    manifestHash: HASH_A,
  })
})

test("a valid grant cannot enable an account's disabled source, even with an implicit alias", async () => {
  const grants = optionGrantsOf({ grants: [{ consumer: "decisions", source: "harbour.notes", account: "work", manifestHash: harbour.hash }] })
  for (const scenario of ["explicit", "implicit", "other", "malformed", "undeclared", "changed"]) {
    const { host, counts } = fakeHost(harbour)
    const alias = scenario === "other" ? "personal" : "work"
    const disabledSources = scenario === "malformed" ? "harbour.notes" : [scenario === "undeclared" ? "notes" : "harbour.notes"]
    const accounts = [{ alias, state: "ready", disabledSources }]
    let checks = 0
    const enabled = { alias: "work", state: "ready" }
    host.status = async () => {
      if (scenario === "changed" && ++checks === 1) return { accounts: [enabled] }
      return { accounts: scenario === "other" ? [...accounts, enabled] : accounts }
    }
    const request: Record<string, unknown> = harbourReadRequest()
    if (scenario === "implicit") delete request.account
    const answer = (await handlersFor(runtimeFor(host, grants)).broker_read?.run({ request }, makeCall())) as { ok: boolean; code?: string }
    assert.equal(answer.ok, scenario === "other", scenario)
    if (!answer.ok) assert.equal(answer.code, ["malformed", "undeclared"].includes(scenario) ? "SCHEMA_VIOLATION" : "SOURCE_DISABLED")
    assert.equal(counts.sessions, scenario === "other" ? 1 : 0)
    assert.equal(counts.calls.length, counts.sessions)
  }
})

test("broker_read serves base requests via options.grants and refuses every unauthorized case before touching the target", async () => {
  const grants = optionGrantsOf({
    grants: [
      { consumer: "decisions", source: "harbour.notes", account: "work", manifestHash: harbour.hash, scope: { spaces: ["s1", "s2"] }, expiresAt: FUTURE },
      { consumer: "expired", source: "harbour.notes", account: "work", manifestHash: harbour.hash, expiresAt: PAST },
      { consumer: "disabled", source: "harbour.notes", account: "work", manifestHash: harbour.hash, disabled: true },
    ],
  })

  // Bare keys require exact set membership and dispatch sorted unique values.
  const okHost = fakeHost(harbour)
  const okAnswer = (await handlersFor(runtimeFor(okHost.host, grants)).broker_read?.run(
    { request: harbourReadRequest({ scope: { spaces: ["s2", "s1", "s2"] }, cursor: "cur_1" }) },
    makeCall(),
  )) as { readonly offered: boolean; readonly ok: boolean; readonly value?: unknown }
  assert.equal(okAnswer.offered, true)
  assert.equal(okAnswer.ok, true, JSON.stringify(okAnswer))
  assert.equal(okHost.counts.calls.length, 1)
  assert.deepEqual(okHost.counts.calls[0]?.scope, { spaces: ["s1", "s2"] })
  assert.equal(okHost.counts.calls[0]?.cursor, "cur_1")
  assert.equal(okHost.counts.closed, okHost.counts.sessions)

  // Refusals before status/session.
  for (const [label, request, expected] of [
    ["other consumer", harbourReadRequest({ consumer: "stranger" }), "PERMISSION_DENIED"],
    ["undeclared source", harbourReadRequest({ source: "harbour.missing" }), "UNAVAILABLE"],
    ["expired grant", harbourReadRequest({ consumer: "expired" }), "PERMISSION_DENIED"],
    ["disabled grant", harbourReadRequest({ consumer: "disabled" }), "SOURCE_DISABLED"],
    ["v2 request without authority", harbourReadRequest({ grantId: "grn_1", selection: { kind: "whole" }, cacheKey: HASH_B }), "PERMISSION_DENIED"],
  ] as const) {
    const f = fakeHost(harbour)
    const answer = (await handlersFor(runtimeFor(f.host, grants)).broker_read?.run({ request }, makeCall())) as {
      readonly offered: boolean
      readonly ok: boolean
      readonly code?: string
    }
    assert.equal(answer.offered, true, label)
    assert.equal(answer.ok, false, label)
    assert.equal(answer.code, expected, label)
    assert.deepEqual(f.counts, { status: 0, sessions: 0, closed: 0, calls: [] }, label)
  }

  // Account and scope refusals stop before any session opens.
  for (const [label, request] of [
    ["other account", harbourReadRequest({ account: "personal" })],
    ["bare subset", harbourReadRequest({ scope: { spaces: ["s1"] } })],
    ["widened scope", harbourReadRequest({ scope: { spaces: ["s3"] } })],
  ] as const) {
    const f = fakeHost(harbour)
    const answer = (await handlersFor(runtimeFor(f.host, grants)).broker_read?.run({ request }, makeCall())) as {
      readonly offered: boolean
      readonly ok: boolean
      readonly code?: string
    }
    assert.equal(answer.offered, true, label)
    assert.equal(answer.ok, false, label)
    assert.equal(answer.code, "PERMISSION_DENIED", label)
    assert.equal(f.counts.sessions, 0, label)
    assert.equal(f.counts.calls.length, 0, label)
  }
})

test("broker_act and broker_act_commit refuse unauthorized options.grants calls before opening a session", async () => {
  const grants = optionGrantsOf({
    grants: [
      { consumer: "test-app", action: "brass.note", account: "default", manifestHash: brass.hash, expiresAt: FUTURE },
      { consumer: "expired", action: "brass.note", account: "default", manifestHash: brass.hash, expiresAt: PAST },
      { consumer: "disabled", action: "brass.note", account: "default", manifestHash: brass.hash, disabled: true },
    ],
  })

  for (const method of ["broker_act", "broker_act_commit"] as const) {
    for (const [label, request, expected] of [
      ["other consumer", brassActRequest({ consumer: "stranger", ...(method === "broker_act_commit" ? { planId: "plan_1", grant: "tok" } : {}) }), "PERMISSION_DENIED"],
      ["expired grant", brassActRequest({ consumer: "expired", ...(method === "broker_act_commit" ? { planId: "plan_1", grant: "tok" } : {}) }), "PERMISSION_DENIED"],
      ["disabled grant", brassActRequest({ consumer: "disabled", ...(method === "broker_act_commit" ? { planId: "plan_1", grant: "tok" } : {}) }), "SOURCE_DISABLED"],
    ] as const) {
      const f = fakeHost(brass, ["default"])
      const err = await handlersFor(runtimeFor(f.host, grants))
        [method]?.run({ request }, makeCall())
        .catch((error: unknown) => error)
      assert.ok(err instanceof Error, `${method} ${label}`)
      assert.match(err.message, new RegExp(`^${expected}:`), `${method} ${label}`)
      assert.deepEqual(f.counts, { status: 0, sessions: 0, closed: 0, calls: [] }, `${method} ${label}`)
    }
  }
})

test("manifest keeps options.grants and broker_act_commit is a write with no effect narrowing", () => {
  const properties = manifest.options.properties as Record<string, unknown> | undefined
  assert.ok(properties !== undefined && "grants" in properties)
  assert.equal(manifest.methods.broker_act_commit?.class, "write")
  assert.equal(manifest.methods.broker_act_commit?.effect, undefined)
})
