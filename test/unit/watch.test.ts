/**
 * Installed-set and account-change watcher tests:
 * - Account, MCP and credential events trigger `onAccountChange` without emitting `catalog.list` `installed`.
 * - `plugin.updated` emits `changed` only when the inventory signature changes.
 * - `createReconcileScheduler` debounces rapid bursts, runs single-flight, queues one follow-up on mid-sweep calls,
 *   and tears down cleanly on `dispose()`.
 * - 10 calm minutes fake-timer simulation comparing 30 s vs 5-minute safety-net reconciliation.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import type { Bus } from "@we-the-rebel-alliance/plugin-contract/bus"
import {
  AUTO_GRANTS_RECONCILE_DEBOUNCE_MS,
  AUTO_GRANTS_RECONCILE_INTERVAL_MS,
  createReconcileScheduler,
} from "../../src/auto-grants.ts"
import {
  ACCOUNT_RECONCILE_EVENT_TYPES,
  WATCH_EVENT_TYPES,
  watchInstalledSet,
} from "../../src/watch.ts"

interface FakePluginEntry {
  readonly id: string
  readonly source: { readonly type: "package"; readonly target: string; readonly version?: string }
  readonly state: { readonly status: "active" }
}

interface FakeEvent {
  readonly type: string
}

function createFakeWatchContext(initial: readonly FakePluginEntry[]) {
  let plugins = [...initial]
  let subscribedTypes: readonly string[] = []
  let signalRef: AbortSignal | undefined
  const queue: FakeEvent[] = []
  let wake: (() => void) | undefined
  let done = false

  const pushEvent = (type: string): void => {
    if (done || signalRef?.aborted) return
    queue.push({ type })
    const notify = wake
    wake = undefined
    notify?.()
  }

  const close = (): void => {
    done = true
    const notify = wake
    wake = undefined
    notify?.()
  }

  const context = {
    plugin: {
      async list() {
        return { data: plugins }
      },
    },
    event: {
      subscribe(options: { readonly types?: readonly string[]; readonly signal?: AbortSignal }) {
        subscribedTypes = [...(options.types ?? [])]
        signalRef = options.signal
        signalRef?.addEventListener("abort", close, { once: true })
        return {
          async *[Symbol.asyncIterator]() {
            while (!done && !signalRef?.aborted) {
              const next = queue.shift()
              if (next !== undefined) {
                yield next
                continue
              }
              await new Promise<void>((resolve) => {
                wake = resolve
              })
            }
          },
        }
      },
    },
  }

  return {
    context: context as unknown as Parameters<typeof watchInstalledSet>[0]["context"],
    setPlugins(next: readonly FakePluginEntry[]) {
      plugins = [...next]
    },
    subscribedTypes: () => subscribedTypes,
    isAborted: () => signalRef?.aborted === true,
    pushEvent,
    close,
  }
}

const flush = async (ticks = 5): Promise<void> => {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

test("account/MCP/credential events trigger onAccountChange only and never emit catalog.list changed", async () => {
  assert.deepEqual(ACCOUNT_RECONCILE_EVENT_TYPES, [
    "integration.updated",
    "mcp.status.changed",
    "credential.updated",
    "credential.switched",
  ])
  assert.deepEqual(WATCH_EVENT_TYPES, [
    "plugin.updated",
    "integration.updated",
    "mcp.status.changed",
    "credential.updated",
    "credential.switched",
  ])

  const fake = createFakeWatchContext([
    { id: "alpha", source: { type: "package", target: "@example/alpha", version: "1.0.0" }, state: { status: "active" } },
  ])
  const emitted: Array<{ readonly event: string; readonly payload: unknown }> = []
  const bus = {
    async emit(event: string, payload: unknown) {
      emitted.push({ event, payload })
    },
  } as unknown as Bus
  let inventoryChanges = 0
  let accountChanges = 0

  const stop = await watchInstalledSet({
    context: fake.context,
    bus,
    onChange: () => {
      inventoryChanges += 1
    },
    onAccountChange: () => {
      accountChanges += 1
    },
  })
  await flush()

  assert.deepEqual(fake.subscribedTypes(), [...WATCH_EVENT_TYPES])

  for (const type of ACCOUNT_RECONCILE_EVENT_TYPES) {
    fake.pushEvent(type)
  }
  await flush()
  assert.equal(accountChanges, 4, "each account/MCP/credential event must trigger onAccountChange")
  assert.equal(inventoryChanges, 0, "account/MCP/credential events must not trigger inventory onChange")
  assert.equal(emitted.length, 0, "account/MCP/credential events must not emit catalog.list changed")

  // Unchanged plugin inventory emits nothing.
  fake.pushEvent("plugin.updated")
  await flush()
  assert.equal(inventoryChanges, 0)
  assert.equal(emitted.length, 0)

  // Changed plugin inventory emits changed and calls onChange once.
  fake.setPlugins([
    { id: "alpha", source: { type: "package", target: "@example/alpha", version: "1.0.0" }, state: { status: "active" } },
    { id: "beta", source: { type: "package", target: "@example/beta", version: "2.0.0" }, state: { status: "active" } },
  ])
  fake.pushEvent("plugin.updated")
  await flush()
  assert.equal(inventoryChanges, 1)
  assert.deepEqual(emitted, [
    { event: "changed", payload: { capability: "catalog.list", account: "default", reason: "installed" } },
  ])

  // Stopping aborts subscription and ignores further events.
  stop()
  await flush()
  assert.equal(fake.isAborted(), true)
  fake.pushEvent("integration.updated")
  fake.setPlugins([])
  fake.pushEvent("plugin.updated")
  await flush()
  assert.equal(accountChanges, 4)
  assert.equal(inventoryChanges, 1)
  assert.equal(emitted.length, 1)
})

test("createReconcileScheduler debounces a burst of 10 events, runs single-flight, and queues one follow-up on mid-sweep events", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let runs = 0
  let inFlight = 0
  let maxInFlight = 0
  const releases: Array<() => void> = []

  const scheduler = createReconcileScheduler(
    async () => {
      runs += 1
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      await new Promise<void>((resolve) => {
        releases.push(resolve)
      })
      inFlight -= 1
    },
    { debounceMs: AUTO_GRANTS_RECONCILE_DEBOUNCE_MS },
  )

  // Burst of 10 rapid events within the debounce window coalesces to 1 reconcile.
  for (let i = 0; i < 10; i += 1) {
    scheduler.schedule()
    t.mock.timers.tick(50)
  }
  assert.equal(runs, 0, "timer keeps resetting during rapid burst")
  t.mock.timers.tick(AUTO_GRANTS_RECONCILE_DEBOUNCE_MS)
  await flush(3)
  assert.equal(runs, 1, "burst of 10 events must coalesce into 1 reconcile")
  assert.equal(maxInFlight, 1)

  // Multiple events arriving mid-sweep queue exactly 1 follow-up (never overlapping).
  scheduler.schedule()
  scheduler.schedule()
  scheduler.schedule()
  void scheduler.runNow()
  scheduler.schedule()
  assert.equal(runs, 1, "no concurrent reconcile while one is in flight")
  assert.equal(maxInFlight, 1)

  const firstRelease = releases.shift()
  assert.ok(firstRelease !== undefined)
  firstRelease()
  await flush(3)
  assert.equal(runs, 2, "mid-sweep events must trigger exactly 1 follow-up")
  assert.equal(maxInFlight, 1)

  const secondRelease = releases.shift()
  assert.ok(secondRelease !== undefined)
  secondRelease()
  await flush(3)
  assert.equal(runs, 2)
  assert.equal(inFlight, 0)

  // dispose() cancels pending debounce timer and prevents any future runs.
  scheduler.schedule()
  scheduler.dispose()
  t.mock.timers.tick(AUTO_GRANTS_RECONCILE_DEBOUNCE_MS * 4)
  await scheduler.runNow()
  await flush(3)
  assert.equal(runs, 2, "dispose must clear pending debounce timers and block future runs")
})

test("createReconcileScheduler dispose suppresses pending follow-up when called mid-sweep", async () => {
  let runs = 0
  let release!: () => void
  const scheduler = createReconcileScheduler(async () => {
    runs += 1
    await new Promise<void>((resolve) => {
      release = resolve
    })
  })
  const first = scheduler.runNow()
  scheduler.schedule()
  scheduler.dispose()
  release()
  await first
  await flush(3)
  assert.equal(runs, 1, "dispose mid-sweep must cancel the queued follow-up")
})

test("10 calm minutes fake-timer simulation: 30s before (20 sweeps) vs 5-min after (2 sweeps)", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] })
  const TEN_MINUTES_MS = 10 * 60_000
  const BEFORE_INTERVAL_MS = 30_000

  let beforeSweeps = 0
  let afterSweeps = 0
  const beforeScheduler = createReconcileScheduler(async () => {
    beforeSweeps += 1
  })
  const afterScheduler = createReconcileScheduler(async () => {
    afterSweeps += 1
  })

  const beforeTimer = setInterval(() => {
    void beforeScheduler.runNow()
  }, BEFORE_INTERVAL_MS)
  const afterTimer = setInterval(() => {
    void afterScheduler.runNow()
  }, AUTO_GRANTS_RECONCILE_INTERVAL_MS)

  for (let elapsed = 0; elapsed < TEN_MINUTES_MS; elapsed += BEFORE_INTERVAL_MS) {
    t.mock.timers.tick(BEFORE_INTERVAL_MS)
    await flush(2)
  }
  clearInterval(beforeTimer)
  clearInterval(afterTimer)
  beforeScheduler.dispose()
  afterScheduler.dispose()
  await flush(3)

  assert.equal(beforeSweeps, 20)
  assert.equal(afterSweeps, 2)
  assert.equal(beforeSweeps * 21, 420)
  assert.equal(afterSweeps * 21, 42)
  assert.equal(beforeSweeps * 32, 640)
  assert.equal(afterSweeps * 32, 64)
})
