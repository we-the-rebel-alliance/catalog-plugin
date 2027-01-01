/**
 * Direct tests for the programmatic Catalogue conformance fixture.
 *
 * They prove the trusted fixture identity, the immutable reference captured before an injected public factory runs, a
 * separately loaded public factory module graph, opt-in newer-kit controls, exact positive inputs for all five
 * Catalogue methods, the deterministic permission-ask answer, the fail-closed network adapter and the one declared
 * target effect. No generic conformance worker, network, host, model or real provider is involved.
 */
import assert from "node:assert/strict"
import { cpSync, copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  isTrustedSyntheticFixture,
  syntheticProviderFixture,
  type SyntheticAsk,
  type SyntheticEffectInput,
  type SyntheticFetchRequest,
  type SyntheticProviderContext,
  type SyntheticProviderFixture,
  type SyntheticProviderFixtureSpec,
} from "@we-the-rebel-alliance/plugin-contract/conformance"
import { manifest } from "../../src/manifest.ts"
import {
  CATALOG_FIXTURE_EXPECTED_EFFECTS,
  CATALOG_FIXTURE_INPUTS,
  CATALOG_FIXTURE_NOTE_TEXT,
  CATALOG_FIXTURE_REQUEST_PAYLOADS,
  CATALOG_FIXTURE_TARGET,
  CATALOG_FIXTURE_TARGET_HASH,
  FIXTURE_REFERENCE,
  catalogAnswerAsk,
  catalogFixtureFetch,
  catalogSyntheticFixture,
  createFixture,
  createFixtureState,
} from "../conformance/synthetic-fixture.ts"

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const exposedReference = () => ({
  plugin: FIXTURE_REFERENCE.plugin,
  accounts: FIXTURE_REFERENCE.accounts,
  state: FIXTURE_REFERENCE.state,
  inputs: FIXTURE_REFERENCE.inputs,
  expectedEffects: FIXTURE_REFERENCE.expectedEffects,
})
const fieldsOf = (fixture: SyntheticProviderFixture) => ({
  plugin: fixture.plugin,
  accounts: fixture.accounts,
  state: fixture.state,
  inputs: fixture.inputs,
  expectedEffects: fixture.expectedEffects,
})

const contextFor = (state: Record<string, unknown>, effects: SyntheticEffectInput[]): SyntheticProviderContext => ({
  state,
  credentials: {},
  recordEffect(input) {
    effects.push(input)
  },
})
const fetchOf = (overrides: Partial<SyntheticFetchRequest> = {}): SyntheticFetchRequest => ({
  url: "https://provider.synthetic.example/v1/items",
  method: "GET",
  headers: {},
  body: "",
  json: null,
  ...overrides,
})

