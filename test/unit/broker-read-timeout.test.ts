/**
 * Per-read timeout checks for `broker_read`:
 * 1. A target ignoring `AbortSignal` and hanging forever returns `UNAVAILABLE` after the configured timeout.
 * 2. The `AbortSignal` passed to the target RPC is aborted on timeout (and combines any caller signal).
 * 3. A concurrent `broker_read` to a healthy target succeeds while the first target hangs forever.
 * 4. A hanging `status` RPC also times out with `UNAVAILABLE`.
 * 5. No unhandled rejection occurs when a hung target, status, or close promise later rejects.
 * 6. Both the `options.grants` / auto-grants path and the v2 host-authority path enforce the timeout without
 *    blocking on a hanging `session.close()`.
 */
import assert from "node:assert/strict"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import type { HostPrincipal } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { readInstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { createAutoGrantLedger } from "../../src/auto-grants.ts"
import { optionGrantsOf, parseGrants } from "../../src/grants.ts"
import { handlersFor, type HandlerRuntime } from "../../src/handlers/index.ts"
import { callHost, type CallHost } from "../../src/host/broker.ts"
import { manifest, version } from "../../src/manifest.ts"
import {
  closeSessionBounded,
  createReadBudget,
  DEFAULT_BROKER_READ_TIMEOUT_MS,
  MAX_BROKER_READ_TIMEOUT_MS,
  parseBrokerReadTimeoutOption,
  raceWithReadTimeout,
} from "../../src/timeout.ts"
import { cacheKeyFor } from "../support/cache-key.ts"
import { memoryCursorStore } from "../support/cursors.ts"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const NOW = Date.parse("2026-12-28T01:30:00.000Z")
const FUTURE = "2027-01-01T00:00:00.000Z"
const TEST_TIMEOUT_MS = 50

function loadFixture(relative: string): CatalogPlugin {
  const parsed = readInstalledManifest(join(root, relative))
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.problems.join("; "))
  return { ...parsed.value, target: parsed.value.package }
}

const harbour = loadFixture("test/fixtures/contract-examples/integration")
const trellis = loadFixture("test/fixtures/contract-examples/mcp")

interface BrokerAnswerLike {
  readonly offered: boolean
  readonly ok: boolean
  readonly code?: string
  readonly message?: string
  readonly next?: string
  readonly value?: unknown
}

