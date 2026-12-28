/**
 * `plugin-contract` v0.0.0-beta.8 compatibility and ephemeral `broker_read` session marker tests:
 * - `failed[].kept: true` and `refused[].reason: "unreadable"` pass through `acceptAnswer` and `broker_read`;
 * - source manifests declaring `dailyLimit` (`{ limit, unit }` and `{ required: true, unit, fields }`) pass
 *   through `catalog.list` and `catalog.broker_read`;
 * - `broker_read` marks fenced sessions with `metadata: { ephemeral: true }` on both option-grant and v2
 *   authority paths, while `broker_act` and `broker_act_commit` do not force `metadata`.
 */
import assert from "node:assert/strict"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { BrokerRequest, CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import type { HostPrincipal } from "@we-the-rebel-alliance/plugin-contract/credentials"
import {
  checkManifest,
  manifestHash,
  readInstalledManifest,
  type SourceDailyLimit,
} from "@we-the-rebel-alliance/plugin-contract/manifest"
import { acceptAnswer } from "@we-the-rebel-alliance/plugin-contract/read"
import { optionGrantsOf, parseGrants } from "../../src/grants.ts"
import { handlersFor, type HandlerRuntime } from "../../src/handlers/index.ts"
import type { HostAuthorityGrant } from "../../src/host/authority.ts"
import type { CallHost } from "../../src/host/broker.ts"
import { manifest, version } from "../../src/manifest.ts"
import { cacheKeyFor } from "../support/cache-key.ts"
import { memoryCursorStore } from "../support/cursors.ts"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const NOW = Date.parse("2026-12-28T05:00:00.000Z")
const FUTURE = "2027-01-01T00:00:00.000Z"
const PRINCIPAL_ID = "prn_beta8_caller"
const TENANT_ID = "tenant-beta8"
const PRINCIPAL: HostPrincipal = {
  actor: { kind: "person", id: PRINCIPAL_ID },
  owner: { kind: "account", id: TENANT_ID },
}

function loadFixture(relative: string): CatalogPlugin {
  const parsed = readInstalledManifest(join(root, relative))
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.problems.join("; "))
  return { ...parsed.value, target: parsed.value.package }
}

const harbour = loadFixture("test/fixtures/contract-examples/integration")
const brass = loadFixture("test/fixtures/brass-plugin")