test("the programmatic Catalogue fixture is trusted, complete for all five methods and independently specified", () => {
  const fixture = catalogSyntheticFixture
  assert.equal(isTrustedSyntheticFixture(fixture), true)
  assert.equal(isTrustedSyntheticFixture({ ...fixture }), false)
  assert.equal(fixture.kind, "synthetic-provider-fixture")
  assert.equal(fixture.plugin, manifest.plugin.name)
  assert.equal(fixture.plugin, "catalog")
  assert.deepEqual(fixture.accounts, [])
  assert.equal(Object.hasOwn(manifest, "accounts"), false)
  assert.deepEqual(fixture.state, createFixtureState())
  assert.deepEqual(fixture.state, {
    notes: { work: [], personal: [] },
    events: {
      work: [
        { id: "work-note-1", occurred_at: "2026-11-18T10:00:00.000Z", title: "Work note one", text: "First synthetic work note." },
        { id: "work-note-2", occurred_at: "2026-11-18T11:00:00.000Z", title: "Work note two", text: "Second synthetic work note." },
        { id: "work-note-3", occurred_at: "2026-11-19T10:00:00.000Z", title: "Work note three", text: "Third synthetic work note." },
      ],
      personal: [
        { id: "personal-note-1", occurred_at: "2026-11-18T10:15:00.000Z", title: "Personal note one", text: "First synthetic personal note." },
        { id: "personal-note-2", occurred_at: "2026-11-18T11:15:00.000Z", title: "Personal note two", text: "Second synthetic personal note." },
      ],
    },
  })
  assert.deepEqual(Object.keys(fixture.inputs).sort(), Object.keys(manifest.methods).sort())
  assert.deepEqual(Object.keys(fixture.inputs).sort(), ["broker_act", "broker_act_commit", "broker_read", "list", "status"])
  assert.deepEqual(fixture.inputs["status"], {})
  assert.deepEqual(fixture.inputs["list"], {})
  assert.deepEqual(fixture.inputs["broker_read"], { request: CATALOG_FIXTURE_REQUEST_PAYLOADS.read })
  assert.deepEqual(fixture.inputs["broker_act"], { request: CATALOG_FIXTURE_REQUEST_PAYLOADS.preview })
  assert.deepEqual(fixture.inputs["broker_act_commit"], { request: CATALOG_FIXTURE_REQUEST_PAYLOADS.commit })
  const read = CATALOG_FIXTURE_REQUEST_PAYLOADS.read
  assert.equal(read["package"], CATALOG_FIXTURE_TARGET.package)
  assert.equal(read["manifestHash"], CATALOG_FIXTURE_TARGET_HASH)
  assert.equal(read["source"], CATALOG_FIXTURE_TARGET.source)
  assert.match(String(read["cacheKey"]), /^sha256:[0-9a-f]{64}$/u)
  assert.equal(CATALOG_FIXTURE_REQUEST_PAYLOADS.preview["input"].text, CATALOG_FIXTURE_NOTE_TEXT)
  assert.equal(CATALOG_FIXTURE_REQUEST_PAYLOADS.commit["planId"], "plan_fixture_note")
  assert.match(String(CATALOG_FIXTURE_REQUEST_PAYLOADS.commit["grant"]), /^synthetic-/u)
  assert.deepEqual(Object.keys(fixture.expectedEffects).sort(), ["broker_act_commit"])
  const expected = CATALOG_FIXTURE_EXPECTED_EFFECTS.broker_act_commit
  assert.equal(expected.operation, "synth.note.write")
  assert.equal(expected.account, "default")
  assert.equal(expected.target, "work")
  assert.deepEqual(expected.state, { path: ["notes", "work"], before: [], after: [CATALOG_FIXTURE_NOTE_TEXT] })
  assert.deepEqual(fixture.expectedEffects, CATALOG_FIXTURE_EXPECTED_EFFECTS)
  assert.deepEqual(fixture.inputs, CATALOG_FIXTURE_INPUTS)
  for (const value of [fixture, fixture.state, fixture.inputs, fixture.expectedEffects, fixture.accounts]) assert.equal(Object.isFrozen(value), true)
})

test("captures the immutable reference before invoking the factory and compares the trusted result", () => {
  const before = clone(exposedReference())
  assert.equal(Object.isFrozen(FIXTURE_REFERENCE), true)
  assert.equal(Object.isFrozen(FIXTURE_REFERENCE.state), true)
  assert.equal(Object.isFrozen(FIXTURE_REFERENCE.inputs), true)
  assert.equal(Object.isFrozen(FIXTURE_REFERENCE.expectedEffects), true)
  let calls = 0
  let seen: Record<string, unknown> | undefined
  const fixture = createFixture((spec) => {
    calls += 1
    assert.deepEqual(FIXTURE_REFERENCE, before)
    const { answerAsk, fetch, ...rest } = spec as SyntheticProviderFixtureSpec & Record<string, unknown>
    seen = clone({ ...rest, answerAsk: typeof answerAsk, fetch: typeof fetch })
    return syntheticProviderFixture(spec)
  })
  assert.equal(calls, 1)
  assert.deepEqual(FIXTURE_REFERENCE, before)
  assert.deepEqual(seen, {
    plugin: "catalog",
    accounts: [],
    state: before.state,
    inputs: before.inputs,
    expectedEffects: before.expectedEffects,
    answerAsk: "function",
    fetch: "function",
  })
  assert.equal(isTrustedSyntheticFixture(fixture), true)
  assert.deepEqual(fieldsOf(fixture), before)
  assert.notEqual(fixture, catalogSyntheticFixture)
  assert.deepEqual(fieldsOf(createFixture()), before)
})