function makeCall(signal = new AbortController().signal, door: MethodCall["door"] = "rpc"): MethodCall {
  return {
    sessionID: "ses_caller",
    agent: "build",
    messageID: "msg_1",
    id: "call_1",
    door,
    traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
    signal,
    progress: async () => undefined,
    account: "default",
    bus: {} as never,
    unguardedAgents: async () => ({ ok: true as const, agents: [] }),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function statusFor(target: CatalogPlugin, alias = "work") {
  return {
    name: target.manifest.plugin.name,
    version: target.version,
    host: { version: "2.6.7", range: "2.6.7", tested: [] },
    state: "ready",
    accounts: [{ alias, state: "ready" }],
    unguardedAgents: [],
    nextStep: null,
  }
}

function harbourPage(account = "work") {
  return {
    source: "harbour",
    account,
    owner: { id: "mailto:owner@example.test", label: "Owner" },
    events: [],
    cursor: "cur_next",
    more: false,
    trust: "untrusted",
  }
}

function harbourRequest(extra: Readonly<Record<string, unknown>> = {}) {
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

function makeHost(
  targets: readonly CatalogPlugin[],
  overrides: {
    readonly status?: (target: CatalogPlugin, signal?: AbortSignal) => Promise<unknown>
    readonly openSession?: (target?: CatalogPlugin) => Promise<{ readonly sessionID: string; close(): Promise<void> }>
    readonly call?: (request: Parameters<CallHost["call"]>[0]) => Promise<unknown>
  } = {},
): CallHost {
  const byPackage = new Map(targets.map((target) => [target.package, target]))
  let sessionCount = 0
  return {
    async listing() {
      return { trust: "untrusted", plugins: targets, problems: [] }
    },
    async installed(name) {
      return byPackage.get(name)
    },
    async status({ package: pkg, signal }) {
      const target = byPackage.get(pkg)
      assert.ok(target !== undefined, `unexpected status for ${pkg}`)
      if (overrides.status !== undefined) return overrides.status(target, signal)
      return statusFor(target, "work")
    },
    async openSession() {
      if (overrides.openSession !== undefined) return overrides.openSession()
      sessionCount += 1
      return {
        sessionID: `ses_${sessionCount}`,
        async close() {},
      }
    },
    async call(request) {
      if (overrides.call !== undefined) return overrides.call(request)
      return harbourPage((request.input.account as string) ?? "work")
    },
  }
}

function runtimeFor(host: CallHost, extra: Partial<HandlerRuntime> = {}): HandlerRuntime {
  return {
    manifest,
    version,
    hostVersion: "2.6.7",
    clock: () => NOW,
    timeZone: "UTC",
    brokerReadTimeoutMs: TEST_TIMEOUT_MS,
    grants: optionGrantsOf({
      grants: [
        { consumer: "decisions", source: "harbour.notes", account: "work", manifestHash: harbour.hash, expiresAt: FUTURE },
        { consumer: "decisions", source: "trellis.messages", account: "work", manifestHash: trellis.hash, expiresAt: FUTURE },
      ],
    }),
    hasAuthority: () => false,
    authority: () => undefined,
    host: () => host,
    ...extra,
  }
}

test("parseBrokerReadTimeoutOption defaults to 300000 ms and rejects invalid values", () => {
  assert.equal(DEFAULT_BROKER_READ_TIMEOUT_MS, 300_000)
  assert.equal(MAX_BROKER_READ_TIMEOUT_MS, 2_147_483_647)
  assert.equal(parseBrokerReadTimeoutOption({}), 300_000)
  assert.equal(parseBrokerReadTimeoutOption({ brokerReadTimeoutMs: undefined }), 300_000)
  assert.equal(parseBrokerReadTimeoutOption({ brokerReadTimeoutMs: 50 }), 50)
  assert.equal(parseBrokerReadTimeoutOption({ brokerReadTimeoutMs: MAX_BROKER_READ_TIMEOUT_MS }), MAX_BROKER_READ_TIMEOUT_MS)

  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_BROKER_READ_TIMEOUT_MS + 1, "50", null, true]) {
    assert.throws(() => parseBrokerReadTimeoutOption({ brokerReadTimeoutMs: bad }), /OPTIONS_INVALID/)
  }

  const properties = manifest.options.properties as Record<string, { readonly default?: unknown; readonly type?: unknown }> | undefined
  assert.equal(properties?.brokerReadTimeoutMs?.type, "integer")
  assert.equal(properties?.brokerReadTimeoutMs?.default, 300_000)
})

test("target ignoring AbortSignal times out with UNAVAILABLE, aborts signal, and does not block on session.close", async () => {
  const seenSignals: AbortSignal[] = []
  let closeCalls = 0
  const hungClose = deferred<void>()
  const hungCall = deferred<unknown>()

  const host = makeHost([harbour], {
    async openSession() {
      return {
        sessionID: "ses_hung",
        close() {
          closeCalls += 1
          return hungClose.promise
        },
      }
    },
    async call(request) {
      assert.ok(request.signal !== undefined, "broker_read must pass an AbortSignal to host.call")
      seenSignals.push(request.signal)
      // Deliberately ignore request.signal and hang forever.
      return hungCall.promise
    },
  })

  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  try {
    const answer = (await handlersFor(runtimeFor(host)).broker_read?.run(
      { request: harbourRequest() },
      makeCall(),
    )) as BrokerAnswerLike

    assert.equal(answer.offered, true)
    assert.equal(answer.ok, false)
    assert.equal(answer.code, "UNAVAILABLE")
    assert.ok(answer.message?.includes(harbour.package), answer.message)
    assert.ok(answer.message?.includes("harbour.notes"), answer.message)
    assert.ok(answer.message?.includes(`${TEST_TIMEOUT_MS} ms`), answer.message)
    assert.match(answer.message ?? "", /^UNAVAILABLE: .*\. Next step: /)

    assert.equal(seenSignals.length, 1)
    assert.equal(seenSignals[0]?.aborted, true, "AbortSignal must be aborted on timeout")
    assert.equal(closeCalls, 1, "ephemeral session close must be started on timeout without blocking")

    // Late rejections from both the hung call and hung close must never become unhandled rejections.
    hungCall.reject(new Error("late secret-value rejection after timeout"))
    hungClose.reject(new Error("late close rejection after timeout"))
    await new Promise<void>((resolve) => setImmediate(resolve))
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
    assert.equal(answer.message?.includes("secret-value"), false)
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
})

test("concurrent broker_read to a healthy target succeeds while the first target hangs forever", async () => {
  const hungSignal = deferred<AbortSignal>()
  const healthyStarted = deferred<void>()
  const neverResolves = deferred<unknown>()

  const host = makeHost([harbour, trellis], {
    async call(request) {
      if (request.package === harbour.package) {
        assert.ok(request.signal !== undefined)
        hungSignal.resolve(request.signal)
        return neverResolves.promise
      }
      healthyStarted.resolve()
      return {
        source: "messages",
        account: "work",
        owner: { id: "mailto:owner@example.test", label: "Owner" },
        events: [],
        cursor: "cur_trellis",
        more: false,
        trust: "untrusted",
      }
    },
  })

  const handler = handlersFor(runtimeFor(host)).broker_read
  assert.ok(handler !== undefined)

  const hungPromise = handler.run({ request: harbourRequest() }, makeCall()) as Promise<BrokerAnswerLike>
  const firstSignal = await hungSignal.promise

  const healthyAnswer = (await handler.run(
    {
      request: {
        package: trellis.package,
        version: trellis.version,
        manifestHash: trellis.hash,
        consumer: "decisions",
        source: "trellis.messages",
        account: "work",
      },
    },
    makeCall(),
  )) as BrokerAnswerLike

  assert.equal(healthyAnswer.offered, true)
  assert.equal(healthyAnswer.ok, true, JSON.stringify(healthyAnswer))
  await healthyStarted.promise

  const hungAnswer = await hungPromise
  assert.equal(hungAnswer.offered, true)
  assert.equal(hungAnswer.ok, false)
  assert.equal(hungAnswer.code, "UNAVAILABLE")
  assert.equal(firstSignal.aborted, true)
})

test("hanging status RPC times out with UNAVAILABLE and suppresses late rejection", async () => {
  const hungStatus = deferred<unknown>()
  let statusSignal: AbortSignal | undefined

  const host = makeHost([harbour], {
    status(_target, signal) {
      statusSignal = signal
      return hungStatus.promise
    },
    async call() {
      assert.fail("host.call must not run when status times out")
    },
  })

  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  try {
    const answer = (await handlersFor(runtimeFor(host)).broker_read?.run(
      { request: harbourRequest() },
      makeCall(),
    )) as BrokerAnswerLike

    assert.equal(answer.offered, true)
    assert.equal(answer.ok, false)
    assert.equal(answer.code, "UNAVAILABLE")
    assert.ok(answer.message?.includes(harbour.package), answer.message)
    assert.ok(answer.message?.includes("status"), answer.message)
    assert.ok(answer.message?.includes(`${TEST_TIMEOUT_MS} ms`), answer.message)
    assert.equal(statusSignal?.aborted, true, "status AbortSignal must be aborted on timeout")

    hungStatus.reject(new Error("late status failure"))
    await new Promise<void>((resolve) => setImmediate(resolve))
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
})

test("caller AbortSignal is combined with timeout AbortSignal", async () => {
  const caller = new AbortController()
  let received: AbortSignal | undefined
  const seen = deferred<void>()
  const wait = deferred<unknown>()

  const host = makeHost([harbour], {
    async call(request) {
      received = request.signal
      seen.resolve()
      return wait.promise
    },
  })

  const pending = handlersFor(runtimeFor(host, { brokerReadTimeoutMs: 60_000 })).broker_read?.run(
    { request: harbourRequest() },
    makeCall(caller.signal),
  ) as Promise<BrokerAnswerLike>

  await seen.promise
  assert.equal(received?.aborted, false)
  caller.abort(new Error("caller cancelled"))
  assert.equal(received?.aborted, true)

  wait.reject(new Error("aborted"))
  const answer = await pending
  assert.equal(answer.offered, true)
  assert.equal(answer.ok, false)
  assert.equal(answer.code, "UNAVAILABLE")
  assert.equal(answer.message?.includes("timed out"), false, answer.message)
})

test("auto-grant broker_read releases checkout and returns UNAVAILABLE on timeout", async () => {
  const baseLedger = createAutoGrantLedger({
    config: { enabled: true, consumers: ["decisions"] },
    storage: undefined,
    now: () => NOW,
  })
  let released = 0
  const ledger: typeof baseLedger = {
    ...baseLedger,
    async checkout(input) {
      const checkedOut = await baseLedger.checkout(input)
      return {
        ...checkedOut,
        release() {
          released += 1
          checkedOut.release()
        },
      }
    },
  }
  const hungCall = deferred<unknown>()
  let received: AbortSignal | undefined

  const host = makeHost([harbour], {
    async call(request) {
      received = request.signal
      return hungCall.promise
    },
  })

  const runtime = runtimeFor(host, {
    grants: [],
    autoGrants: ledger,
    sessionGet: async () => ({
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
      metadata: { decisions: { role: "source-broker" } },
    }),
  })

  const answer = (await handlersFor(runtime).broker_read?.run(
    { request: harbourRequest() },
    makeCall(),
  )) as BrokerAnswerLike

  assert.equal(answer.offered, true)
  assert.equal(answer.ok, false)
  assert.equal(answer.code, "UNAVAILABLE")
  assert.equal(received?.aborted, true)
  assert.equal(released, 1, "auto-grant checkout must be released on timeout")
  hungCall.reject(new Error("late auto-grant rejection"))
  await new Promise<void>((resolve) => setImmediate(resolve))
})

test("v2 host-authority broker_read enforces timeout on hanging call and hanging status", async () => {
  const grants = parseGrants([
    {
      consumer: "decisions",
      principal: "mailto:verified@example.test",
      tenant: "acc_verified",
      source: "harbour.notes",
      account: "work",
      manifestHash: harbour.hash,
      grantId: "grn_timeout_test",
      revision: 1,
      expiresAt: FUTURE,
    },
  ])
  const principal: HostPrincipal = {
    actor: { kind: "person", id: "mailto:verified@example.test" },
    owner: { kind: "account", id: "acc_verified" },
  }
  const cursors = memoryCursorStore()
  const authority = async () => ({
    principal,
    grants,
    destination: { id: "personal", kind: "personal" as const, authorized: true as const },
    cursors,
  })
  const baseV2Request = {
    package: harbour.package,
    version: harbour.version,
    manifestHash: harbour.hash,
    consumer: "decisions",
    source: "harbour.notes",
    account: "work",
    grantId: "grn_timeout_test",
    selection: { kind: "whole" as const },
    cacheKey: `sha256:${"0".repeat(64)}`,
    limit: 10,
  }
  const cacheKey = await cacheKeyFor({
    target: harbour,
    grants,
    request: baseV2Request,
    principal,
    now: NOW,
    timeZone: "UTC",
    cursors,
  })
  const v2Request = { ...baseV2Request, cacheKey }

  // Case 1: hanging target call + hanging session.close.
  const hungCall = deferred<unknown>()
  const hungClose = deferred<void>()
  let callSignal: AbortSignal | undefined
  let closeCalls = 0
  const callHostFake = makeHost([harbour], {
    async openSession() {
      return {
        sessionID: "ses_v2_hung",
        close() {
          closeCalls += 1
          return hungClose.promise
        },
      }
    },
    async call(request) {
      callSignal = request.signal
      return hungCall.promise
    },
  })

  const callAnswer = (await handlersFor(
    runtimeFor(callHostFake, { hasAuthority: () => true, authority, grants: [] }),
  ).broker_read?.run({ request: v2Request }, makeCall())) as BrokerAnswerLike

  assert.equal(callAnswer.offered, true)
  assert.equal(callAnswer.ok, false)
  assert.equal(callAnswer.code, "UNAVAILABLE")
  assert.ok(callAnswer.message?.includes(harbour.package), callAnswer.message)
  assert.ok(callAnswer.message?.includes("harbour.notes"), callAnswer.message)
  assert.ok(callAnswer.message?.includes(`${TEST_TIMEOUT_MS} ms`), callAnswer.message)
  assert.equal(callSignal?.aborted, true)
  assert.equal(closeCalls, 1)
  hungCall.reject(new Error("late v2 call rejection"))
  hungClose.reject(new Error("late v2 close rejection"))

  // Case 2: hanging status RPC.
  const hungStatus = deferred<unknown>()
  let statusSignal: AbortSignal | undefined
  const statusHostFake = makeHost([harbour], {
    status(_target, signal) {
      statusSignal = signal
      return hungStatus.promise
    },
  })

  const statusAnswer = (await handlersFor(
    runtimeFor(statusHostFake, { hasAuthority: () => true, authority, grants: [] }),
  ).broker_read?.run({ request: v2Request }, makeCall())) as BrokerAnswerLike

  assert.equal(statusAnswer.offered, true)
  assert.equal(statusAnswer.ok, false)
  assert.equal(statusAnswer.code, "UNAVAILABLE")
  assert.equal(statusSignal?.aborted, true)
  hungStatus.reject(new Error("late v2 status rejection"))
  await new Promise<void>((resolve) => setImmediate(resolve))
})

test("callHost.status forwards AbortSignal and does not block on session.close once aborted", async () => {
  const controller = new AbortController()
  const hungStatus = deferred<unknown>()
  const hungClose = deferred<void>()
  let statusSignal: AbortSignal | undefined
  let removed = 0

  const fakeContext = {
    session: {
      create: async () => ({ id: "ses_status_1" }),
      remove: () => {
        removed += 1
        return hungClose.promise
      },
    },
    plugin: {
      list: async () => ({
        data: [
          {
            id: harbour.manifest.plugin.name,
            source: { type: "local", path: harbour.directory },
            state: { status: "active" },
          },
        ],
      }),
    },
    rpc: () => ({
      status: (_envelope: unknown, options?: { readonly signal?: AbortSignal }) => {
        statusSignal = options?.signal
        controller.abort(new Error("timeout"))
        hungStatus.reject(new Error("late status rpc rejection"))
        return hungStatus.promise
      },
    }),
  } as never

  const host = callHost(fakeContext, {
    agent: "build",
    traceparent: "00-00000000000000000000000000000001-0000000000000001-01",
  })

  await assert.rejects(() => host.status({ package: harbour.package, signal: controller.signal }), /late status rpc rejection/)
  assert.equal(statusSignal, controller.signal)
  assert.equal(statusSignal?.aborted, true)
  assert.equal(removed, 1)
  hungClose.reject(new Error("late status close rejection"))
  await new Promise<void>((resolve) => setImmediate(resolve))
})

test("pre-aborted callerSignal never calls openSession or call and returns abort (not timeout)", async () => {
  const caller = new AbortController()
  caller.abort(new Error("cancelled early"))
  let statusCalls = 0
  let sessionCalls = 0
  let callCalls = 0

  const host = makeHost([harbour], {
    async status(target) {
      statusCalls += 1
      return statusFor(target)
    },
    async openSession() {
      sessionCalls += 1
      return { sessionID: "ses_never", async close() {} }
    },
    async call() {
      callCalls += 1
      return harbourPage()
    },
  })

  const answer = (await handlersFor(runtimeFor(host, { brokerReadTimeoutMs: 60_000 })).broker_read?.run(
    { request: harbourRequest() },
    makeCall(caller.signal),
  )) as BrokerAnswerLike

  assert.equal(answer.offered, true)
  assert.equal(answer.ok, false)
  assert.equal(answer.code, "UNAVAILABLE")
  assert.match(answer.message ?? "", /was aborted/)
  assert.equal(answer.message?.includes("timed out"), false, answer.message)
  assert.equal(statusCalls, 0)
  assert.equal(sessionCalls, 0)
  assert.equal(callCalls, 0)
})

test("mid-flight callerSignal abort against target ignoring AbortSignal settles promptly and releases autoCheckout", async () => {
  const caller = new AbortController()
  const baseLedger = createAutoGrantLedger({
    config: { enabled: true, consumers: ["decisions"] },
    storage: undefined,
    now: () => NOW,
  })
  let released = 0
  const ledger: typeof baseLedger = {
    ...baseLedger,
    async checkout(input) {
      const checkedOut = await baseLedger.checkout(input)
      return {
        ...checkedOut,
        release() {
          released += 1
          checkedOut.release()
        },
      }
    },
  }
  const callStarted = deferred<void>()
  const neverResolves = deferred<unknown>()
  let closeCalls = 0

  const host = makeHost([harbour], {
    async openSession() {
      return {
        sessionID: "ses_abort_ignore",
        close() {
          closeCalls += 1
          return new Promise<void>(() => {})
        },
      }
    },
    async call() {
      callStarted.resolve()
      // Deliberately ignore signal and never settle.
      return neverResolves.promise
    },
  })

  const runtime = runtimeFor(host, {
    brokerReadTimeoutMs: 60_000,
    grants: [],
    autoGrants: ledger,
    sessionGet: async () => ({
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
      metadata: { decisions: { role: "source-broker" } },
    }),
  })

  const pending = handlersFor(runtime).broker_read?.run(
    { request: harbourRequest() },
    makeCall(caller.signal),
  ) as Promise<BrokerAnswerLike>

  await callStarted.promise
  caller.abort(new Error("caller gave up"))

  const answer = await pending
  assert.equal(answer.offered, true)
  assert.equal(answer.ok, false)
  assert.equal(answer.code, "UNAVAILABLE")
  assert.match(answer.message ?? "", /was aborted/)
  assert.equal(answer.message?.includes("timed out"), false, answer.message)
  assert.equal(closeCalls, 1)
  assert.equal(released, 1)
})

test("hung session.close() on normal success, error and caller abort does not hang broker_read or block autoCheckout.release", async () => {
  for (const mode of ["success", "error", "abort"] as const) {
    const baseLedger = createAutoGrantLedger({
      config: { enabled: true, consumers: ["decisions"] },
      storage: undefined,
      now: () => NOW,
    })
    let released = 0
    const ledger: typeof baseLedger = {
      ...baseLedger,
      async checkout(input) {
        const checkedOut = await baseLedger.checkout(input)
        return {
          ...checkedOut,
          release() {
            released += 1
            checkedOut.release()
          },
        }
      },
    }
    const caller = new AbortController()
    const hungClose = deferred<void>()
    let closeCalls = 0
    const host = makeHost([harbour], {
      async openSession() {
        return {
          sessionID: `ses_close_${mode}`,
          close() {
            closeCalls += 1
            return hungClose.promise
          },
        }
      },
      async call() {
        if (mode === "error") throw new Error("target boom")
        if (mode === "abort") {
          caller.abort(new Error("caller cancelled"))
          return new Promise<unknown>(() => {})
        }
        return harbourPage("work")
      },
    })

    const runtime = runtimeFor(host, {
      brokerReadTimeoutMs: TEST_TIMEOUT_MS,
      grants: [],
      autoGrants: ledger,
      sessionGet: async () => ({
        permissions: [{ action: "*", resource: "*", effect: "deny" }],
        metadata: { decisions: { role: "source-broker" } },
      }),
    })

    const answer = (await handlersFor(runtime).broker_read?.run(
      { request: harbourRequest() },
      makeCall(caller.signal),
    )) as BrokerAnswerLike

    assert.equal(answer.offered, true, mode)
    assert.equal(closeCalls, 1, mode)
    assert.equal(released, 1, mode)
    if (mode === "success") {
      assert.equal(answer.ok, true, JSON.stringify(answer))
    } else if (mode === "error") {
      assert.equal(answer.ok, false, mode)
      assert.match(answer.message ?? "", /target boom/, answer.message)
    } else {
      assert.equal(answer.ok, false, mode)
      assert.match(answer.message ?? "", /was aborted/, answer.message)
      assert.equal(answer.message?.includes("timed out"), false, answer.message)
    }

    hungClose.reject(new Error(`late close failure ${mode}`))
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
})

test("late-resolving openSession after timeout or caller abort closes session without unhandled rejections", async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  try {
    // Case 1: timeout during openSession, then openSession resolves late.
    const lateTimeoutSession = deferred<{ readonly sessionID: string; close(): Promise<void> }>()
    let timeoutCloseCalls = 0
    const timeoutHost = makeHost([harbour], {
      openSession: () => lateTimeoutSession.promise,
      async call() {
        assert.fail("call must not run after openSession times out")
      },
    })
    const timeoutAnswer = (await handlersFor(runtimeFor(timeoutHost)).broker_read?.run(
      { request: harbourRequest() },
      makeCall(),
    )) as BrokerAnswerLike
    assert.equal(timeoutAnswer.code, "UNAVAILABLE")
    assert.match(timeoutAnswer.message ?? "", /timed out/)

    lateTimeoutSession.resolve({
      sessionID: "ses_late_timeout",
      async close() {
        timeoutCloseCalls += 1
        throw new Error("late close throw")
      },
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(timeoutCloseCalls, 1)

    // Case 2: caller abort during openSession, then openSession resolves late.
    const caller = new AbortController()
    const openStarted = deferred<void>()
    const lateAbortSession = deferred<{ readonly sessionID: string; close(): Promise<void> }>()
    let abortCloseCalls = 0
    const abortHost = makeHost([harbour], {
      openSession() {
        openStarted.resolve()
        return lateAbortSession.promise
      },
      async call() {
        assert.fail("call must not run after openSession is aborted")
      },
    })
    const abortPending = handlersFor(runtimeFor(abortHost, { brokerReadTimeoutMs: 60_000 })).broker_read?.run(
      { request: harbourRequest() },
      makeCall(caller.signal),
    ) as Promise<BrokerAnswerLike>
    await openStarted.promise
    caller.abort(new Error("abort during open"))
    const abortAnswer = await abortPending
    assert.equal(abortAnswer.code, "UNAVAILABLE")
    assert.match(abortAnswer.message ?? "", /was aborted/)
    assert.equal(abortAnswer.message?.includes("timed out"), false)

    lateAbortSession.resolve({
      sessionID: "ses_late_abort",
      async close() {
        abortCloseCalls += 1
      },
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(abortCloseCalls, 1)

    // Case 3: synchronous throw inside onLateResolve does not become an unhandled rejection.
    const lateVal = deferred<string>()
    await assert.rejects(
      () =>
        raceWithReadTimeout(() => lateVal.promise, 10, "late-throw-test", {
          onLateResolve() {
            throw new Error("cleanup boom")
          },
        }),
      /UNAVAILABLE: late-throw-test timed out after 10 ms/,
    )
    lateVal.resolve("late")
    await new Promise<void>((resolve) => setImmediate(resolve))
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
})

test("exhausted remainingMs between steps skips subsequent steps and fails UNAVAILABLE", async () => {
  const budget = createReadBudget(1)
  await new Promise<void>((resolve) => setTimeout(resolve, 15))
  let openCalled = false
  let callCalled = false
  await assert.rejects(
    () =>
      raceWithReadTimeout(
        async () => {
          openCalled = true
          return "session"
        },
        budget.timeoutMs,
        "step-open",
        { deadlineMs: budget.deadlineMs },
      ),
    /UNAVAILABLE: step-open timed out after 1 ms/,
  )
  await assert.rejects(
    () =>
      raceWithReadTimeout(
        async () => {
          callCalled = true
          return "result"
        },
        budget.timeoutMs,
        "step-call",
        { deadlineMs: budget.deadlineMs },
      ),
    /UNAVAILABLE: step-call timed out after 1 ms/,
  )
  assert.equal(openCalled, false)
  assert.equal(callCalled, false)

  // Also confirm closeSessionBounded returns immediately without blocking when budget is exhausted.
  let closeCalls = 0
  await closeSessionBounded(
    {
      close() {
        closeCalls += 1
        return new Promise<void>(() => {})
      },
    },
    { deadlineMs: budget.deadlineMs },
  )
  assert.equal(closeCalls, 1)
})

test("callHost.status does not poison cache with an aborted or rejected promise", async () => {
  let rpcAttempts = 0
  const fakeContext = {
    session: {
      create: async () => ({ id: `ses_status_${rpcAttempts}` }),
      remove: async () => {},
    },
    plugin: {
      list: async () => ({
        data: [
          {
            id: harbour.manifest.plugin.name,
            source: { type: "local", path: harbour.directory },
            state: { status: "active" },
          },
        ],
      }),
    },
    rpc: () => ({
      status: async () => {
        rpcAttempts += 1
        if (rpcAttempts === 1) throw new Error("transient status failure")
        return statusFor(harbour)
      },
    }),
  } as never

  const host = callHost(fakeContext, {
    agent: "build",
    traceparent: "00-00000000000000000000000000000001-0000000000000001-01",
  })

  // First attempt fails and must be evicted from the cache.
  await assert.rejects(() => host.status({ package: harbour.package }), /transient status failure/)
  // Pre-aborted call must fail immediately without touching RPC or polluting cache.
  const preAborted = new AbortController()
  preAborted.abort(new Error("aborted"))
  await assert.rejects(() => host.status({ package: harbour.package, signal: preAborted.signal }), /was aborted/)
  assert.equal(rpcAttempts, 1)
  // Subsequent healthy attempt succeeds.
  const answer = await host.status({ package: harbour.package })
  assert.deepEqual(answer, statusFor(harbour))
  assert.equal(rpcAttempts, 2)
})

test("autoCheckout aborting during statusAliases preserves ACCOUNT_MISMATCH instead of status was aborted", async () => {
  const baseLedger = createAutoGrantLedger({
    config: { enabled: true, consumers: ["decisions"] },
    storage: undefined,
    now: () => NOW,
  })
  let statusCalls = 0
  let released = 0
  let revokeRef: (() => void) | undefined
  const ledger: typeof baseLedger = {
    ...baseLedger,
    async checkout(input) {
      const checkedOut = await baseLedger.checkout(input)
      revokeRef = () => baseLedger.abortAccount(input.target.package, input.account)
      return {
        ...checkedOut,
        release() {
          released += 1
          checkedOut.release()
        },
      }
    },
  }

  const host = makeHost([harbour], {
    async status(target) {
      statusCalls += 1
      // First two status calls belong to accountFor and liveStatus; the third is statusAliases after checkout.
      if (statusCalls === 3) {
        revokeRef?.()
        return new Promise<unknown>(() => {})
      }
      return statusFor(target)
    },
    async call() {
      assert.fail("host.call must not run after autoCheckout abort during statusAliases")
    },
  })

  const runtime = runtimeFor(host, {
    brokerReadTimeoutMs: 60_000,
    grants: [],
    autoGrants: ledger,
    sessionGet: async () => ({
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
      metadata: { decisions: { role: "source-broker" } },
    }),
  })

  const answer = (await handlersFor(runtime).broker_read?.run(
    { request: harbourRequest() },
    makeCall(),
  )) as BrokerAnswerLike

  assert.equal(answer.offered, true)
  assert.equal(answer.ok, false)
  assert.equal(answer.code, "ACCOUNT_MISMATCH", JSON.stringify(answer))
  assert.equal(answer.message?.includes("status was aborted"), false, answer.message)
  assert.equal(released, 1)
})

test("concurrent callHost.status calls with separate signals do not cancel each other", async () => {
  const controllerA = new AbortController()
  const controllerB = new AbortController()
  const callAReady = deferred<void>()
  const callBReady = deferred<void>()
  const callAReject = deferred<unknown>()
  const callBResolve = deferred<unknown>()
  let callCount = 0

  const fakeContext = {
    session: {
      create: async () => ({ id: `ses_conc_${callCount}` }),
      remove: async () => {},
    },
    plugin: {
      list: async () => ({
        data: [
          {
            id: harbour.manifest.plugin.name,
            source: { type: "local", path: harbour.directory },
            state: { status: "active" },
          },
        ],
      }),
    },
    rpc: () => ({
      status: (_envelope: unknown, options?: { readonly signal?: AbortSignal }) => {
        callCount += 1
        if (options?.signal === controllerA.signal) {
          callAReady.resolve()
          return callAReject.promise
        }
        if (options?.signal === controllerB.signal) {
          callBReady.resolve()
          return callBResolve.promise
        }
        return Promise.resolve(statusFor(harbour))
      },
    }),
  } as never

  const host = callHost(fakeContext, {
    agent: "build",
    traceparent: "00-00000000000000000000000000000001-0000000000000001-01",
  })

  const promiseA = host.status({ package: harbour.package, signal: controllerA.signal })
  const promiseB = host.status({ package: harbour.package, signal: controllerB.signal })
  await Promise.all([callAReady.promise, callBReady.promise])

  controllerA.abort(new Error("caller A cancelled"))
  callAReject.reject(new Error("caller A failed"))
  await assert.rejects(() => promiseA, /caller A failed/)

  assert.equal(controllerB.signal.aborted, false)
  callBResolve.resolve(statusFor(harbour))
  assert.deepEqual(await promiseB, statusFor(harbour))
  assert.equal(callCount, 2)
})