/** Clone the Harbour fixture manifest with a metered source declaring `dailyLimit`. */
function harbourWithDailyLimit(dailyLimit: SourceDailyLimit): CatalogPlugin {
  const raw = structuredClone(harbour.manifest) as unknown as Record<string, unknown>
  const options = raw.options as { properties: Record<string, unknown> }
  if ("required" in dailyLimit && dailyLimit.fields !== undefined) {
    for (const field of dailyLimit.fields) {
      options.properties[field] = { type: "number", description: "Configured daily limit." }
    }
  }
  const sources = raw.sources as Array<Record<string, unknown>>
  sources[0] = {
    ...sources[0],
    cost: { class: "metered" },
    dailyLimit,
  }
  const checked = checkManifest(raw)
  assert.equal(checked.ok, true, checked.ok ? "" : checked.problems.join("; "))
  if (!checked.ok) throw new Error("harbour fixture with dailyLimit failed validation")
  return {
    ...harbour,
    manifest: checked.value,
    hash: manifestHash(checked.value),
  }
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

function makeFakeHost(
  target: CatalogPlugin,
  accounts: readonly string[] = ["work"],
  onCall?: (request: { readonly method: string; readonly input: Record<string, unknown> }) => unknown,
) {
  const sessionRequests: Array<Record<string, unknown>> = []
  let closed = 0
  const host: CallHost = {
    async listing() {
      return { trust: "untrusted", plugins: [target], problems: [] }
    },
    async installed(name) {
      return name === target.package ? target : undefined
    },
    async status() {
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
    async openSession(request) {
      sessionRequests.push({ ...request })
      return {
        sessionID: `ses_${sessionRequests.length}`,
        async close() {
          closed += 1
        },
      }
    },
    async call(request) {
      if (onCall !== undefined) return onCall({ method: request.method, input: request.input as Record<string, unknown> })
      return {
        source: target.manifest.sources[0]?.id,
        account: accounts[0] ?? "default",
        owner: { id: "mailto:owner@example.test", label: "Owner" },
        events: [],
        cursor: "cur_next",
        more: false,
        trust: "untrusted",
      }
    },
  }
  return { host, sessionRequests, closed: () => closed }
}

const KEPT_AND_UNREADABLE_PAGE = () => ({
  source: "harbour",
  account: "work",
  owner: { id: "mailto:owner@example.test", label: "Owner" },
  events: [],
  refused: [{ external_id: "item-unreadable", reason: "unreadable", detail: "corrupted payload" }],
  failed: [{ external_id: "item-kept", code: "UNAVAILABLE", retryAfterSec: 30, kept: true }],
  cursor: "cur_next",
  more: false,
  trust: "untrusted",
})

test("acceptAnswer accepts failed[].kept === true and refused[].reason === unreadable, and rejects kept !== true", () => {
  const source = harbour.manifest.sources[0]
  assert.ok(source !== undefined)

  const ok = acceptAnswer(source, "work", KEPT_AND_UNREADABLE_PAGE())
  assert.equal(ok.ok, true, ok.ok ? "" : ok.failure.message)
  if (!ok.ok || ok.kind !== "events") return
  assert.deepEqual(ok.page.refused, [{ external_id: "item-unreadable", reason: "unreadable", detail: "corrupted payload" }])
  assert.deepEqual(ok.page.failed, [{ external_id: "item-kept", code: "UNAVAILABLE", retryAfterSec: 30, kept: true }])

  const badKept = acceptAnswer(source, "work", {
    ...KEPT_AND_UNREADABLE_PAGE(),
    failed: [{ external_id: "item-bad", code: "UNAVAILABLE", kept: false }],
  })
  assert.equal(badKept.ok, false)
})

test("broker_read (options.grants) passes through kept: true and unreadable, accepts dailyLimit, and marks session ephemeral", async () => {
  for (const dailyLimit of [
    { limit: 100, unit: "call" },
    { required: true as const, unit: "read", fields: ["dailyLimit"] },
  ] satisfies readonly SourceDailyLimit[]) {
    const plugin = harbourWithDailyLimit(dailyLimit)
    const f = makeFakeHost(plugin, ["work"], () => KEPT_AND_UNREADABLE_PAGE())
    const grants = optionGrantsOf({
      grants: [{ consumer: "memory", source: "harbour.notes", account: "work", manifestHash: plugin.hash, expiresAt: FUTURE }],
    })
    const runtime: HandlerRuntime = {
      manifest,
      version,
      hostVersion: "2.6.7",
      clock: () => NOW,
      timeZone: "UTC",
      grants,
      hasAuthority: () => false,
      authority: () => undefined,
      host: () => f.host,
    }
    const handlers = handlersFor(runtime)

    const listed = (await handlers.list?.run({}, makeCall())) as {
      readonly plugins: readonly { readonly manifest: { readonly sources: readonly { readonly dailyLimit?: SourceDailyLimit }[] } }[]
      readonly problems: readonly unknown[]
    }
    assert.deepEqual(listed.problems, [])
    assert.deepEqual(listed.plugins[0]?.manifest.sources[0]?.dailyLimit, dailyLimit)

    const answer = (await handlers.broker_read?.run(
      {
        request: {
          consumer: "memory",
          package: plugin.package,
          version: plugin.version,
          manifestHash: plugin.hash,
          source: "harbour.notes",
          account: "work",
        },
      },
      makeCall(),
    )) as {
      readonly offered: boolean
      readonly ok: boolean
      readonly value?: {
        readonly refused?: readonly unknown[]
        readonly failed?: readonly unknown[]
      }
    }
    assert.equal(answer.offered, true)
    assert.equal(answer.ok, true, JSON.stringify(answer))
    assert.deepEqual(answer.value?.refused, [{ external_id: "item-unreadable", reason: "unreadable", detail: "corrupted payload" }])
    assert.deepEqual(answer.value?.failed, [{ external_id: "item-kept", code: "UNAVAILABLE", retryAfterSec: 30, kept: true }])
    assert.equal(f.sessionRequests.length, 1)
    assert.deepEqual(f.sessionRequests[0]?.metadata, { ephemeral: true })
    assert.equal(f.closed(), 1)
  }
})

test("broker_read (v2 authority) passes through kept: true and unreadable and marks session ephemeral", async () => {
  const plugin = harbour
  const f = makeFakeHost(plugin, ["work"], () => KEPT_AND_UNREADABLE_PAGE())
  const cursors = memoryCursorStore()
  const rawGrants = [
    {
      consumer: "memory",
      principal: PRINCIPAL_ID,
      tenant: TENANT_ID,
      source: "harbour.notes",
      account: "work",
      manifestHash: plugin.hash,
      grantId: "grn_beta8_1",
      revision: 1,
      selection: { kind: "whole" as const },
      expiresAt: FUTURE,
    },
  ]
  const grants = parseGrants(rawGrants)
  const baseRequest: BrokerRequest = {
    consumer: "memory",
    package: plugin.package,
    version: plugin.version,
    manifestHash: plugin.hash,
    source: "harbour.notes",
    account: "work",
    grantId: "grn_beta8_1",
    selection: { kind: "whole" },
    cacheKey: "",
  }
  const cacheKey = await cacheKeyFor({
    target: plugin,
    grants,
    request: baseRequest,
    principal: PRINCIPAL,
    now: NOW,
    cursors,
  })
  const authority: HostAuthorityGrant = {
    principal: PRINCIPAL,
    grants: rawGrants,
    destination: { id: "personal", kind: "personal", authorized: true },
    cursors,
  }
  const runtime: HandlerRuntime = {
    manifest,
    version,
    hostVersion: "2.6.7",
    clock: () => NOW,
    timeZone: "UTC",
    hasAuthority: () => true,
    authority: () => authority,
    host: () => f.host,
  }
  const answer = (await handlersFor(runtime).broker_read?.run(
    { request: { ...baseRequest, cacheKey } },
    makeCall(),
  )) as {
    readonly offered: boolean
    readonly ok: boolean
    readonly value?: {
      readonly refused?: readonly unknown[]
      readonly failed?: readonly unknown[]
    }
  }
  assert.equal(answer.offered, true)
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.deepEqual(answer.value?.refused, [{ external_id: "item-unreadable", reason: "unreadable", detail: "corrupted payload" }])
  assert.deepEqual(answer.value?.failed, [{ external_id: "item-kept", code: "UNAVAILABLE", retryAfterSec: 30, kept: true }])
  assert.equal(f.sessionRequests.length, 1)
  assert.deepEqual(f.sessionRequests[0]?.metadata, { ephemeral: true })
  assert.equal(f.closed(), 1)
})

test("broker_act and broker_act_commit do not force metadata on their fenced sessions", async () => {
  const f = makeFakeHost(brass, ["default"], ({ method }) => {
    if (method.includes("preview") || method.includes("plan")) {
      return { planId: "plan_1", method: "save_note", output: { text: "ok" }, account: "default", trust: "untrusted" }
    }
    return { output: { text: "saved" }, account: "default", trust: "untrusted" }
  })
  const grants = optionGrantsOf({
    grants: [{ consumer: "test-app", action: "brass.note", account: "default", manifestHash: brass.hash, expiresAt: FUTURE }],
  })
  const runtime: HandlerRuntime = {
    manifest,
    version,
    hostVersion: "2.6.7",
    clock: () => NOW,
    timeZone: "UTC",
    grants,
    hasAuthority: () => false,
    authority: () => undefined,
    host: () => f.host,
  }
  const handlers = handlersFor(runtime)

  await handlers.broker_act?.run(
    {
      request: {
        consumer: "test-app",
        package: brass.package,
        version: brass.version,
        manifestHash: brass.hash,
        action: "brass.note",
        account: "default",
        input: { text: "hello" },
      },
    },
    makeCall(),
  )
  await handlers.broker_act_commit?.run(
    {
      request: {
        consumer: "test-app",
        package: brass.package,
        version: brass.version,
        manifestHash: brass.hash,
        action: "brass.note",
        account: "default",
        planId: "plan_1",
        grant: "tok_synthetic",
      },
    },
    makeCall(),
  )

  assert.equal(f.sessionRequests.length, 2)
  assert.equal(Object.hasOwn(f.sessionRequests[0] ?? {}, "metadata"), false)
  assert.equal(Object.hasOwn(f.sessionRequests[1] ?? {}, "metadata"), false)
  assert.equal(f.closed(), 2)
})