test("a separately loaded public factory keeps its own trust identity and wrong factory results are refused", async () => {
  const directory = mkdtempSync(join(tmpdir(), "catalog-236-factory-"))
  try {
    const source = fileURLToPath(import.meta.resolve("@we-the-rebel-alliance/plugin-contract/conformance"))
    copyFileSync(source, join(directory, "conformance.js"))
    cpSync(join(dirname(source), "chunks"), join(directory, "chunks"), { recursive: true })
    const separate = (await import(pathToFileURL(join(directory, "conformance.js")).href)) as {
      readonly syntheticProviderFixture: (spec: SyntheticProviderFixtureSpec) => SyntheticProviderFixture
      readonly isTrustedSyntheticFixture: (value: unknown) => boolean
    }
    assert.notEqual(separate.syntheticProviderFixture, syntheticProviderFixture)
    const fixture = createFixture(separate.syntheticProviderFixture)
    assert.equal(fixture.plugin, "catalog")
    assert.deepEqual(fieldsOf(fixture), exposedReference())
    assert.equal(separate.isTrustedSyntheticFixture(fixture), true)
    assert.equal(isTrustedSyntheticFixture(fixture), false)
    const own = createFixture()
    assert.equal(isTrustedSyntheticFixture(own), true)
    assert.equal(separate.isTrustedSyntheticFixture(own), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }

  const baseline = exposedReference()
  const wrong: readonly { readonly label: string; readonly factory: (spec: SyntheticProviderFixtureSpec) => SyntheticProviderFixture }[] = [
    { label: "plain object", factory: () => ({ kind: "synthetic-provider-fixture", ...baseline }) as unknown as SyntheticProviderFixture },
    { label: "wrong plugin", factory: (spec) => syntheticProviderFixture({ ...spec, plugin: "other" }) },
    { label: "widened accounts", factory: (spec) => syntheticProviderFixture({ ...spec, accounts: [{ alias: "extra" }] }) },
    { label: "changed state", factory: (spec) => syntheticProviderFixture({ ...spec, state: { notes: {}, events: {} } }) },
    {
      label: "changed inputs",
      factory: (spec) => syntheticProviderFixture({ ...spec, inputs: { ...spec.inputs, status: { extra: true } } }),
    },
    {
      label: "changed expected effects",
      factory: (spec) => {
        const effect = spec.expectedEffects?.broker_act_commit ?? CATALOG_FIXTURE_EXPECTED_EFFECTS.broker_act_commit
        return syntheticProviderFixture({
          ...spec,
          expectedEffects: { broker_act_commit: { ...effect, account: "work" } },
        })
      },
    },
  ]
  for (const item of wrong) assert.throws(() => createFixture(item.factory as never), /SYNTHETIC_FIXTURE_INVALID/u, item.label)
  assert.throws(
    () =>
      createFixture((spec) => {
        ;(spec.state as { notes: { work: string[] } }).notes.work.push("mutated")
        return syntheticProviderFixture(spec)
      }),
    /SYNTHETIC_FIXTURE_INVALID/u,
  )
  assert.deepEqual(FIXTURE_REFERENCE, baseline)
})

test("keeps newer-kit options and controlled status inputs opt-in and rejects malformed controls", () => {
  const options = { brokerReadTimeoutMs: 1234 }
  const mcpStatus = { "catalog-fixture": { status: "connected" as const } }
  let captured: Record<string, unknown> | undefined
  const fixture = createFixture({ options, mcpStatus }, (spec) => {
    captured = spec as unknown as Record<string, unknown>
    assert.equal(Object.isFrozen((spec as unknown as { options: unknown }).options), true)
    return syntheticProviderFixture(spec as SyntheticProviderFixtureSpec)
  })
  assert.equal(isTrustedSyntheticFixture(fixture), true)
  const capturedRecord = captured ?? {}
  assert.deepEqual(capturedRecord["options"], options)
  assert.deepEqual(capturedRecord["mcpStatus"], mcpStatus)
  options.brokerReadTimeoutMs = 9
  const capturedOptions = capturedRecord["options"] as { readonly brokerReadTimeoutMs: number } | undefined
  assert.equal(capturedOptions?.brokerReadTimeoutMs, 1234)
  let second: Record<string, unknown> | undefined
  createFixture(
    ((spec: SyntheticProviderFixtureSpec) => {
      second = spec as unknown as Record<string, unknown>
      return syntheticProviderFixture(spec)
    }) as (spec: SyntheticProviderFixtureSpec) => SyntheticProviderFixture,
    { options: { brokerReadTimeoutMs: 50 }, mcpStatus: { "catalog-fixture": { status: "needs_auth", error: "Synthetic sign-in required" } } },
  )
  assert.deepEqual(second?.["options"], { brokerReadTimeoutMs: 50 })
  assert.deepEqual(second?.["mcpStatus"], { "catalog-fixture": { status: "needs_auth", error: "Synthetic sign-in required" } })
  let plainSpec: Record<string, unknown> | undefined
  createFixture((spec) => {
    plainSpec = spec as unknown as Record<string, unknown>
    return syntheticProviderFixture(spec)
  })
  assert.equal(Object.hasOwn(plainSpec ?? {}, "options"), false)
  assert.equal(Object.hasOwn(plainSpec ?? {}, "mcpStatus"), false)

  const invalidControls: readonly { readonly label: string; readonly make: () => unknown }[] = [
    { label: "null controls", make: () => createFixture(null as never) },
    { label: "array controls", make: () => createFixture([] as never) },
    { label: "unknown control key", make: () => createFixture({ permission: { allow: "*" } } as never) },
    { label: "null options", make: () => createFixture({ options: null as never }) },
    { label: "array options", make: () => createFixture({ options: [] as never }) },
    { label: "access option", make: () => createFixture({ options: { access: "all" } }) },
    { label: "accounts option", make: () => createFixture({ options: { accounts: {} } }) },
    { label: "allowUntestedHost option", make: () => createFixture({ options: { allowUntestedHost: true } }) },
    { label: "execution option", make: () => createFixture({ options: { execution: {} } }) },
    { label: "nested reserved option", make: () => createFixture({ options: { nested: { access: "all" } } }) },
    { label: "constructor option", make: () => createFixture({ options: { constructor: "x" } }) },
    { label: "null mcpStatus", make: () => createFixture({ mcpStatus: null as never }) },
    { label: "array mcpStatus", make: () => createFixture({ mcpStatus: [] as never }) },
    { label: "invalid mcp status", make: () => createFixture({ mcpStatus: { "catalog-work": { status: "broken" } } as never }) },
    { label: "failed status without error", make: () => createFixture({ mcpStatus: { "catalog-work": { status: "failed" } } as never }) },
    { label: "failed status with extra field", make: () => createFixture({ mcpStatus: { "catalog-work": { status: "failed", error: "synthetic", extra: true } } as never }) },
    { label: "connected status with extra field", make: () => createFixture({ mcpStatus: { "catalog-work": { status: "connected", error: "synthetic" } } as never }) },
  ]
  for (const item of invalidControls) assert.throws(() => item.make(), /SYNTHETIC_FIXTURE_INVALID/u, item.label)
})

test("answers only catalog.broker_act_commit asks deterministically and rejects malformed asks", () => {
  assert.equal(catalogAnswerAsk({ action: "catalog.broker_act_commit", resources: ["default:*"], probe: "refusal" }), "deny")
  for (const probe of ["normal", "approval", "repeat", "uncertain"] as const) {
    assert.equal(catalogAnswerAsk({ action: "catalog.broker_act_commit", resources: ["default:*"], probe }), "approve")
  }
  const invalid: readonly unknown[] = [
    null,
    {},
    { action: "catalog.broker_act", resources: ["default:*"], probe: "approval" },
    { action: "other.broker_act_commit", resources: ["default:*"], probe: "approval" },
    { action: "catalog.broker_act_commit", resources: "not-a-list", probe: "approval" },
    { action: "catalog.broker_act_commit", resources: [], probe: "approval" },
    { action: "catalog.broker_act_commit", resources: [1], probe: "approval" },
    { action: "catalog.broker_act_commit", resources: [""], probe: "approval" },
    { action: "catalog.broker_act_commit", resources: ["default:*"], probe: "bogus" },
    { action: "catalog.broker_act_commit", resources: ["default:*"], probe: "refusal", extra: true },
  ]
  for (const ask of invalid) assert.throws(() => catalogAnswerAsk(ask as SyntheticAsk), /INPUT_INVALID/u)
})

test("the fail-closed network adapter rejects every valid call with no state or effect and refuses malformed calls", () => {
  const state = structuredClone(createFixtureState()) as unknown as Record<string, unknown>
  const before = clone(state)
  const effects: SyntheticEffectInput[] = []
  const context = contextFor(state, effects)
  const requests = [
    fetchOf(),
    fetchOf({ method: "POST", url: "https://provider.synthetic.example/v1/items", body: "synthetic", json: { text: "x" } }),
    fetchOf({ method: "GET", url: "https://example.invalid/unexpected" }),
  ]
  for (const request of requests) {
    const snapshot = clone(request)
    assert.throws(() => catalogFixtureFetch(request, context), /UNAVAILABLE/u)
    assert.deepEqual(request, snapshot)
    assert.deepEqual(state, before)
    assert.deepEqual(effects, [])
  }
  const bad: readonly (() => unknown)[] = [
    () => catalogFixtureFetch(null as never, context),
    () => catalogFixtureFetch([] as never, context),
    () => catalogFixtureFetch({ ...fetchOf(), method: 1 } as never, context),
    () => catalogFixtureFetch({ ...fetchOf(), method: "   " }, context),
    () => catalogFixtureFetch({ ...fetchOf(), url: 1 } as never, context),
    () => catalogFixtureFetch({ ...fetchOf(), url: "" }, context),
    () => catalogFixtureFetch(fetchOf(), null as never),
    () => catalogFixtureFetch(fetchOf(), { state, credentials: {} } as never),
    () => catalogFixtureFetch(fetchOf(), { state: [], credentials: {}, recordEffect() {} } as never),
  ]
  for (const attempt of bad) assert.throws(attempt, /SYNTHETIC_FIXTURE_INVALID/u)
  assert.deepEqual(state, before)
  assert.deepEqual(effects, [])
})
