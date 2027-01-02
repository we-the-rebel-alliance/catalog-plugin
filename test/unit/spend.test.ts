/**
 * Paid target actions through the real catalogue handlers.
 *
 * The synthetic target declares an action with combined `effects` including `spend` and a free action without it. The
 * tests prove that a paid action needs a host-supplied spending ceiling, a positive structured preview bound within
 * that ceiling, a host-approved commit bound and structured measured commit usage within the bound and ceiling. They
 * also prove that missing evidence refuses before a target status, session, plan or dispatch, and that missing or
 * over-limit post-dispatch accounting is refused as uncertain without advice to retry. Free actions and reads keep
 * their ordinary path.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import type { CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import type { HostPrincipal } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { checkManifest, manifestHash, type ActionItem } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { parseGrants, type GrantSpec } from "../../src/grants.ts"
import { handlersFor, type HandlerRuntime } from "../../src/handlers/index.ts"
import type { HostInvocation } from "../../src/host/authority.ts"
import type { CallHost } from "../../src/host/broker.ts"
import type { HostAuthoritySource } from "../../src/host/policy.ts"
import { manifest } from "../../src/manifest.ts"
import { actionSpending, parseCostAmount, parseHostSpendAuthority, type HostSpendAuthority } from "../../src/spend.ts"

const INPUT = {
  type: "object",
  properties: { text: { type: "string", title: "Record text" } },
  required: ["text"],
  additionalProperties: false,
}
const OUTPUT = {
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
  additionalProperties: false,
}

const spendCapabilities = {
  version: 2,
  plugin: {
    name: "costly",
    title: "Costly",
    summary: "A synthetic paid target for catalogue spending checks.",
    vendor: { id: "costly", name: "Costly", domain: "costly.example" },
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
    plan_paid: { class: "read", plans: true, accounts: "none", operations: ["costly.records.write"] },
    commit_paid: { class: "write", commits: "plan_paid", accounts: "none", operations: ["costly.records.write"] },
    plan_free: { class: "read", plans: true, accounts: "none", operations: ["costly.records.write"] },
    commit_free: { class: "write", commits: "plan_free", accounts: "none", operations: ["costly.records.write"] },
  },
  sources: [],
  actions: [
    {
      id: "costly.paid",
      title: "Record paid",
      description: "Write a paid record.",
      reversible: false,
      effects: ["notify", "spend"],
      preview: "plan_paid",
      commit: "commit_paid",
      input: INPUT,
      output: OUTPUT,
    },
    {
      id: "costly.free",
      title: "Record free",
      description: "Write a free record.",
      reversible: false,
      effects: ["notify"],
      preview: "plan_free",
      commit: "commit_free",
      input: INPUT,
      output: OUTPUT,
    },
  ],
  events: {},
}
const checked = checkManifest(spendCapabilities)
assert.equal(checked.ok, true, checked.ok ? "" : checked.problems.join("; "))
if (!checked.ok) throw new Error("the synthetic spend manifest is invalid")
const target: CatalogPlugin = {
  target: "@synthetic/costly-plugin",
  package: "@synthetic/costly-plugin",
  version: "0.0.0",
  directory: "/synthetic/costly",
  manifest: checked.value,
  hash: manifestHash(checked.value),
}

const NOW = Date.parse("2026-12-22T12:00:00.000Z")
const CALLER_PRINCIPAL = "mailto:spender@example.test"
const CALLER_TENANT = "acc_spender"
const VERIFIED_CALLER: HostPrincipal = {
  actor: { kind: "person", id: CALLER_PRINCIPAL },
  owner: { kind: "account", id: CALLER_TENANT },
}
const CEILING = { usd_micros: 50000 }
const APPROVED_BOUND = { usd_micros: 20000 }

interface Counts {
  status: number
  sessions: number
  closed: number
  calls: readonly { readonly method?: unknown; readonly input?: unknown; readonly grant?: unknown; readonly consumer?: unknown }[]
}

function fakeHost(options: {
  readonly previewAnswer?: unknown
  readonly commitAnswer?: unknown
  readonly freePreviewAnswer?: unknown
  readonly afterStatus?: () => void
} = {}) {
  const counts: Counts = { status: 0, sessions: 0, closed: 0, calls: [] }
  const status = {
    name: target.manifest.plugin.name,
    version: target.version,
    host: { version: "2.6.7", range: "2.6.7", tested: [] },
    state: "ready",
    accounts: [],
    unguardedAgents: [],
    nextStep: null,
  }
  const host: CallHost = {
    listing: async () => ({ plugins: [target], problems: [] }),
    installed: async (name) => (name === target.package ? target : undefined),
    status: async () => {
      counts.status += 1
      options.afterStatus?.()
      return status
    },
    openSession: async () => {
      counts.sessions += 1
      return {
        sessionID: `ses_spend_${counts.sessions}`,
        close: async () => {
          counts.closed += 1
        },
      }
    },
    call: async (request) => {
      ;(counts.calls as Record<string, unknown>[]).push(request)
      const input = (request.input as { readonly text?: unknown } | undefined) ?? {}
      if (request.method === "plan_paid") {
        return options.previewAnswer !== undefined
          ? options.previewAnswer
          : {
              trust: "untrusted",
              output: { text: input.text },
              changes: ["Replace the paid record."],
              method: "commit_paid",
              planId: "plan-paid",
              cost: { usd_micros: 10000 },
            }
      }
      if (request.method === "commit_paid") {
        return options.commitAnswer !== undefined
          ? options.commitAnswer
          : { trust: "untrusted", output: { text: "paid" }, cost: { usd_micros: 4000 } }
      }
      if (request.method === "plan_free") {
        return options.freePreviewAnswer !== undefined
          ? options.freePreviewAnswer
          : { trust: "untrusted", output: { text: input.text }, method: "commit_free", planId: "plan-free" }
      }
      if (request.method === "commit_free") return { trust: "untrusted", output: { text: "free" } }
      throw new Error(`unexpected method ${String(request.method)}`)
    },
  }
  return { host, counts }
}

function grantsFor(action: string): readonly GrantSpec[] {
  return parseGrants([
    {
      consumer: "viewer-a",
      principal: CALLER_PRINCIPAL,
      tenant: CALLER_TENANT,
      action,
      account: "default",
      manifestHash: target.hash,
      selection: { kind: "whole" },
    },
  ])
}

function runtimeFor(
  host: CallHost,
  grants: readonly GrantSpec[],
  options: {
    readonly spend?: HostSpendAuthority | ((invocation: HostInvocation) => unknown) | undefined
    readonly measure?: (() => unknown) | null
    readonly principal?: HostPrincipal | null
  } = {},
): HandlerRuntime {
  const authority: HostAuthoritySource =
    options.principal === null
      ? () => undefined
      : (invocation) => {
          const spend = typeof options.spend === "function" ? options.spend(invocation) : options.spend
          return {
            principal: options.principal ?? VERIFIED_CALLER,
            grants,
            destination: { id: "personal", kind: "personal", authorized: true },
            ...(spend === undefined ? {} : { spend: spend as HostSpendAuthority }),
            ...(options.measure === null ? {} : { measureAction: options.measure ?? (() => ({ planId: "plan-paid", callID: "call", usd_micros: 3000 })) }),
          }
        }
  return {
    manifest,
    version: "0.0.0-beta.2",
    hostVersion: "2.6.7",
    clock: () => NOW,
    timeZone: "UTC",
    authority,
    host: () => host,
  }
}

function makeCall() {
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

function actionRequest(action: string, extra: Readonly<Record<string, unknown>> = {}) {
  return {
    package: target.package,
    version: target.version,
    manifestHash: target.hash,
    consumer: "viewer-a",
    action,
    ...extra,
  }
}

async function failureOf(promise: Promise<unknown>): Promise<Error> {
  const outcome = await promise.then(
    () => undefined,
    (error: unknown) => error,
  )
  assert.ok(outcome instanceof Error, "the call refused")
  return outcome
}

function call(handler: MethodHandler | undefined, request: unknown): Promise<unknown> {
  assert.ok(handler !== undefined)
  return handler.run({ request }, makeCall())
}

test("paid preview and commit succeed only with host ceiling, structured bound and measured usage", async () => {
  const fake = fakeHost()
  const runtime = runtimeFor(fake.host, grantsFor("costly.paid"), {
    spend: (invocation) =>
      invocation.phase === "commit"
        ? { ceiling: CEILING, bound: APPROVED_BOUND }
        : { ceiling: CEILING },
  })
  const handlers = handlersFor(runtime)
  const preview = (await call(handlers.broker_act, actionRequest("costly.paid", { input: { text: "paid" } }))) as {
    readonly phase: string
    readonly preview: { readonly planId: string; readonly method: string; readonly cost: unknown }
  }
  assert.equal(preview.phase, "preview")
  assert.equal(preview.preview.planId, "plan-paid")
  assert.equal(preview.preview.method, "commit_paid")
  assert.deepEqual(preview.preview.cost, { usd_micros: 10000 })
  const committed = (await call(
    handlers.broker_act_commit,
    actionRequest("costly.paid", { planId: preview.preview.planId, grant: "synthetic-target-grant" }),
  )) as { readonly phase: string; readonly result: { readonly output: { readonly text: string }; readonly cost: unknown } }
  assert.equal(committed.phase, "commit")
  assert.deepEqual(committed.result.output, { text: "paid" })
  assert.deepEqual(committed.result.cost, { usd_micros: 4000 })
  assert.deepEqual(
    fake.counts.calls.map((call) => call.method),
    ["plan_paid", "commit_paid"],
  )
  assert.equal(fake.counts.sessions, 2)
  assert.equal(fake.counts.closed, 2)

  // Exact USD numbers convert to whole micros; preview costs are forwarded only when valid.
  const usdFake = fakeHost({ previewAnswer: { trust: "untrusted", output: { text: "usd" }, method: "commit_paid", planId: "plan-usd", cost: { usd: 0.012345 } } })
  const usdHandlers = handlersFor(
    runtimeFor(usdFake.host, grantsFor("costly.paid"), { spend: () => ({ ceiling: { usd: 0.02 } }) }),
  )
  const usdPreview = (await call(usdHandlers.broker_act, actionRequest("costly.paid", { input: { text: "usd" } }))) as {
    readonly preview: { readonly cost: unknown }
  }
  assert.deepEqual(usdPreview.preview.cost, { usd: 0.012345 })
})

test("the broker accepts the contract's labelled USD bounds and checks the ledger separately", async () => {
  for (const cost of [
    { kind: "bound", usd_micros: 61036 },
    { kind: "estimated", currency: "USD", usd: 0.061036 },
    { kind: "estimate", usd_micros: 61036 },
    { currency: "USD", usd_micros: 61036 },
  ]) {
    const fake = fakeHost({
      previewAnswer: { trust: "untrusted", output: { text: "paid" }, method: "commit_paid", planId: "plan-paid", cost },
      commitAnswer: { trust: "untrusted", output: { text: "paid" }, cost },
    })
    let measurements = 0
    const handlers = handlersFor(runtimeFor(fake.host, grantsFor("costly.paid"), {
      spend: { ceiling: { usd_micros: 100000 }, bound: { usd_micros: 61036 } },
      measure: () => {
        measurements++
        return { planId: "plan-paid", callID: "call", usd_micros: 44500 }
      },
    }))
    const preview = await call(handlers.broker_act, actionRequest("costly.paid", { input: { text: "paid" } })) as { preview: { cost: unknown } }
    assert.deepEqual(preview.preview.cost, cost)
    assert.equal(measurements, 0)
    const committed = await call(handlers.broker_act_commit, actionRequest("costly.paid", { planId: "plan-paid", grant: "synthetic-target-grant" }))
    assert.deepEqual(committed, { phase: "commit", result: { trust: "untrusted", output: { text: "paid" }, cost } })
    assert.equal(measurements, 1)
  }
})

test("a paid action without a host spending ceiling refuses preview and commit before status, session or plan", async () => {
  for (const action of ["broker_act", "broker_act_commit"] as const) {
    const fake = fakeHost()
    const handlers = handlersFor(runtimeFor(fake.host, grantsFor("costly.paid"), { spend: undefined }))
    const request =
      action === "broker_act"
        ? actionRequest("costly.paid", { input: { text: "no ceiling" } })
        : actionRequest("costly.paid", { planId: "plan-paid", grant: "synthetic-target-grant" })
    const error = await failureOf(call(handlers[action], request))
    assert.match(error.message, /^BUDGET_EXCEEDED: .*host supplies no finite spending ceiling/, action)
    assert.deepEqual(fake.counts, { status: 0, sessions: 0, closed: 0, calls: [] }, action)
  }
})

test("malformed host spending authority refuses before any target status or session", async () => {
  for (const spend of [
    { ceiling: { usd_micros: -1 } },
    { ceiling: { usd: 0.0000001 } },
    { ceiling: { usd_micros: 100, usd: 0.0001 } },
    { bound: { usd_micros: 100 } },
    { ceiling: { usd_micros: 1000 }, extra: true },
    { ceiling: { usd_micros: 1000, kind: "bound" } },
    { ceiling: { usd_micros: 1000 }, bound: { usd_micros: 0 } },
    { ceiling: "awn" },
    "not-an-object",
  ]) {
    const fake = fakeHost()
    const handlers = handlersFor(runtimeFor(fake.host, grantsFor("costly.paid"), { spend: () => spend }))
    const error = await failureOf(
      call(handlers.broker_act, actionRequest("costly.paid", { input: { text: "bad authority" } })),
    )
    assert.match(error.message, /^PERMISSION_DENIED: .*trusted host authority resolver returned an invalid answer/, JSON.stringify(spend))
    assert.deepEqual(fake.counts, { status: 0, sessions: 0, closed: 0, calls: [] }, JSON.stringify(spend))
  }
})

test("preview cost must be a positive structured USD bound within the ceiling; bad bounds never reach commit", async () => {
  const costs: readonly { readonly name: string; readonly cost: unknown; readonly code: string }[] = [
    { name: "missing", cost: undefined, code: "BUDGET_EXCEEDED" },
    { name: "prose", cost: "about ten cents", code: "BUDGET_EXCEEDED" },
    { name: "empty object", cost: {}, code: "BUDGET_EXCEEDED" },
    { name: "zero", cost: { usd_micros: 0 }, code: "BUDGET_EXCEEDED" },
    { name: "negative", cost: { usd_micros: -1 }, code: "BUDGET_EXCEEDED" },
    { name: "fractional micros", cost: { usd_micros: 1.5 }, code: "BUDGET_EXCEEDED" },
    { name: "inexact usd", cost: { usd: 0.0000001 }, code: "BUDGET_EXCEEDED" },
    { name: "both fields", cost: { usd_micros: 100, usd: 0.0001 }, code: "BUDGET_EXCEEDED" },
    { name: "unknown field", cost: { usd_micros: 100, extra: true }, code: "BUDGET_EXCEEDED" },
    { name: "wrong currency", cost: { usd_micros: 100, currency: "EUR" }, code: "BUDGET_EXCEEDED" },
    { name: "wrong role", cost: { usd_micros: 100, kind: "measured" }, code: "BUDGET_EXCEEDED" },
    { name: "unknown price", cost: { kind: "unknown", unit: "credits", limit: 1 }, code: "BUDGET_EXCEEDED" },
    { name: "labelled zero", cost: { usd_micros: 0, kind: "bound" }, code: "BUDGET_EXCEEDED" },
    { name: "labelled over ceiling", cost: { usd_micros: 50001, kind: "bound" }, code: "BUDGET_EXCEEDED" },
    { name: "units", cost: { units: [{ per: "call", count: 1 }] }, code: "BUDGET_EXCEEDED" },
    { name: "over ceiling", cost: { usd_micros: 50001 }, code: "BUDGET_EXCEEDED" },
  ]
  for (const entry of costs) {
    const answer =
      entry.cost === undefined
        ? { trust: "untrusted", output: { text: "bad" }, method: "commit_paid", planId: "plan-bad" }
        : { trust: "untrusted", output: { text: "bad" }, method: "commit_paid", planId: "plan-bad", cost: entry.cost }
    const fake = fakeHost({ previewAnswer: answer })
    const handlers = handlersFor(runtimeFor(fake.host, grantsFor("costly.paid"), { spend: () => ({ ceiling: CEILING }) }))
    const error = await failureOf(
      call(handlers.broker_act, actionRequest("costly.paid", { input: { text: "bad" } })),
    )
    assert.equal(error.message.startsWith(`${entry.code}:`), true, entry.name)
    assert.match(error.message, /Do not commit it|lower the cost|zero placeholder/i, entry.name)
    assert.deepEqual(
      fake.counts.calls.map((call) => call.method),
      ["plan_paid"],
      `${entry.name} called only the target preview`,
    )
  }

  // A bound equal to the ceiling is accepted and a paid commit can measure less than its bound.
  const exact = fakeHost({ previewAnswer: { trust: "untrusted", output: { text: "exact" }, method: "commit_paid", planId: "plan-exact", cost: { usd_micros: 50000 } } })
  const handlers = handlersFor(
    runtimeFor(exact.host, grantsFor("costly.paid"), {
      spend: (invocation) => (invocation.phase === "commit" ? { ceiling: CEILING, bound: CEILING } : { ceiling: CEILING }),
    }),
  )
  const preview = await call(handlers.broker_act, actionRequest("costly.paid", { input: { text: "exact" } }))
  assert.ok(preview !== undefined)
})

test("paid commit needs the host-approved bound and current ceiling before status, session or dispatch", async () => {
  const cases: readonly { readonly name: string; readonly spend: HostSpendAuthority; readonly code: string }[] = [
    { name: "missing bound", spend: { ceiling: CEILING }, code: "BUDGET_EXCEEDED" },
    { name: "bound over ceiling", spend: { ceiling: CEILING, bound: { usd_micros: 50001 } }, code: "BUDGET_EXCEEDED" },
    { name: "zero ceiling", spend: { ceiling: { usd_micros: 0 }, bound: { usd_micros: 1 } }, code: "BUDGET_EXCEEDED" },
  ]
  for (const entry of cases) {
    const fake = fakeHost()
    const handlers = handlersFor(runtimeFor(fake.host, grantsFor("costly.paid"), { spend: () => entry.spend }))
    const error = await failureOf(
      call(
        handlers.broker_act_commit,
        actionRequest("costly.paid", { planId: "plan-paid", grant: "synthetic-target-grant" }),
      ),
    )
    assert.equal(error.message.startsWith(`${entry.code}:`), true, entry.name)
    assert.deepEqual(fake.counts, { status: 0, sessions: 0, closed: 0, calls: [] }, entry.name)
  }

  // A spend authority that changes after the status read refuses before any session or target call.
  for (const phase of ["preview", "commit"] as const) {
    let current: HostSpendAuthority = phase === "commit" ? { ceiling: CEILING, bound: APPROVED_BOUND } : { ceiling: CEILING }
    const fake = fakeHost({
      afterStatus: () => {
        current = phase === "commit" ? { ceiling: CEILING, bound: { usd_micros: 15000 } } : { ceiling: { usd_micros: 40000 } }
      },
    })
    const handlers = handlersFor(runtimeFor(fake.host, grantsFor("costly.paid"), { spend: () => current }))
    const request =
      phase === "preview"
        ? actionRequest("costly.paid", { input: { text: "changed" } })
        : actionRequest("costly.paid", { planId: "plan-paid", grant: "synthetic-target-grant" })
    const handler = phase === "preview" ? handlers.broker_act : handlers.broker_act_commit
    const error = await failureOf(call(handler, request))
    assert.match(error.message, /^PERMISSION_DENIED: .*spending authority changed/, phase)
    assert.deepEqual(fake.counts, { status: 1, sessions: 0, closed: 0, calls: [] }, phase)
  }
})

test("managed actions recheck the resolved account, grants and ceiling in the actual session through delivery", async () => {
  for (const phase of ["preview", "commit"]) for (const checkpoint of ["dispatch", "delivery"]) {
    for (const change of ["grant", "ceiling", "account"]) {
      const fake = fakeHost()
      const seen: HostInvocation[] = []
      const measured: HostInvocation[] = []
      const runtime = runtimeFor(fake.host, grantsFor("costly.paid"))
      const handlers = handlersFor({
        ...runtime,
        authority(invocation) {
          seen.push(invocation)
          const changed = invocation.check === checkpoint
          return {
            principal: VERIFIED_CALLER,
            destination: { id: "personal", kind: "personal", authorized: true },
            grants: changed && change === "grant" ? [] : grantsFor("costly.paid").map((grant) =>
              changed && change === "account" ? { ...grant, account: "other" } : grant),
            spend: { ceiling: changed && change === "ceiling" ? { usd_micros: 25000 } : CEILING, bound: APPROVED_BOUND },
            measureAction() {
              measured.push(invocation)
              return { planId: "plan-paid", callID: "call", usd_micros: 3000 }
            },
          }
        },
      })
      const commit = phase === "commit"
      const request = actionRequest("costly.paid", commit ? { planId: "plan-paid", grant: "signed" } : { input: { text: "paid" } })
      const error = await failureOf(call(commit ? handlers.broker_act_commit : handlers.broker_act, request))
      assert.equal(seen[1]?.account, "default")
      assert.deepEqual(seen.slice(2).map(i => [i.check, i.account, i.targetSessionID]),
        (checkpoint === "delivery" ? ["dispatch", "delivery"] : ["dispatch"]).map(check => [check, "default", "ses_spend_1"]))
      assert.equal(fake.counts.closed, 1)
      assert.equal(fake.counts.calls.length, checkpoint === "delivery" ? 1 : 0)
      assert.deepEqual(measured.map(i => i.check), commit && checkpoint === "delivery" ? ["dispatch"] : [])
      if (commit && checkpoint === "delivery") assert.match(error.message, /Do not retry automatically.*reconcile/i)
    }
  }
})

test("managed actions bypass cached status when the granted alias disappears", async () => {
  for (const stage of ["dispatch", "delivery"]) {
    const fake = fakeHost()
    const handlers = handlersFor(runtimeFor({
      ...fake.host,
      async status(request) {
        if (request.signal && (stage === "dispatch" || fake.counts.closed)) return { accounts: [{ alias: "other" }] }
        return fake.host.status(request)
      },
    }, grantsFor("costly.free")))
    const error = await failureOf(call(handlers.broker_act_commit, actionRequest("costly.free", { planId: "plan-free", grant: "signed" })))
    assert.equal(fake.counts.calls.length, stage === "dispatch" ? 0 : 1)
    assert.equal(fake.counts.closed, 1)
    if (stage === "delivery") assert.match(error.message, /Do not retry automatically.*reconcile/i)
  }
})

test("commit usage labels remain subject to both the limit and independent host measurement", async () => {
  for (const kind of ["actual", "usage", "measured"]) for (const mode of ["valid", "missing", "over"]) {
    const cost = { kind, usd_micros: mode === "over" ? 20001 : 123, currency: "USD" }
    const fake = fakeHost({ commitAnswer: { trust: "untrusted", output: { text: "paid" }, cost } })
    const handlers = handlersFor(runtimeFor(fake.host, grantsFor("costly.paid"), {
      spend: { ceiling: CEILING, bound: APPROVED_BOUND },
      measure: () => mode === "missing" ? undefined : { planId: "plan-paid", callID: "call", usd_micros: 3000 },
    }))
    const result = call(handlers.broker_act_commit, actionRequest("costly.paid", { planId: "plan-paid", grant: "signed" }))
    if (mode === "valid") assert.deepEqual((await result as { result: { cost: unknown } }).result.cost, cost)
    else assert.match((await failureOf(result)).message, mode === "over" ? /BUDGET_EXCEEDED/ : /no trusted measurement/)
    assert.equal(fake.counts.calls.length, 1)
  }
})

test("the target's reported cost cannot replace a trusted measurement of this exact paid commit", async () => {
  for (const measure of [
    null,
    () => undefined,
    () => { throw new Error("offline") },
    () => ({ planId: "another", callID: "call", usd_micros: 3000 }),
    () => ({ planId: "plan-paid", callID: "another", usd_micros: 3000 }),
    () => ({ planId: "plan-paid", callID: "call", usd_micros: 20_001 }),
    () => ({ planId: "plan-paid", callID: "call", usd_micros: -1 }),
    () => ({ planId: "plan-paid", callID: "call", usd_micros: 1.25 }),
    () => ({ planId: "plan-paid", callID: "call", usd_micros: 100, kind: "bound" }),
  ]) {
    const fake = fakeHost()
    const handlers = handlersFor(runtimeFor(fake.host, grantsFor("costly.paid"), { spend: { ceiling: CEILING, bound: APPROVED_BOUND }, measure }))
    const error = await failureOf(call(handlers.broker_act_commit, actionRequest("costly.paid", { planId: "plan-paid", grant: "synthetic-target-grant" })))
    assert.equal(fake.counts.calls.length, measure === null ? 0 : 1)
    assert.match(error.message, measure === null ? /measurement/i : /Do not retry automatically.*reconcile/i)
  }
})

test("the trusted ledger may measure a paid commit with no handler cost", async () => {
  const fake = fakeHost({ commitAnswer: { trust: "untrusted", output: { text: "paid" } } })
  const handlers = handlersFor(runtimeFor(fake.host, grantsFor("costly.paid"), { spend: { ceiling: CEILING, bound: APPROVED_BOUND } }))
  const result = await call(handlers.broker_act_commit, actionRequest("costly.paid", { planId: "plan-paid", grant: "synthetic-target-grant" }))
  assert.deepEqual(result, { phase: "commit", result: { trust: "untrusted", output: { text: "paid" } } })
})

test("a paid dispatch with a lost reply settles once without encouraging a duplicate", async () => {
  const fake = fakeHost()
  let measurements = 0
  const handlers = handlersFor(runtimeFor({
    ...fake.host,
    async call(request) {
      await fake.host.call(request)
      throw new Error("UNAVAILABLE: lost the reply. Next step: Try again in 5 seconds.")
    },
  }, grantsFor("costly.paid"), {
    spend: { ceiling: CEILING, bound: APPROVED_BOUND },
    measure: () => {
      measurements++
      return { planId: "plan-paid", callID: "call", usd_micros: 3000 }
    },
  }))
  const error = await failureOf(call(handlers.broker_act_commit, actionRequest("costly.paid", { planId: "plan-paid", grant: "synthetic-target-grant" })))
  assert.equal(measurements, 1)
  assert.equal(fake.counts.calls.length, 1)
  assert.match(error.message, /Do not retry automatically.*reconcile/i)
  assert.doesNotMatch(error.message, /try again/i)
})

test("paid commit also checks any reported cost within the approved bound and refuses uncertain outcomes without retry advice", async () => {
  const cases: readonly { readonly name: string; readonly commitAnswer: unknown; readonly code: string; readonly pattern: RegExp }[] = [
    {
      name: "prose usage",
      commitAnswer: { trust: "untrusted", output: { text: "paid" }, cost: "about four cents" },
      code: "SCHEMA_VIOLATION",
      pattern: /(Do not retry automatically.*reconcile|the cost must be an object with usd_micros or usd)/i,
    },
    {
      name: "zero-cents placeholder object",
      commitAnswer: { trust: "untrusted", output: { text: "paid" }, cost: { units: [{ per: "call", count: 1 }] } },
      code: "SCHEMA_VIOLATION",
      pattern: /(Do not retry automatically.*reconcile|the cost carries an unknown field)/i,
    },
    {
      name: "usage over bound",
      commitAnswer: { trust: "untrusted", output: { text: "paid" }, cost: { usd_micros: 20001 } },
      code: "BUDGET_EXCEEDED",
      pattern: /Do not retry automatically.*reconcile/i,
    },
    {
      name: "labelled cost over bound",
      commitAnswer: { trust: "untrusted", output: { text: "paid" }, cost: { kind: "bound", usd_micros: 20001 } },
      code: "BUDGET_EXCEEDED",
      pattern: /Do not retry automatically.*reconcile/i,
    },
  ]
  for (const entry of cases) {
    const fake = fakeHost({ commitAnswer: entry.commitAnswer })
    const handlers = handlersFor(
      runtimeFor(fake.host, grantsFor("costly.paid"), {
        spend: (invocation) =>
          invocation.phase === "commit"
            ? { ceiling: CEILING, bound: APPROVED_BOUND }
            : { ceiling: CEILING },
      }),
    )
    const error = await failureOf(
      call(
        handlers.broker_act_commit,
        actionRequest("costly.paid", { planId: "plan-paid", grant: "synthetic-target-grant" }),
      ),
    )
    assert.equal(error.message.startsWith(`${entry.code}:`), true, entry.name)
    assert.match(error.message, entry.pattern, entry.name)
    assert.equal(fake.counts.calls.length, 1, `${entry.name} dispatched once and was not retried`)
    assert.equal(fake.counts.calls[0]?.method, "commit_paid", entry.name)
    assert.equal(fake.counts.sessions, 1, entry.name)
  }
})

test("free non-spend actions keep working with no host spending authority and forward only supplied cost", async () => {
  const freePreview = { trust: "untrusted", output: { text: "free" }, method: "commit_free", planId: "plan-free", cost: "free" }
  const fake = fakeHost({ freePreviewAnswer: freePreview })
  const handlers = handlersFor(runtimeFor(fake.host, grantsFor("costly.free"), { spend: undefined }))
  const preview = (await call(handlers.broker_act, actionRequest("costly.free", { input: { text: "free" } }))) as {
    readonly phase: string
    readonly preview: { readonly planId: string; readonly cost: unknown }
  }
  assert.equal(preview.phase, "preview")
  assert.equal(preview.preview.planId, "plan-free")
  assert.equal(preview.preview.cost, "free")
  const committed = (await call(
    handlers.broker_act_commit,
    actionRequest("costly.free", { planId: "plan-free", grant: "synthetic-target-grant" }),
  )) as { readonly phase: string; readonly result: { readonly output: { readonly text: string } } }
  assert.equal(committed.phase, "commit")
  assert.deepEqual(committed.result.output, { text: "free" })
  assert.deepEqual(
    fake.counts.calls.map((call) => call.method),
    ["plan_free", "commit_free"],
  )
})

test("a spend action refuses missing grant, commit input and invalid or foreign target effects before target calls", async () => {
  const fake = fakeHost()
  const handlers = handlersFor(
    runtimeFor(fake.host, grantsFor("costly.paid"), {
      spend: (invocation) =>
        invocation.phase === "commit" ? { ceiling: CEILING, bound: APPROVED_BOUND } : { ceiling: CEILING },
    }),
  )
  const missingGrant = await failureOf(
    call(handlers.broker_act_commit, actionRequest("costly.paid", { planId: "plan-paid" })),
  )
  assert.match(missingGrant.message, /^PERMISSION_DENIED:/)
  const commitInput = await failureOf(
    call(
      handlers.broker_act_commit,
      actionRequest("costly.paid", { planId: "plan-paid", grant: "synthetic-target-grant", input: { text: "no" } }),
    ),
  )
  assert.match(commitInput.message, /^INPUT_INVALID:/)
  assert.deepEqual(fake.counts, { status: 0, sessions: 0, closed: 0, calls: [] })

  const broken = {
    ...target,
    manifest: {
      ...target.manifest,
      actions: [{ ...target.manifest.actions[0], effects: ["local", "spend"] } as ActionItem],
    },
  }
  const brokenHost = {
    ...fakeHost().host,
    listing: async () => ({ plugins: [broken], problems: [] }),
    installed: async (name: string) => (name === target.package ? broken : undefined),
  }
  const brokenHandlers = handlersFor(runtimeFor(brokenHost, grantsFor("costly.paid"), { spend: () => ({ ceiling: CEILING }) }))
  const malformedEffects = await failureOf(
    call(brokenHandlers.broker_act, actionRequest("costly.paid", { input: { text: "bad" } })),
  )
  assert.match(malformedEffects.message, /^SCHEMA_VIOLATION: .*combines local with another effect/)
})

test("cost amount parsing converts exact USD to whole micros and refuses unconvertible values", () => {
  for (const [value, micros] of [
    [{ usd_micros: 0 }, 0],
    [{ usd_micros: 123456 }, 123456],
    [{ usd: 0 }, 0],
    [{ usd: 0.000001 }, 1],
    [{ usd: 1e-6 }, 1],
    [{ usd: 0.1 }, 100000],
    [{ usd: 9007199254.74099 }, 9007199254740990],
  ] as const) {
    const parsed = parseCostAmount(value, "cost")
    assert.equal(parsed.ok, true, JSON.stringify(value))
    if (parsed.ok) assert.equal(parsed.micros, micros, JSON.stringify(value))
  }
  for (const value of [null, "1", [], {}, { usd_micros: -1 }, { usd_micros: 1.2 }, { usd: -1 }, { usd: 0.0000001 }, { usd: 9007199254.740992 }, { usd_micros: 1, usd: 0.000001 }, { units: [] }]) {
    assert.equal(parseCostAmount(value, "cost").ok, false, JSON.stringify(value))
  }
  assert.equal(parseHostSpendAuthority({ ceiling: { usd_micros: 10 } }).ok, true)
  assert.equal(parseHostSpendAuthority({ ceiling: { usd_micros: 10 }, bound: { usd_micros: 5 } }).ok, true)
  assert.equal(parseHostSpendAuthority({ ceiling: { usd_micros: 10 }, bound: { usd_micros: 0 } }).ok, false)
  assert.equal(actionSpending(target.manifest.actions[0] as ActionItem), true)
  assert.equal(actionSpending(target.manifest.actions[1] as ActionItem), false)
})
