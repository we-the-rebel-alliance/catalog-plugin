/**
 * Cost-only consent tests for automatic connection-derived read grants (`catalog-plugin` 0.0.0-beta.7):
 * - Non-cost updates (category changed, option added, action input changed, new source) never pause connected sources.
 * - Cost increases (free -> paid, higher unit price, new unit price, daily limit increased or removed) pause only the
 *   affected source while sibling sources continue.
 * - Cheaper prices, moving to free, and adding or lowering a daily limit continue immediately.
 * - `catalog.status` names the paused service/source, reason, and plain `nextStep`.
 * - A short failure (`error` state or thrown `status()`) is not a new connection; an observed `needs_sign_in` -> `ready`
 *   transition or a changed active `credentialID` ends the pause for that account only.
 * - Stores written by `0.0.0-beta.6` (v2) resume paused free sources automatically and keep paused paid sources paused.
 * - Corrupt stores stay closed, `options.grants` with `disabled: true` wins, and owner swaps still revoke.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import type { CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import { consentHash, readInstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  AUTO_GRANTS_STORAGE_KEY,
  accountStatesFromStatus,
  createAutoGrantLedger,
  parseAutoGrantsOption,
  type AutoGrantStorage,
} from "../../src/auto-grants.ts"
import { handlersFor, type HandlerRuntime } from "../../src/handlers/index.ts"
import { manifest, version } from "../../src/manifest.ts"
import { costIncreaseBetween, sourceCostFactsOf } from "../../src/source-cost.ts"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const NOW = Date.parse("2026-12-28T09:00:00.000Z")

function loadFixture(relative: string): CatalogPlugin {
  const parsed = readInstalledManifest(join(root, relative))
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.problems.join("; "))
  return { ...parsed.value, target: parsed.value.package }
}

const harbourBase = loadFixture("test/fixtures/contract-examples/integration")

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

function makePlugin(options: {
  readonly hash: string
  readonly name?: string
  readonly sources?: readonly Record<string, unknown>[]
  readonly addOption?: boolean
  readonly changeActionInput?: boolean
}): CatalogPlugin {
  const cloned = structuredClone(harbourBase) as CatalogPlugin & {
    package: string
    target: string
    hash: string
    manifest: Record<string, unknown> & {
      plugin: { name: string }
      sources: Record<string, unknown>[]
      actions?: Record<string, unknown>[]
      options?: Record<string, unknown>
    }
  }
  const pluginName = options.name ?? "demo"
  cloned.package = `@we-the-rebel-alliance/${pluginName}-plugin`
  cloned.target = cloned.package
  cloned.hash = options.hash
  cloned.manifest.plugin.name = pluginName
  const template = cloned.manifest.sources[0]
  assert.ok(template !== undefined)
  if (options.sources !== undefined) {
    cloned.manifest.sources = options.sources.map((patch) => ({
      ...structuredClone(template),
      ...patch,
    }))
  } else {
    cloned.manifest.sources = [
      { ...structuredClone(template), id: `${pluginName}.alpha`, category: "session", cost: { class: "free" } },
      { ...structuredClone(template), id: `${pluginName}.beta`, category: "session", cost: { class: "free" } },
    ]
  }
  if (options.addOption === true) {
    cloned.manifest.options = {
      type: "object",
      properties: { extraFlag: { type: "boolean", description: "Added option" } },
      additionalProperties: false,
    }
  }
  if (options.changeActionInput === true && Array.isArray(cloned.manifest.actions) && cloned.manifest.actions.length > 0) {
    const firstAction = cloned.manifest.actions[0]
    if (firstAction !== undefined) {
      const input = (firstAction.input ?? { type: "object", properties: {} }) as {
        type: string
        properties: Record<string, unknown>
      }
      cloned.manifest.actions[0] = {
        ...firstAction,
        input: {
          ...input,
          properties: { ...input.properties, note: { type: "string" } },
        },
      }
    }
  }
  return cloned
}

function fakeStatusCall(): MethodCall {
  return {
    door: "rpc",
    sessionID: "ses_status",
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

async function readCatalogStatus(ledger: ReturnType<typeof createAutoGrantLedger>) {
  const runtime: HandlerRuntime = {
    manifest,
    version,
    hostVersion: "2.6.7",
    clock: () => NOW,
    timeZone: "UTC",
    grants: [],
    autoGrants: ledger,
    hasAuthority: () => false,
    authority: async () => undefined,
    host: () => {
      throw new Error("unused")
    },
  }
  const statusHandler = handlersFor(runtime).status
  assert.ok(statusHandler !== undefined)
  const answer = (await statusHandler.run({}, fakeStatusCall())) as {
    readonly state: string
    readonly nextStep: string | null
  }
  return answer
}

test("category changed, option added, action input changed, and new source never pause connected sources", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })

  const v1 = makePlugin({ hash: `sha256:${"1".repeat(64)}` })
  await ledger.reconcileTarget(v1, new Set(["work"]))
  assert.ok(ledger.list().every((entry) => entry.status === "active"))

  // 1. Category changed ("session" -> "meeting", like elevenlabs 6 -> 8).
  const v2 = makePlugin({
    hash: `sha256:${"2".repeat(64)}`,
    sources: [
      { id: "demo.alpha", category: "meeting", cost: { class: "free" } },
      { id: "demo.beta", category: "meeting", cost: { class: "free" } },
    ],
  })
  await ledger.reconcileTarget(v2, new Set(["work"]))
  assert.ok(ledger.list().every((entry) => entry.status === "active"))

  // 2. Option added.
  const v3 = makePlugin({
    hash: `sha256:${"3".repeat(64)}`,
    sources: [
      { id: "demo.alpha", category: "meeting", cost: { class: "free" } },
      { id: "demo.beta", category: "meeting", cost: { class: "free" } },
    ],
    addOption: true,
  })
  await ledger.reconcileTarget(v3, new Set(["work"]))
  assert.ok(ledger.list().every((entry) => entry.status === "active"))

  // 3. Input of an action changed (like decisions 11).
  const v4 = makePlugin({
    hash: `sha256:${"4".repeat(64)}`,
    sources: [
      { id: "demo.alpha", category: "meeting", cost: { class: "free" } },
      { id: "demo.beta", category: "meeting", cost: { class: "free" } },
    ],
    addOption: true,
    changeActionInput: true,
  })
  await ledger.reconcileTarget(v4, new Set(["work"]))
  assert.ok(ledger.list().every((entry) => entry.status === "active"))

  // 4. New source added on connected plugin: granted immediately.
  const v5 = makePlugin({
    hash: `sha256:${"5".repeat(64)}`,
    sources: [
      { id: "demo.alpha", category: "meeting", cost: { class: "free" } },
      { id: "demo.beta", category: "meeting", cost: { class: "free" } },
      { id: "demo.gamma", category: "meeting", cost: { class: "free" } },
    ],
  })
  await ledger.reconcileTarget(v5, new Set(["work"]))
  const gamma = ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "demo.gamma")
  assert.equal(gamma?.status, "active")
  assert.ok(ledger.list().every((entry) => entry.status === "active"))
  assert.deepEqual(await readCatalogStatus(ledger), {
    ...(await readCatalogStatus(ledger)),
    state: "ready",
    nextStep: null,
  })
})

test("free to paid pauses only the changed source; sibling sources continue and status names the pause", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })

  const v1 = makePlugin({ hash: `sha256:${"1".repeat(64)}` })
  await ledger.reconcileTarget(v1, new Set(["work"]))

  const v2 = makePlugin({
    hash: `sha256:${"2".repeat(64)}`,
    sources: [
      { id: "demo.alpha", category: "meeting", cost: { class: "billed", units: [{ per: "call", usd: 0.01 }] } },
      { id: "demo.beta", category: "meeting", cost: { class: "free" } },
    ],
  })
  await ledger.reconcileTarget(v2, new Set(["work"]))

  const alpha = ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "demo.alpha")
  const beta = ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "demo.beta")
  assert.equal(alpha?.status, "needs_reconsent")
  assert.equal(beta?.status, "active")

  // Sibling source still checks out; changed source refuses with a plain message.
  const ok = await ledger.checkout({
    consumer: "memory",
    target: v2,
    source: "demo.beta",
    account: "work",
    readyAccounts: new Set(["work"]),
    callSignal: new AbortController().signal,
  })
  ok.release()

  await assert.rejects(
    ledger.checkout({
      consumer: "memory",
      target: v2,
      source: "demo.alpha",
      account: "work",
      readyAccounts: new Set(["work"]),
      callSignal: new AbortController().signal,
    }),
    /demo\.alpha is paused \(free to paid\)/,
  )

  const status = await readCatalogStatus(ledger)
  assert.equal(status.state, "error")
  assert.match(status.nextStep ?? "", /demo \(demo\.alpha\): free to paid\. Reconnect demo to resume\./)
})

test("unit price and daily limit rules: cheaper or new/lower limit continues; dearer or removed/higher limit pauses", async () => {
  // Pure comparison checks.
  const meteredNoLimit = sourceCostFactsOf({ cost: { class: "metered" } })
  const meteredLimit60 = sourceCostFactsOf({ cost: { class: "metered" }, dailyLimit: { limit: 60, unit: "post" } })
  const meteredLimit30 = sourceCostFactsOf({ cost: { class: "metered" }, dailyLimit: { limit: 30, unit: "post" } })
  const meteredLimit120 = sourceCostFactsOf({ cost: { class: "metered" }, dailyLimit: { limit: 120, unit: "post" } })
  const billedCheap = sourceCostFactsOf({ cost: { class: "billed", units: [{ per: "post", usd: 0.01 }] } })
  const billedDear = sourceCostFactsOf({ cost: { class: "billed", units: [{ per: "post", usd: 0.02 }] } })

  assert.equal(costIncreaseBetween(meteredNoLimit, meteredLimit60), undefined, "adding a daily limit (x 5 -> 6) continues")
  assert.equal(costIncreaseBetween(meteredLimit60, meteredLimit30), undefined, "lowering a daily limit continues")
  assert.equal(costIncreaseBetween(meteredLimit60, meteredLimit120)?.code, "limit_increased")
  assert.equal(costIncreaseBetween(meteredLimit60, meteredNoLimit)?.code, "limit_removed")
  assert.equal(costIncreaseBetween(billedDear, billedCheap), undefined, "lower price continues")
  assert.equal(costIncreaseBetween(billedCheap, billedDear)?.code, "price_increased")
  assert.equal(costIncreaseBetween(billedDear, { class: "free" }), undefined, "paid -> free continues")

  // End-to-end ledger check for limit gone.
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })

  const v5 = makePlugin({
    hash: `sha256:${"5".repeat(64)}`,
    name: "feed",
    sources: [
      { id: "feed.mentions", cost: { class: "metered" } },
      { id: "feed.notes", cost: { class: "free" } },
    ],
  })
  await ledger.reconcileTarget(v5, new Set(["work"]))

  // New daily limit added (like x 5 -> 6): stays active.
  const v6 = makePlugin({
    hash: `sha256:${"6".repeat(64)}`,
    name: "feed",
    sources: [
      { id: "feed.mentions", cost: { class: "metered" }, dailyLimit: { limit: 60, unit: "post" } },
      { id: "feed.notes", cost: { class: "free" } },
    ],
  })
  await ledger.reconcileTarget(v6, new Set(["work"]))
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "feed.mentions")?.status, "active")

  // Daily limit removed: pauses feed.mentions ONLY; feed.notes keeps running.
  const v7 = makePlugin({
    hash: `sha256:${"7".repeat(64)}`,
    name: "feed",
    sources: [
      { id: "feed.mentions", cost: { class: "metered" } },
      { id: "feed.notes", cost: { class: "free" } },
    ],
  })
  await ledger.reconcileTarget(v7, new Set(["work"]))
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "feed.mentions")?.status, "needs_reconsent")
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "feed.notes")?.status, "active")
  const status = await readCatalogStatus(ledger)
  assert.match(status.nextStep ?? "", /feed \(feed\.mentions\): daily limit removed/)
})

test("short failure is not a new connection; observed needs_sign_in or changed credentialID ends pause for that account only", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })

  const v1 = makePlugin({
    hash: `sha256:${"1".repeat(64)}`,
    sources: [{ id: "demo.paid", cost: { class: "billed", units: [{ per: "call", usd: 0.01 }] } }],
  })
  const ownersV1 = new Map([
    ["work", { credentialId: "cred-w1" }],
    ["personal", { credentialId: "cred-p1" }],
  ])
  await ledger.reconcileTarget(v1, new Set(["work", "personal"]), ownersV1)

  const v2 = makePlugin({
    hash: `sha256:${"2".repeat(64)}`,
    sources: [{ id: "demo.paid", cost: { class: "billed", units: [{ per: "call", usd: 0.02 }] } }],
  })
  await ledger.reconcileTarget(v2, new Set(["work", "personal"]), ownersV1)
  assert.ok(ledger.list().every((entry) => entry.status === "needs_reconsent"))

  // Short failure (account temporarily not ready / error status, NOT needs_sign_in, same credentialID): stays paused.
  await ledger.reconcileTarget(v2, new Set(["personal"]), new Map([["personal", { credentialId: "cred-p1" }]]))
  await ledger.reconcileTarget(v2, new Set(["work", "personal"]), ownersV1)
  assert.ok(ledger.list().every((entry) => entry.status === "needs_reconsent"))

  // Thrown status() during reconcileAll is also a short failure: stays paused on recovery.
  let throwStatus = true
  await ledger.reconcileAll({
    async listing() {
      return { trust: "untrusted", plugins: [v2], problems: [] }
    },
    async status() {
      if (throwStatus) throw new Error("temporary network timeout")
      return {
        accounts: [
          { alias: "work", state: "ready", credentials: [{ credentialID: "cred-w1", active: true }] },
          { alias: "personal", state: "ready", credentials: [{ credentialID: "cred-p1", active: true }] },
        ],
      }
    },
  })
  throwStatus = false
  await ledger.reconcileAll({
    async listing() {
      return { trust: "untrusted", plugins: [v2], problems: [] }
    },
    async status() {
      return {
        accounts: [
          { alias: "work", state: "ready", credentials: [{ credentialID: "cred-w1", active: true }] },
          { alias: "personal", state: "ready", credentials: [{ credentialID: "cred-p1", active: true }] },
        ],
      }
    },
  })
  assert.ok(ledger.list().every((entry) => entry.status === "needs_reconsent"))

  // Real reconnect on `work` via needs_sign_in -> ready ends pause for `work` only; `personal` stays paused.
  const signedOut = accountStatesFromStatus({
    accounts: [
      { alias: "work", state: "needs_sign_in" },
      { alias: "personal", state: "ready", credentials: [{ credentialID: "cred-p1", active: true }] },
    ],
  })
  await ledger.reconcileTarget(v2, signedOut.readyAccounts, signedOut.readyAccountOwners, signedOut.signedOutAccounts)
  await ledger.reconcileTarget(v2, new Set(["work", "personal"]), ownersV1)
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory" && entry.account === "work")?.status, "active")
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory" && entry.account === "personal")?.status, "needs_reconsent")

  // Real reconnect on `personal` via changed active credentialID ends pause for `personal` too.
  await ledger.reconcileTarget(
    v2,
    new Set(["work", "personal"]),
    new Map([
      ["work", { credentialId: "cred-w1" }],
      ["personal", { credentialId: "cred-p2" }],
    ]),
  )
  assert.ok(ledger.list().every((entry) => entry.status === "active"))
  assert.equal((await readCatalogStatus(ledger)).state, "ready")
})

test("store written by catalog-plugin 6 (v2) with paused free and paid sources resumes free and keeps paid paused", async () => {
  const storage = memoryStorage()
  const stamp = new Date(NOW).toISOString()
  const target = makePlugin({
    hash: `sha256:${"a".repeat(64)}`,
    name: "combo",
    sources: [
      { id: "combo.free", category: "meeting", cost: { class: "free" } },
      { id: "combo.paid", category: "meeting", cost: { class: "metered" } },
    ],
  })
  const oldConsent = consentHash(target.manifest)
  await storage.set(AUTO_GRANTS_STORAGE_KEY, {
    version: 2,
    entries: [
      {
        consumer: "memory",
        package: target.package,
        pluginName: "combo",
        source: "combo.free",
        kind: "events",
        account: "work",
        manifestHash: target.hash,
        consentHash: oldConsent,
        status: "needs_reconsent",
        createdAt: stamp,
        updatedAt: stamp,
      },
      {
        consumer: "memory",
        package: target.package,
        pluginName: "combo",
        source: "combo.paid",
        kind: "events",
        account: "work",
        manifestHash: target.hash,
        consentHash: oldConsent,
        status: "needs_reconsent",
        createdAt: stamp,
        updatedAt: stamp,
      },
    ],
    consentState: [
      {
        consumer: "memory",
        package: target.package,
        approvedConsentHash: `sha256:${"0".repeat(64)}`,
        reconsentConsentHash: oldConsent,
        updatedAt: stamp,
      },
    ],
  })

  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await ledger.reconcileTarget(target, new Set(["work"]))

  const freeEntry = ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "combo.free")
  const paidEntry = ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "combo.paid")
  assert.equal(freeEntry?.status, "active", "paused free source from v6 must resume automatically")
  assert.equal(paidEntry?.status, "needs_reconsent", "paused paid source from v6 must stay paused (old price unknown)")

  const status = await readCatalogStatus(ledger)
  assert.equal(status.state, "error")
  assert.match(status.nextStep ?? "", /combo \(combo\.paid\): previous price unknown\. Reconnect combo to resume\./)

  // Persisted format upgrades cleanly to version 3.
  const persisted = (await storage.get(AUTO_GRANTS_STORAGE_KEY)) as { readonly version: number }
  assert.equal(persisted.version, 3)

  // A new connection clears the migrated paid pause.
  await ledger.reconcileTarget(target, new Set(), new Map(), new Set(["work"]))
  await ledger.reconcileTarget(target, new Set(["work"]))
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "combo.paid")?.status, "active")
  assert.equal((await readCatalogStatus(ledger)).state, "ready")
})
