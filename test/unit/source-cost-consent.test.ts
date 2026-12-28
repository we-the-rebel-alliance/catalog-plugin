/**
 * Cost-only consent tests for automatic connection-derived read grants (`catalog-plugin` 0.0.0-beta.7):
 * - Non-cost updates (category changed, option added, action input changed, new source) never pause connected sources.
 * - Cost increases (free -> paid, higher unit price, new unit price, daily limit increased or removed) pause only the
 *   affected source while sibling sources continue, with zero writes to the agreed record.
 * - Cheaper prices, moving to free, and adding or lowering a daily limit continue without changing the agreed record.
 * - Rollback (Case A): new store lives under `catalog.autoGrants.v2`; `catalog.autoGrants.v1` is read once and never modified.
 * - Case B: `needs_sign_in` flicker then ready with the same host `connectionId` stays paused.
 * - Case C: disconnected, updated to a dearer version, then reconnected with a new `connectionId` continues at the new price.
 * - Case D: dearer version then back to the agreed price continues automatically.
 * - When the host gives no `connectionId`, a pause stays and `catalog.status` says so plainly.
 * - Single unreadable agreed record closes only its own source, never the whole store.
 * - Malformed/duplicate `billed` units normalize to `metered` and round-trip through `parseStoredCostFacts`.
 * - `catalog.status` stays within 160 characters with the account name and reconnect step intact.
 * - Agreed records are never deleted by missing plugins, missing sources, `options.grants`, or disabled readers (Cases E1/E2).
 * - Unreadable or duplicate rows in `entries` are dropped instead of closing the whole store (Case F).
 * - Migrated v6 paused free sources run `active` and report no problem in `catalog.status`.
 * - Conflicting duplicate or malformed `agreedSources` rows become records without `agreedCost` or `connectionId`
 *   (so paid sources pause until a real reconnect, free sources go on, and nothing is trusted from the broken row).
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import type { CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import { consentHash, readInstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  AUTO_GRANTS_LEGACY_STORAGE_KEY,
  AUTO_GRANTS_STORAGE_KEY,
  accountStatesFromStatus,
  createAutoGrantLedger,
  parseAutoGrantsOption,
  type AutoGrantStorage,
  type ReadyAccountState,
} from "../../src/auto-grants.ts"
import { handlersFor, type HandlerRuntime } from "../../src/handlers/index.ts"
import type { CallHost } from "../../src/host/broker.ts"
import { manifest, version } from "../../src/manifest.ts"
import { costIncreaseBetween, parseStoredCostFacts, sourceCostFactsOf } from "../../src/source-cost.ts"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const NOW = Date.parse("2026-12-28T09:00:00.000Z")

function loadFixture(relative: string): CatalogPlugin {
  const parsed = readInstalledManifest(join(root, relative))
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.problems.join("; "))
  return { ...parsed.value, target: parsed.value.package }
}

const harbourBase = loadFixture("test/fixtures/contract-examples/integration")

function memoryStorage(): AutoGrantStorage & {
  readonly map: Map<string, unknown>
  writes: number
  readonly writesByKey: Map<string, number>
} {
  const map = new Map<string, unknown>()
  const writesByKey = new Map<string, number>()
  const store = {
    map,
    writes: 0,
    writesByKey,
    async get(key: string) {
      const value = map.get(key)
      return value === undefined ? undefined : structuredClone(value)
    },
    async set(key: string, value: unknown) {
      store.writes += 1
      writesByKey.set(key, (writesByKey.get(key) ?? 0) + 1)
      map.set(key, structuredClone(value))
    },
  }
  return store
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
  return (await statusHandler.run({}, fakeStatusCall())) as {
    readonly state: string
    readonly nextStep: string | null
  }
}

function readyMap(entries: readonly [string, ReadyAccountState][]): ReadonlyMap<string, ReadyAccountState> {
  return new Map(entries)
}

test("category changed, option added, action input changed, and new source never pause connected sources", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })

  const v1 = makePlugin({ hash: `sha256:${"1".repeat(64)}` })
  await ledger.reconcileTarget(v1, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
  assert.ok(ledger.list().every((entry) => entry.status === "active"))

  // 1. Category changed.
  const v2 = makePlugin({
    hash: `sha256:${"2".repeat(64)}`,
    sources: [
      { id: "demo.alpha", category: "meeting", cost: { class: "free" } },
      { id: "demo.beta", category: "meeting", cost: { class: "free" } },
    ],
  })
  await ledger.reconcileTarget(v2, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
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
  await ledger.reconcileTarget(v3, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
  assert.ok(ledger.list().every((entry) => entry.status === "active"))

  // 3. Input of an action changed.
  const v4 = makePlugin({
    hash: `sha256:${"4".repeat(64)}`,
    sources: [
      { id: "demo.alpha", category: "meeting", cost: { class: "free" } },
      { id: "demo.beta", category: "meeting", cost: { class: "free" } },
    ],
    addOption: true,
    changeActionInput: true,
  })
  await ledger.reconcileTarget(v4, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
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
  await ledger.reconcileTarget(v5, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
  const gamma = ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "demo.gamma")
  assert.equal(gamma?.status, "active")
  assert.ok(ledger.list().every((entry) => entry.status === "active"))

  const status = await readCatalogStatus(ledger)
  assert.equal(status.state, "ready")
  assert.equal(status.nextStep, null)
})

test("free to paid pauses only the changed source with zero storage writes; sibling continues and status names the account", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })

  const v1 = makePlugin({ hash: `sha256:${"1".repeat(64)}` })
  await ledger.reconcileTarget(v1, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
  const before = (await storage.get(AUTO_GRANTS_STORAGE_KEY)) as {
    readonly agreedSources: ReadonlyArray<{ readonly consumer: string; readonly source: string; readonly connectionId?: string; readonly agreedCost?: unknown }>
  }
  const alphaBefore = before.agreedSources.find((r) => r.consumer === "memory" && r.source === "demo.alpha")

  const v2 = makePlugin({
    hash: `sha256:${"2".repeat(64)}`,
    sources: [
      { id: "demo.alpha", category: "meeting", cost: { class: "billed", units: [{ per: "call", usd: 0.01 }] } },
      { id: "demo.beta", category: "meeting", cost: { class: "free" } },
    ],
  })
  await ledger.reconcileTarget(v2, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
  const after = (await storage.get(AUTO_GRANTS_STORAGE_KEY)) as {
    readonly agreedSources: ReadonlyArray<{ readonly consumer: string; readonly source: string; readonly connectionId?: string; readonly agreedCost?: unknown }>
  }
  const alphaAfter = after.agreedSources.find((r) => r.consumer === "memory" && r.source === "demo.alpha")
  assert.deepEqual(alphaAfter, alphaBefore, "pausing demo.alpha must not modify its agreedSources record")

  const alpha = ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "demo.alpha")
  const beta = ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "demo.beta")
  assert.equal(alpha?.status, "needs_reconsent")
  assert.equal(beta?.status, "active")

  // Sibling source still checks out; changed source refuses with a plain message naming the account.
  const ok = await ledger.checkout({
    consumer: "memory",
    target: v2,
    source: "demo.beta",
    account: "work",
    readyAccounts: new Set(["work"]),
    readyAccountOwners: readyMap([["work", { connectionId: "conn-1" }]]),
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
      readyAccountOwners: readyMap([["work", { connectionId: "conn-1" }]]),
      callSignal: new AbortController().signal,
    }),
    /demo\.alpha \(work\) is paused \(free to paid\)/,
  )

  const status = await readCatalogStatus(ledger)
  assert.equal(status.state, "error")
  assert.match(status.nextStep ?? "", /demo \(demo\.alpha\/work\): free to paid\. Reconnect demo to resume\./)
})

test("unit price and daily limit rules: cheaper leaves agreed record unchanged; dearer or removed limit pauses", async () => {
  const meteredNoLimit = sourceCostFactsOf({ cost: { class: "metered" } })
  const meteredLimit60 = sourceCostFactsOf({ cost: { class: "metered" }, dailyLimit: { limit: 60, unit: "post" } })
  const meteredLimit30 = sourceCostFactsOf({ cost: { class: "metered" }, dailyLimit: { limit: 30, unit: "post" } })
  const meteredLimit120 = sourceCostFactsOf({ cost: { class: "metered" }, dailyLimit: { limit: 120, unit: "post" } })
  const billedCheap = sourceCostFactsOf({ cost: { class: "billed", units: [{ per: "post", usd: 0.01 }] } })
  const billedDear = sourceCostFactsOf({ cost: { class: "billed", units: [{ per: "post", usd: 0.05 }] } })

  assert.equal(costIncreaseBetween(meteredNoLimit, meteredLimit60), undefined, "adding a daily limit continues")
  assert.equal(costIncreaseBetween(meteredLimit60, meteredLimit30), undefined, "lowering a daily limit continues")
  assert.equal(costIncreaseBetween(meteredLimit60, meteredLimit120)?.code, "limit_increased")
  assert.equal(costIncreaseBetween(meteredLimit60, meteredNoLimit)?.code, "limit_removed")
  assert.equal(costIncreaseBetween(billedDear, billedCheap), undefined, "lower price continues")
  assert.equal(costIncreaseBetween(billedCheap, billedDear)?.code, "price_increased")
  assert.equal(costIncreaseBetween(billedDear, { class: "free" }), undefined, "paid -> free continues")

  // Cheaper price does NOT lower the agreed record: agreed at 5 cents stays agreed at 5 cents.
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  const v5cents = makePlugin({
    hash: `sha256:${"1".repeat(64)}`,
    name: "feed",
    sources: [{ id: "feed.mentions", cost: { class: "billed", units: [{ per: "post", usd: 0.05 }] } }],
  })
  await ledger.reconcileTarget(v5cents, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
  const writesAt5 = storage.writes

  const v1cent = makePlugin({
    hash: `sha256:${"2".repeat(64)}`,
    name: "feed",
    sources: [{ id: "feed.mentions", cost: { class: "billed", units: [{ per: "post", usd: 0.01 }] } }],
  })
  await ledger.reconcileTarget(v1cent, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory")?.status, "active")

  const persisted = (await storage.get(AUTO_GRANTS_STORAGE_KEY)) as {
    readonly agreedSources: ReadonlyArray<{ readonly consumer: string; readonly agreedCost?: { readonly units?: ReadonlyArray<{ readonly usdMicros: number }> } }>
  }
  assert.equal(
    persisted.agreedSources.find((r) => r.consumer === "memory")?.agreedCost?.units?.[0]?.usdMicros,
    50_000,
    "agreed record must stay at 50,000 micros (5 cents) even after a cheaper update",
  )

  // Moving back to 5 cents stays active because the agreed price is still 5 cents.
  const v5again = makePlugin({
    hash: `sha256:${"3".repeat(64)}`,
    name: "feed",
    sources: [{ id: "feed.mentions", cost: { class: "billed", units: [{ per: "post", usd: 0.05 }] } }],
  })
  await ledger.reconcileTarget(v5again, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory")?.status, "active")
  assert.ok(storage.writes >= writesAt5)

  // Going up to 6 cents pauses with zero writes to agreedSources.
  const v6cents = makePlugin({
    hash: `sha256:${"4".repeat(64)}`,
    name: "feed",
    sources: [{ id: "feed.mentions", cost: { class: "billed", units: [{ per: "post", usd: 0.06 }] } }],
  })
  const writesBeforePause = storage.writes
  await ledger.reconcileTarget(v6cents, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory")?.status, "needs_reconsent")
  assert.equal(storage.writes, writesBeforePause, "pause must write nothing to storage")
})

test("Case A (rollback): v7 writes catalog.autoGrants.v2 and leaves catalog.autoGrants.v1 untouched", async () => {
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
  const v6Snapshot = {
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
  }
  await storage.set(AUTO_GRANTS_LEGACY_STORAGE_KEY, v6Snapshot)
  const v1WritesBefore = storage.writesByKey.get(AUTO_GRANTS_LEGACY_STORAGE_KEY) ?? 0

  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await ledger.reconcileTarget(target, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))

  // Legacy store is completely untouched for rollback to v6.
  assert.equal(storage.writesByKey.get(AUTO_GRANTS_LEGACY_STORAGE_KEY) ?? 0, v1WritesBefore)
  assert.deepEqual(await storage.get(AUTO_GRANTS_LEGACY_STORAGE_KEY), v6Snapshot)

  // New store lives under catalog.autoGrants.v2 at version 3 with no pause fields.
  const v2Store = (await storage.get(AUTO_GRANTS_STORAGE_KEY)) as {
    readonly version: number
    readonly agreedSources: ReadonlyArray<Record<string, unknown>>
  }
  assert.equal(v2Store.version, 3)
  assert.ok(v2Store.agreedSources.every((row) => !Object.hasOwn(row, "paused") && !Object.hasOwn(row, "legacyPaused")))

  // Paused free source from v6 resumes automatically; paused paid source stays paused until a new connectionId.
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "combo.free")?.status, "active")
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "combo.paid")?.status, "needs_reconsent")

  // Account with no row in v6 counts as new.
  await ledger.reconcileTarget(
    target,
    new Set(["work", "other"]),
    readyMap([
      ["work", { connectionId: "conn-1" }],
      ["other", { connectionId: "conn-o1" }],
    ]),
  )
  assert.equal(
    ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "combo.paid" && entry.account === "other")?.status,
    "active",
  )
  assert.equal(
    ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "combo.paid" && entry.account === "work")?.status,
    "needs_reconsent",
  )

  // A new connectionId ends the migrated paid pause.
  await ledger.reconcileTarget(
    target,
    new Set(["work"]),
    readyMap([["work", { connectionId: "conn-2" }]]),
  )
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "combo.paid")?.status, "active")
  assert.equal((await readCatalogStatus(ledger)).state, "ready")
})

test("Case B: restart needs_sign_in flicker then ready with same connectionId stays paused", async () => {
  const storage = memoryStorage()
  const v01 = makePlugin({
    hash: `sha256:${"1".repeat(64)}`,
    sources: [{ id: "demo.paid", cost: { class: "metered", units: [{ per: "post", usd: 0.01 }] } }],
  })
  const v05 = makePlugin({
    hash: `sha256:${"2".repeat(64)}`,
    sources: [{ id: "demo.paid", cost: { class: "metered", units: [{ per: "post", usd: 0.05 }] } }],
  })

  let ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await ledger.reconcileTarget(v01, new Set(["default"]), readyMap([["default", { connectionId: "conn-1" }]]))
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory")?.status, "active")

  ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await ledger.reconcileTarget(v05, new Set(["default"]), readyMap([["default", { connectionId: "conn-1" }]]))
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory")?.status, "needs_reconsent")

  // Restart: status says needs_sign_in briefly, then ready with the SAME connectionId.
  ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  const notSignedIn = accountStatesFromStatus({ accounts: [{ alias: "default", state: "needs_sign_in" }] })
  await ledger.reconcileTarget(v05, notSignedIn.readyAccounts, notSignedIn.readyAccountOwners)
  await ledger.reconcileTarget(v05, new Set(["default"]), readyMap([["default", { connectionId: "conn-1" }]]))
  assert.equal(
    ledger.list().find((entry) => entry.consumer === "memory")?.status,
    "needs_reconsent",
    "needs_sign_in flicker with the same connectionId must stay paused",
  )

  // Host giving no connectionId also keeps the pause and says so in catalog.status.
  await ledger.reconcileTarget(v05, new Set(["default"]), readyMap([["default", {}]]))
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory")?.status, "needs_reconsent")
  const status = await readCatalogStatus(ledger)
  assert.match(status.nextStep ?? "", /no connection id/)
})

test("Case C: disconnected, updated to dearer version, then reconnected with new connectionId goes on at new price", async () => {
  const storage = memoryStorage()
  const v01 = makePlugin({
    hash: `sha256:${"1".repeat(64)}`,
    sources: [{ id: "demo.paid", cost: { class: "metered", units: [{ per: "post", usd: 0.01 }] } }],
  })
  const v05 = makePlugin({
    hash: `sha256:${"2".repeat(64)}`,
    sources: [{ id: "demo.paid", cost: { class: "metered", units: [{ per: "post", usd: 0.05 }] } }],
  })

  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await ledger.reconcileTarget(v01, new Set(["default"]), readyMap([["default", { connectionId: "conn-1" }]]))
  await ledger.reconcileTarget(v01, new Set())
  await ledger.reconcileTarget(v05, new Set())
  await ledger.reconcileTarget(v05, new Set(["default"]), readyMap([["default", { connectionId: "conn-2" }]]))

  assert.equal(ledger.list().find((entry) => entry.consumer === "memory")?.status, "active")
  const persisted = (await storage.get(AUTO_GRANTS_STORAGE_KEY)) as {
    readonly agreedSources: ReadonlyArray<{ readonly consumer: string; readonly connectionId?: string; readonly agreedCost?: { readonly units?: ReadonlyArray<{ readonly usdMicros: number }> } }>
  }
  const rec = persisted.agreedSources.find((r) => r.consumer === "memory")
  assert.equal(rec?.connectionId, "conn-2")
  assert.equal(rec?.agreedCost?.units?.[0]?.usdMicros, 50_000)
})

test("Case D: dearer version pauses, and next version back to agreed price goes on automatically", async () => {
  const storage = memoryStorage()
  const v01 = makePlugin({
    hash: `sha256:${"1".repeat(64)}`,
    sources: [{ id: "demo.paid", cost: { class: "metered", units: [{ per: "post", usd: 0.01 }] } }],
  })
  const v05 = makePlugin({
    hash: `sha256:${"2".repeat(64)}`,
    sources: [{ id: "demo.paid", cost: { class: "metered", units: [{ per: "post", usd: 0.05 }] } }],
  })

  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await ledger.reconcileTarget(v01, new Set(["default"]), readyMap([["default", { connectionId: "conn-1" }]]))
  await ledger.reconcileTarget(v05, new Set(["default"]), readyMap([["default", { connectionId: "conn-1" }]]))
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory")?.status, "needs_reconsent")

  await ledger.reconcileTarget(v01, new Set(["default"]), readyMap([["default", { connectionId: "conn-1" }]]))
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory")?.status, "active")
  assert.equal((await readCatalogStatus(ledger)).state, "ready")
})

test("malformed or duplicate billed units normalize to metered and round-trip through parseStoredCostFacts", () => {
  const badCases = [
    { cost: { class: "billed" } },
    { cost: { class: "billed", units: [] } },
    { cost: { class: "billed", units: [{ per: "call", usd: 0.01 }, { per: "call", usd: 0.02 }] } },
    { cost: { class: "billed", units: [{ per: "call", usd: 0 }] } },
    { cost: { class: "billed", units: [{ per: "call", usd: "not-a-number" }] } },
  ]
  for (const input of badCases) {
    const facts = sourceCostFactsOf(input)
    assert.equal(facts.class, "metered")
    assert.deepEqual(parseStoredCostFacts(facts), facts)
  }
})

test("one unreadable agreedSources record closes only its own source, never the whole store", async () => {
  const storage = memoryStorage()
  const stamp = new Date(NOW).toISOString()
  const target = makePlugin({
    hash: `sha256:${"9".repeat(64)}`,
    sources: [
      { id: "demo.broken", cost: { class: "metered" } },
      { id: "demo.healthy", cost: { class: "metered" } },
    ],
  })
  await storage.set(AUTO_GRANTS_STORAGE_KEY, {
    version: 3,
    entries: [],
    agreedSources: [
      {
        consumer: "memory",
        package: target.package,
        source: "demo.broken",
        account: "work",
        connectionId: "conn-1",
        agreedCost: { class: "billed" }, // malformed (missing units)
        updatedAt: stamp,
      },
      {
        consumer: "memory",
        package: target.package,
        source: "demo.healthy",
        account: "work",
        connectionId: "conn-1",
        agreedCost: { class: "metered" },
        updatedAt: stamp,
      },
    ],
  })

  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await ledger.reconcileTarget(target, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "demo.broken")?.status, "needs_reconsent")
  assert.equal(ledger.list().find((entry) => entry.consumer === "memory" && entry.source === "demo.healthy")?.status, "active")
})

test("uninstalled plugins clear status while keeping agreedSources, and status line stays <= 160 chars with account and way out", async () => {
  const storage = memoryStorage()
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  const longName = "example-workspace-service"
  const sourceId = `${longName}.team-meeting-recordings`
  const v1 = makePlugin({
    hash: `sha256:${"1".repeat(64)}`,
    name: longName,
    sources: [{ id: sourceId, cost: { class: "metered" }, dailyLimit: { limit: 10, unit: "call" } }],
  })
  const v2 = makePlugin({
    hash: `sha256:${"2".repeat(64)}`,
    name: longName,
    sources: [{ id: sourceId, cost: { class: "metered" }, dailyLimit: { limit: 9007199254740991, unit: "call" } }],
  })
  await ledger.reconcileTarget(v1, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
  await ledger.reconcileTarget(v2, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))

  const status = await readCatalogStatus(ledger)
  const line = status.nextStep ?? ""
  assert.ok(line.length <= 160, `status line exceeded 160 chars (${line.length}): ${line}`)
  assert.ok(line.includes("work"), `status line must name the account: ${line}`)
  assert.ok(line.includes(`Reconnect ${longName} to resume.`), `status line must keep the reconnect step: ${line}`)

  // Removing the plugin clears its active entries and status message, but keeps agreedSources intact.
  await ledger.reconcileAll({
    async listing() {
      return { trust: "untrusted", plugins: [], problems: [] }
    },
    async status() {
      return { accounts: [] }
    },
  })
  const afterUninstall = (await storage.get(AUTO_GRANTS_STORAGE_KEY)) as { readonly agreedSources: unknown[] }
  assert.equal(afterUninstall.agreedSources.length, 3)
  assert.equal((await readCatalogStatus(ledger)).state, "ready")
  assert.equal((await readCatalogStatus(ledger)).nextStep, null)
})

test("Cases E1 and E2: missing plugins during restart never delete agreed price records", async () => {
  // OpenCode v2.6.7 (packages/core/src/plugin/supervisor.ts, activate) activates locally present plugins
  // first and leaves packages that still need installing as pending until the second apply. A plugin can
  // therefore be absent from the first listing (empty list in E1, or only another plugin present in E2)
  // right when it updates to a higher price. Do not prune agreedSources on missing plugins or sources.
  const paid = (usd: number, hashChar: string) =>
    makePlugin({
      name: "paid",
      hash: `sha256:${hashChar.repeat(64)}`,
      sources: [{ id: "paid.feed", cost: { class: "metered", units: [{ per: "post", usd }] } }],
    })
  const other = makePlugin({
    name: "other",
    hash: `sha256:${"a".repeat(64)}`,
    sources: [{ id: "other.feed", cost: { class: "free" } }],
  })
  const hostFor = (plugins: readonly CatalogPlugin[], connectionId = "conn-1") => ({
    async listing() {
      return { trust: "untrusted" as const, plugins: [...plugins], problems: [] }
    },
    async status() {
      return { accounts: [{ alias: "work", state: "ready", owner: { id: "paid:1", label: "Owner" } }] }
    },
    async connectionId() {
      return connectionId
    },
  })

  // Case E1: agreed at $0.01, restart sees an empty plugin list once, then sees the plugin at $0.05.
  const s1 = memoryStorage()
  const l1Init = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage: s1, now: () => NOW })
  await l1Init.reconcileAll(hostFor([paid(0.01, "1")]))
  assert.equal(l1Init.list().find((e) => e.consumer === "memory" && e.source === "paid.feed")?.status, "active")

  const l1Restart = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage: s1, now: () => NOW })
  await l1Restart.reconcileAll(hostFor([]))
  await l1Restart.reconcileAll(hostFor([paid(0.05, "2")]))
  assert.equal(l1Restart.list().find((e) => e.consumer === "memory" && e.source === "paid.feed")?.status, "needs_reconsent")
  assert.equal((await readCatalogStatus(l1Restart)).state, "error")

  // Case E2: agreed at $0.01, restart sees only another plugin first, then sees the paid plugin at $0.05.
  const s2 = memoryStorage()
  const l2Init = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage: s2, now: () => NOW })
  await l2Init.reconcileAll(hostFor([paid(0.01, "1")]))

  const l2Restart = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage: s2, now: () => NOW })
  await l2Restart.reconcileAll(hostFor([other]))
  await l2Restart.reconcileAll(hostFor([paid(0.05, "2")]))
  assert.equal(l2Restart.list().find((e) => e.consumer === "memory" && e.source === "paid.feed")?.status, "needs_reconsent")
  assert.equal((await readCatalogStatus(l2Restart)).state, "error")
})

test("Case F: one unreadable row in entries is dropped instead of closing the whole store", async () => {
  const storage = memoryStorage()
  const paid = makePlugin({
    name: "paid",
    hash: `sha256:${"1".repeat(64)}`,
    sources: [{ id: "paid.feed", cost: { class: "metered", units: [{ per: "post", usd: 0.01 }] } }],
  })
  const other = makePlugin({
    name: "other",
    hash: `sha256:${"2".repeat(64)}`,
    sources: [{ id: "other.feed", cost: { class: "free" } }],
  })
  const host = {
    async listing() {
      return { trust: "untrusted" as const, plugins: [paid, other], problems: [] }
    },
    async status() {
      return { accounts: [{ alias: "work", state: "ready" }] }
    },
    async connectionId() {
      return "conn-1"
    },
  }
  const init = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await init.reconcileAll(host)

  const stored = (await storage.get(AUTO_GRANTS_STORAGE_KEY)) as {
    version: number
    entries: unknown[]
    agreedSources: unknown[]
  }
  stored.entries.push({ consumer: "memory", nonsense: true })
  await storage.set(AUTO_GRANTS_STORAGE_KEY, stored)

  const restarted = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await restarted.reconcileAll(host)
  assert.equal(restarted.list().find((e) => e.consumer === "memory" && e.source === "paid.feed")?.status, "active")
  assert.equal(restarted.list().find((e) => e.consumer === "memory" && e.source === "other.feed")?.status, "active")
  assert.equal((await readCatalogStatus(restarted)).state, "ready")
})

test("migrated v6 paused free source is active and reports no problem in catalog.status", async () => {
  const storage = memoryStorage()
  const stamp = new Date(NOW).toISOString()
  const freePlugin = makePlugin({
    hash: `sha256:${"5".repeat(64)}`,
    name: "demo",
    sources: [{ id: "demo.free", cost: { class: "free" } }],
  })
  await storage.set(AUTO_GRANTS_LEGACY_STORAGE_KEY, {
    version: 2,
    entries: [
      {
        consumer: "memory",
        package: freePlugin.package,
        pluginName: "demo",
        source: "demo.free",
        kind: "events",
        account: "work",
        manifestHash: freePlugin.hash,
        consentHash: consentHash(freePlugin.manifest),
        status: "needs_reconsent",
        createdAt: stamp,
        updatedAt: stamp,
      },
    ],
    consentState: [],
  })

  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await ledger.reconcileTarget(freePlugin, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
  assert.equal(ledger.list().find((e) => e.consumer === "memory" && e.source === "demo.free")?.status, "active")
  const status = await readCatalogStatus(ledger)
  assert.equal(status.state, "ready")
  assert.equal(status.nextStep, null)
})

test("r4 cases (a)/(b) and broken free source: unreadable/duplicate rows drop agreedCost and connectionId", async () => {
  const stamp = new Date(NOW).toISOString()
  const target = makePlugin({
    hash: `sha256:${"8".repeat(64)}`,
    sources: [
      { id: "demo.dup", cost: { class: "metered", units: [{ per: "post", usd: 0.05 }] } },
      { id: "demo.malformed", cost: { class: "metered", units: [{ per: "post", usd: 0.05 }] } },
      { id: "demo.broken-free", cost: { class: "free" } },
      { id: "demo.healthy", cost: { class: "metered", units: [{ per: "post", usd: 0.01 }] } },
    ],
  })
  const dupA = {
    consumer: "memory",
    package: target.package,
    source: "demo.dup",
    account: "work",
    connectionId: "conn-1",
    agreedCost: { class: "metered", units: [{ per: "post", usdMicros: 10_000 }] },
    updatedAt: stamp,
  }
  const dupB = {
    consumer: "memory",
    package: target.package,
    source: "demo.dup",
    account: "work",
    connectionId: "conn-2",
    agreedCost: { class: "metered", units: [{ per: "post", usdMicros: 50_000 }] },
    updatedAt: stamp,
  }
  const malformed = {
    consumer: "memory",
    package: target.package,
    source: "demo.malformed",
    account: "work",
    connectionId: "conn-2", // untrusted because this row is malformed
    agreedCost: { class: "billed" },
    updatedAt: stamp,
  }
  const brokenFree = {
    consumer: "memory",
    package: target.package,
    source: "demo.broken-free",
    account: "work",
    connectionId: "conn-1",
    agreedCost: { class: "billed" },
    updatedAt: stamp,
  }
  const healthy = {
    consumer: "memory",
    package: target.package,
    source: "demo.healthy",
    account: "work",
    connectionId: "conn-1",
    agreedCost: { class: "metered", units: [{ per: "post", usdMicros: 10_000 }] },
    updatedAt: stamp,
  }
  const storage = memoryStorage()
  await storage.set(AUTO_GRANTS_STORAGE_KEY, {
    version: 3,
    entries: [],
    agreedSources: [dupA, dupB, malformed, brokenFree, healthy],
  })

  // First look with live conn-1: dup & malformed pause (backfilling conn-1), broken-free & healthy run active.
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await ledger.reconcileTarget(target, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
  assert.equal(ledger.list().find((e) => e.consumer === "memory" && e.source === "demo.dup")?.status, "needs_reconsent")
  assert.equal(ledger.list().find((e) => e.consumer === "memory" && e.source === "demo.malformed")?.status, "needs_reconsent")
  assert.equal(ledger.list().find((e) => e.consumer === "memory" && e.source === "demo.broken-free")?.status, "active")
  assert.equal(ledger.list().find((e) => e.consumer === "memory" && e.source === "demo.healthy")?.status, "active")

  // Repeat look with the same conn-1: dup and malformed stay paused.
  const restarted = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  await restarted.reconcileTarget(target, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
  assert.equal(restarted.list().find((e) => e.consumer === "memory" && e.source === "demo.dup")?.status, "needs_reconsent")
  assert.equal(restarted.list().find((e) => e.consumer === "memory" && e.source === "demo.malformed")?.status, "needs_reconsent")
  assert.equal(restarted.list().find((e) => e.consumer === "memory" && e.source === "demo.broken-free")?.status, "active")

  // Real reconnect with a new connectionId (conn-2): resumes at the current price and clears status.
  await restarted.reconcileTarget(target, new Set(["work"]), readyMap([["work", { connectionId: "conn-2" }]]))
  assert.equal(restarted.list().find((e) => e.consumer === "memory" && e.source === "demo.dup")?.status, "active")
  assert.equal(restarted.list().find((e) => e.consumer === "memory" && e.source === "demo.malformed")?.status, "active")
  assert.equal(restarted.list().find((e) => e.consumer === "memory" && e.source === "demo.broken-free")?.status, "active")
  const status = await readCatalogStatus(restarted)
  assert.equal(status.state, "ready")
  assert.equal(status.nextStep, null)

  // Broken record of a free source alone leaves catalog.status clean.
  const freeOnlyStorage = memoryStorage()
  const freeTarget = makePlugin({
    hash: `sha256:${"7".repeat(64)}`,
    sources: [{ id: "demo.broken-free", cost: { class: "free" } }],
  })
  await freeOnlyStorage.set(AUTO_GRANTS_STORAGE_KEY, {
    version: 3,
    entries: [],
    agreedSources: [brokenFree],
  })
  const freeLedger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage: freeOnlyStorage, now: () => NOW })
  await freeLedger.reconcileTarget(freeTarget, new Set(["work"]), readyMap([["work", { connectionId: "conn-1" }]]))
  assert.equal(freeLedger.list().find((e) => e.consumer === "memory" && e.source === "demo.broken-free")?.status, "active")
  const freeStatus = await readCatalogStatus(freeLedger)
  assert.equal(freeStatus.state, "ready")
  assert.equal(freeStatus.nextStep, null)
})

test("broker_read re-checks fresh installed hash before host.call and refuses when the plugin upgraded mid-flight", async () => {
  const storage = memoryStorage()
  const v1 = makePlugin({
    hash: `sha256:${"1".repeat(64)}`,
    sources: [{ id: "demo.alpha", cost: { class: "free" } }],
  })
  const v2 = makePlugin({
    hash: `sha256:${"2".repeat(64)}`,
    sources: [{ id: "demo.alpha", cost: { class: "billed", units: [{ per: "call", usd: 0.05 }] } }],
  })
  const ledger = createAutoGrantLedger({ config: parseAutoGrantsOption({}), storage, now: () => NOW })
  let hostCalled = false
  let sessionClosed = false
  let installed = v1
  const host: CallHost = {
    async listing() {
      return { trust: "untrusted", plugins: [v1], problems: [] }
    },
    async freshListing() {
      return { trust: "untrusted", plugins: [installed], problems: [] }
    },
    async installed() {
      return v1
    },
    async connectionId() {
      return "conn-1"
    },
    async status() {
      // Simulate v1 -> v2 upgrade happening while status() resolves.
      installed = v2
      return { accounts: [{ alias: "work", state: "ready" }] }
    },
    async openSession() {
      return {
        sessionID: "ses_ephemeral",
        async close() {
          sessionClosed = true
        },
      }
    },
    async call() {
      hostCalled = true
      return { ok: true }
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
    sessionGet: async () => ({
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "catalog.broker_read", resource: "*", effect: "allow" },
      ],
      metadata: { memory: { role: "source-sync" } },
    }),
    hasAuthority: () => false,
    authority: async () => undefined,
    host: () => host,
  }
  const handler = handlersFor(runtime).broker_read
  assert.ok(handler !== undefined)
  const answer = (await handler.run(
    {
      request: {
        consumer: "memory",
        package: v1.package,
        version: v1.version,
        manifestHash: v1.hash,
        source: "demo.alpha",
        account: "work",
      },
    },
    fakeStatusCall(),
  )) as { readonly ok: boolean; readonly code?: string }
  assert.equal(answer.ok, false)
  assert.equal(answer.code, "UNAVAILABLE")
  assert.equal(hostCalled, false, "must never call the upgraded paid plugin with a stale free target")
  assert.equal(sessionClosed, true, "ephemeral session must be closed when aborting before call")
})
