/**
 * Direct tests for the programmatic Catalogue conformance fixture.
 *
 * They prove the trusted fixture identity, the immutable reference and complete frozen spec captured before an injected
 * public factory runs, a separately loaded public factory module graph with observation of its own hidden callbacks,
 * stricter factory compatibility checks, opt-in newer-kit controls with recursive authority refusal, exact positive
 * inputs for all five Catalogue methods, deterministic strict permission-ask answers, the fail-closed network adapter
 * and the one declared target effect. No generic conformance worker, network, host, model or real provider is involved.
 */
import assert from "node:assert/strict"
import { appendFileSync, cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, test } from "node:test"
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
const scratch = mkdtempSync(join(tmpdir(), "catalog-fixture-contract-"))
after(() => rmSync(scratch, { recursive: true, force: true }))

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

function deepFrozen(value: unknown, seen = new WeakSet<object>()): boolean {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return true
  if (typeof value === "function") return Object.isFrozen(value)
  const target = value as object
  if (!Object.isFrozen(target)) return false
  if (seen.has(target)) return true
  seen.add(target)
  const ok = Reflect.ownKeys(target).every((key) => {
    if (Array.isArray(value) && key === "length") return true
    if (typeof key !== "string") return false
    const descriptor = Object.getOwnPropertyDescriptor(target, key)
    if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) return false
    return deepFrozen(descriptor.value, seen)
  })
  seen.delete(target)
  return ok
}

function freezeAll<T>(value: T, seen = new WeakSet<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return value
  const target = value as unknown as object
  if (seen.has(target)) return value
  seen.add(target)
  for (const key of Reflect.ownKeys(target)) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key)
    if (descriptor !== undefined && "value" in descriptor) freezeAll(descriptor.value, seen)
  }
  return Object.freeze(value)
}

interface SeparateContract {
  readonly syntheticProviderFixture: (spec: SyntheticProviderFixtureSpec) => SyntheticProviderFixture
  readonly isTrustedSyntheticFixture: (value: unknown) => boolean
  readonly observeRealFixture?: (fixture: unknown) => {
    readonly serialized: Record<string, unknown>
    readonly adapters: {
      readonly fetch?: unknown
      readonly answerAsk?: unknown
      readonly mcpCall?: unknown
    }
  }
  readonly observeFixtureSpec?: (fixture: unknown) => SyntheticProviderFixtureSpec | undefined
}

/** Copy the exact public kit into an isolated directory; optionally add test-only observer exports to its own chunk. */
async function loadSeparateContract(name: string, instrument: boolean): Promise<SeparateContract> {
  const sourceDist = dirname(fileURLToPath(import.meta.resolve("@we-the-rebel-alliance/plugin-contract/conformance")))
  const directory = join(scratch, name)
  cpSync(sourceDist, directory, { recursive: true })
  const chunks = join(directory, "chunks")
  const files = readdirSync(chunks)
    .filter((file) => file.endsWith(".js"))
    .map((file) => join(chunks, file))
  const entries = files.filter((file) => readFileSync(file, "utf8").includes("function serializeSyntheticFixture("))
  assert.equal(entries.length, 1, "the pinned contract exposes one synthetic fixture chunk")
  if (instrument) {
    appendFileSync(entries[0]!, "\nexport { serializeSyntheticFixture as observeRealFixture, syntheticFixtureSpec as observeFixtureSpec };\n")
  }
  const mod = (await import(pathToFileURL(join(directory, "conformance.js")).href)) as SeparateContract
  assert.notEqual(mod.syntheticProviderFixture, syntheticProviderFixture)
  if (!instrument) return mod
  const observer = (await import(pathToFileURL(entries[0]!).href)) as {
    readonly observeRealFixture: NonNullable<SeparateContract["observeRealFixture"]>
    readonly observeFixtureSpec: NonNullable<SeparateContract["observeFixtureSpec"]>
  }
  return { ...mod, observeRealFixture: observer.observeRealFixture, observeFixtureSpec: observer.observeFixtureSpec }
}

test("the programmatic Catalogue fixture is trusted, complete for all five methods and independently specified", () => {
  const fixture = catalogSyntheticFixture
  assert.equal(isTrustedSyntheticFixture(fixture), true)
  assert.equal(isTrustedSyntheticFixture({ ...fixture }), false)
  assert.equal(Object.isFrozen(fixture), true)
  assert.equal(deepFrozen(fixture), true)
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
  assert.deepEqual(fixture.inputs, CATALOG_FIXTURE_INPUTS)
  assert.deepEqual(fixture.inputs.status, {})
  assert.deepEqual(fixture.inputs.list, {})
  assert.deepEqual(fixture.inputs.broker_read, { request: CATALOG_FIXTURE_REQUEST_PAYLOADS.read })
  assert.deepEqual(fixture.inputs.broker_act, { request: CATALOG_FIXTURE_REQUEST_PAYLOADS.preview })
  assert.deepEqual(fixture.inputs.broker_act_commit, { request: CATALOG_FIXTURE_REQUEST_PAYLOADS.commit })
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
  assert.equal(Object.hasOwn(fixture, "uncertain"), false)
  assert.equal(Object.hasOwn(fixture, "options"), false)
  assert.equal(Object.hasOwn(fixture, "mcpStatus"), false)
  for (const key of ["kind", "plugin", "accounts", "state", "inputs", "expectedEffects"] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(fixture, key)
    assert.ok(descriptor !== undefined && "value" in descriptor)
    assert.equal(descriptor.enumerable, true)
    assert.equal(descriptor.writable, false)
    assert.equal(descriptor.configurable, false)
  }
})

test("freezes the complete pre-factory reference and spec, including callbacks and controls, and compares the factory result", async () => {
  const clean = await loadSeparateContract("capture-clean", false)
  const before = clone(exposedReference())
  assert.equal(Object.isFrozen(FIXTURE_REFERENCE), true)
  assert.equal(deepFrozen(FIXTURE_REFERENCE), true)
  let calls = 0
  let seen: (SyntheticProviderFixtureSpec & Record<string, unknown>) | undefined
  const fixture = createFixture(clean.syntheticProviderFixture)
  assert.equal(clean.isTrustedSyntheticFixture(fixture), true)
  assert.equal(isTrustedSyntheticFixture(fixture), false)
  assert.deepEqual(FIXTURE_REFERENCE, before)
  assert.deepEqual(fieldsOf(fixture), before)
  assert.notEqual(fixture, catalogSyntheticFixture)
  const captured = createFixture(
    (spec) => {
      calls += 1
      seen = spec as SyntheticProviderFixtureSpec & Record<string, unknown>
      assert.equal(deepFrozen(spec), true)
      assert.equal(Object.isFrozen(spec.answerAsk), true)
      assert.equal(Object.isFrozen(spec.fetch), true)
      const extendedSpec = spec as unknown as Record<string, unknown>
      assert.equal(Object.isFrozen(extendedSpec["options"]), true)
      assert.equal(Object.isFrozen(extendedSpec["mcpStatus"]), true)
      return clean.syntheticProviderFixture(spec)
    },
    { options: { brokerReadTimeoutMs: 1234 }, mcpStatus: { "catalog-fixture": { status: "connected" } } },
  )
  assert.equal(calls, 1)
  assert.equal(clean.isTrustedSyntheticFixture(captured), true)
  assert.equal(isTrustedSyntheticFixture(captured), false)
  assert.deepEqual(FIXTURE_REFERENCE, before)
  assert.equal(seen?.plugin, "catalog")
  assert.deepEqual(seen?.accounts, [])
  assert.deepEqual(seen?.state, before.state)
  assert.deepEqual(seen?.inputs, before.inputs)
  assert.deepEqual(seen?.expectedEffects, before.expectedEffects)
  assert.equal(seen?.answerAsk, catalogAnswerAsk)
  assert.equal(seen?.fetch, catalogFixtureFetch)
  assert.deepEqual(seen?.options, { brokerReadTimeoutMs: 1234 })
  assert.deepEqual(seen?.mcpStatus, { "catalog-fixture": { status: "connected" } })
  assert.equal(Object.hasOwn(seen ?? {}, "uncertain"), false)
  assert.equal(Object.hasOwn(seen ?? {}, "mcp"), false)
  const defaultLocal = createFixture()
  assert.equal(isTrustedSyntheticFixture(defaultLocal), true)
  const directLocal = createFixture(syntheticProviderFixture)
  assert.equal(isTrustedSyntheticFixture(directLocal), true)
  assert.deepEqual(fieldsOf(directLocal), before)
  const overloaded = createFixture({ options: { brokerReadTimeoutMs: 55 } })
  assert.equal(isTrustedSyntheticFixture(overloaded), true)
  assert.deepEqual(fieldsOf(overloaded), before)
})

test("uses a separately loaded public factory graph and observes its actual returned callbacks in the matching module", async () => {
  const before = clone(exposedReference())
  const clean = await loadSeparateContract("observe-clean", false)
  const observed = await loadSeparateContract("observe-observed", true)
  for (const [name, contract] of [["clean", clean], ["observed", observed]] as const) {
    const fixture = createFixture(contract.syntheticProviderFixture)
    assert.equal(contract.isTrustedSyntheticFixture(fixture), true, `${name} trusts its own result`)
    assert.equal(isTrustedSyntheticFixture(fixture), false, `${name} is a separate module instance`)
    assert.equal(deepFrozen(fixture), true, `${name} fixture is recursively frozen`)
    assert.equal(fixture.kind, "synthetic-provider-fixture")
    assert.deepEqual(fieldsOf(fixture), before)
  }
  const observedFixture = createFixture(observed.syntheticProviderFixture)
  const observedSpec = observed.observeFixtureSpec?.(observedFixture)
  assert.ok(observedSpec !== undefined)
  assert.equal(observedSpec.answerAsk, catalogAnswerAsk)
  assert.equal(observedSpec.fetch, catalogFixtureFetch)
  assert.equal(observedSpec.plugin, "catalog")
  assert.equal(Object.hasOwn(observedSpec, "mcp"), false)
  assert.equal(Object.hasOwn(observedSpec, "uncertain"), false)
  const observedSerialized = observed.observeRealFixture?.(observedFixture)
  assert.ok(observedSerialized !== undefined)
  assert.equal(observedSerialized.adapters.answerAsk, catalogAnswerAsk)
  assert.equal(observedSerialized.adapters.fetch, catalogFixtureFetch)
  assert.equal(observedSerialized.adapters.mcpCall, undefined)
  assert.deepEqual(observedSerialized.serialized["mcpTools"], [])
  assert.equal(observedSerialized.serialized["hasFetch"], true)
  assert.equal(observedSerialized.serialized["hasAnswerAsk"], true)
  assert.equal(observedSerialized.serialized["hasMcp"], false)
  assert.equal(observedSerialized.serialized["hasMcpCall"], false)
  assert.equal(Object.hasOwn(observedSerialized.serialized, "uncertain"), false)
  assert.deepEqual(observedSerialized.serialized["plugin"], "catalog")
  assert.deepEqual(observedSerialized.serialized["accounts"], [])
  assert.deepEqual(observedSerialized.serialized["state"], before.state)
  assert.deepEqual(observedSerialized.serialized["inputs"], before.inputs)
  assert.deepEqual(observedSerialized.serialized["expectedEffects"], before.expectedEffects)
  const answerAsk = observedSerialized.adapters.answerAsk as typeof catalogAnswerAsk
  assert.equal(answerAsk({ action: "catalog.broker_act_commit", resources: ["default:*"], probe: "refusal" }), "deny")
  assert.equal(answerAsk({ action: "catalog.broker_act_commit", resources: ["default:*"], probe: "approval" }), "approve")
  assert.throws(() => answerAsk({ action: "catalog.broker_act_commit", resources: ["other:*"], probe: "approval" }), /INPUT_INVALID/u)
  const fetch = observedSerialized.adapters.fetch as typeof catalogFixtureFetch
  assert.throws(() => fetch(fetchOf(), contextFor({}, [])), /UNAVAILABLE/u)
  assert.deepEqual(FIXTURE_REFERENCE, before)
})

test("rejects substituted local wrapper fixtures, frozen clones, hidden fields and wrong uncertainty at the trust boundary", async () => {
  const clean = await loadSeparateContract("fault-clean", false)
  const trials: readonly { readonly label: string; readonly mutate: (spec: SyntheticProviderFixtureSpec) => SyntheticProviderFixtureSpec }[] = [
    { label: "identity", mutate: (spec) => ({ ...spec, plugin: "wrong-fixture-name" }) },
    { label: "state", mutate: (spec) => ({ ...spec, state: { ...spec.state, unexpected: true } }) },
    { label: "inputs", mutate: (spec) => ({ ...spec, inputs: { ...spec.inputs, extra_method: {} } }) },
    { label: "uncertain", mutate: (spec) => ({ ...spec, uncertain: { method: "unexpected_method" } } as SyntheticProviderFixtureSpec) },
    { label: "accounts", mutate: (spec) => ({ ...spec, accounts: [{ alias: "unrelated" }] }) },
    { label: "answerAsk", mutate: (spec) => ({ ...spec, answerAsk: () => "approve" as const }) },
    { label: "fetch", mutate: (spec) => ({ ...spec, fetch: () => ({ status: 200, body: {} }) }) },
    { label: "mcp", mutate: (spec) => ({ ...spec, mcp: { tools: [], call: () => null } }) },
  ]
  for (const trial of trials) {
    let called = 0
    let returned = false
    assert.throws(
      () => {
        const fixture = createFixture((spec) => {
          called += 1
          return syntheticProviderFixture(trial.mutate(spec))
        })
        returned = fixture !== undefined
      },
      /SYNTHETIC_FIXTURE_(?:INVALID|UNTRUSTED)/u,
      trial.label,
    )
    assert.deepEqual({ label: trial.label, called, returned }, { label: trial.label, called: 1, returned: false })
  }
  // Even an unmutated local wrapper cannot prove hidden callbacks, while direct and separate public factories can.
  assert.throws(() => createFixture((spec) => syntheticProviderFixture(spec)), /SYNTHETIC_FIXTURE_INVALID/u)
  assert.equal(clean.isTrustedSyntheticFixture(createFixture(clean.syntheticProviderFixture)), true)

  const plainFault = (make: (base: Record<string, unknown>) => Record<string, unknown>) =>
    ((spec: SyntheticProviderFixtureSpec) => {
      const base = { ...syntheticProviderFixture(spec) } as Record<string, unknown>
      return Object.freeze(make(base)) as unknown as SyntheticProviderFixture
    }) as never
  const frozenOptions = (value: Record<string, unknown>): Record<string, unknown> => Object.freeze(value)
  const plainCases: readonly { readonly label: string; readonly make: () => unknown; readonly pattern: RegExp }[] = [
    { label: "null accounts", make: () => createFixture(plainFault((base) => ({ ...base, accounts: null }))), pattern: /SYNTHETIC_FIXTURE_INVALID/u },
    { label: "null expectedEffects", make: () => createFixture(plainFault((base) => ({ ...base, expectedEffects: null }))), pattern: /SYNTHETIC_FIXTURE_INVALID/u },
    {
      label: "hidden uncertain",
      make: () =>
        createFixture(
          ((spec: SyntheticProviderFixtureSpec) => {
            const copy = { ...syntheticProviderFixture(spec) }
            Object.defineProperty(copy, "uncertain", { value: Object.freeze({ method: "extra" }) })
            return Object.freeze(copy) as SyntheticProviderFixture
          }) as never,
        ),
      pattern: /SYNTHETIC_FIXTURE_INVALID/u,
    },
    { label: "extra field", make: () => createFixture(plainFault((base) => ({ ...base, extra: null }))), pattern: /SYNTHETIC_FIXTURE_INVALID/u },
    {
      label: "hidden symbol",
      make: () =>
        createFixture(
          ((spec: SyntheticProviderFixtureSpec) => {
            const copy = { ...syntheticProviderFixture(spec) }
            Object.defineProperty(copy, Symbol("extra"), { value: true })
            return Object.freeze(copy) as SyntheticProviderFixture
          }) as never,
        ),
      pattern: /SYNTHETIC_FIXTURE_INVALID/u,
    },
    {
      label: "unexpected options",
      make: () => createFixture(plainFault((base) => ({ ...base, options: frozenOptions({ brokerReadTimeoutMs: 1 }) }))),
      pattern: /SYNTHETIC_FIXTURE_INVALID/u,
    },
    {
      label: "unexpected mcpStatus",
      make: () => createFixture(plainFault((base) => ({ ...base, mcpStatus: frozenOptions({ "catalog-fixture": { status: "connected" } }) }))),
      pattern: /SYNTHETIC_FIXTURE_INVALID/u,
    },
    {
      label: "changed options",
      make: () =>
        createFixture(
          ((spec: SyntheticProviderFixtureSpec) => {
            const copy = { ...syntheticProviderFixture(spec), options: frozenOptions({ brokerReadTimeoutMs: 9 }) }
            return Object.freeze(copy) as SyntheticProviderFixture
          }) as never,
          { options: { brokerReadTimeoutMs: 50 } },
        ),
      pattern: /SYNTHETIC_FIXTURE_INVALID/u,
    },
    {
      label: "changed mcpStatus",
      make: () =>
        createFixture(
          ((spec: SyntheticProviderFixtureSpec) => {
            const copy = { ...syntheticProviderFixture(spec), mcpStatus: frozenOptions({ "catalog-fixture": { status: "connected" } }) }
            return Object.freeze(copy) as SyntheticProviderFixture
          }) as never,
          { mcpStatus: { "catalog-fixture": { status: "disabled" } } },
        ),
      pattern: /SYNTHETIC_FIXTURE_INVALID/u,
    },
  ]
  for (const item of plainCases) assert.throws(() => item.make(), item.pattern, item.label)

  const forged = freezeAll({
    kind: "synthetic-provider-fixture",
    ...exposedReference(),
  }) as unknown as SyntheticProviderFixture
  const structural = createFixture((() => forged) as never)
  assert.equal(isTrustedSyntheticFixture(structural), false)
  assert.throws(() => createFixture((() => ({ ...forged })) as never), /SYNTHETIC_FIXTURE_(?:INVALID|UNTRUSTED)/u)

  const mutating = (mutate: (spec: Record<string, unknown>) => void) =>
    createFixture((spec) => {
      mutate(spec as unknown as Record<string, unknown>)
      return clean.syntheticProviderFixture(spec)
    })
  assert.throws(() => mutating((spec) => { (spec["inputs"] as Record<string, unknown>)["plan_speak"] = { text: "Other." } }))
  assert.throws(() => mutating((spec) => { spec["answerAsk"] = () => "approve" }))
  assert.throws(() => mutating((spec) => { spec["fetch"] = () => ({ status: 200 }) }))
  assert.throws(() =>
    createFixture(
      (spec) => {
        ;(spec as unknown as { readonly options: Record<string, unknown> }).options["access"] = "all"
        return clean.syntheticProviderFixture(spec)
      },
      { options: { brokerReadTimeoutMs: 5 } },
    ),
  )
})

test("keeps newer-kit options and controlled status inputs opt-in and rejects recursive authority overrides", async () => {
  const clean = await loadSeparateContract("controls-clean", false)
  const options = { brokerReadTimeoutMs: 1234 }
  const mcpStatus = { "catalog-fixture": { status: "connected" as const } }
  let captured: Record<string, unknown> | undefined
  const fixture = createFixture(
    (spec) => {
      captured = spec as unknown as Record<string, unknown>
      assert.equal(Object.isFrozen((spec as unknown as { options: unknown }).options), true)
      return clean.syntheticProviderFixture(spec)
    },
    { options, mcpStatus },
  )
  assert.equal(clean.isTrustedSyntheticFixture(fixture), true)
  assert.deepEqual(captured?.["options"], options)
  assert.deepEqual(captured?.["mcpStatus"], mcpStatus)
  const capturedRecord = captured ?? {}
  assert.equal(capturedRecord["answerAsk"], catalogAnswerAsk)
  assert.equal(capturedRecord["fetch"], catalogFixtureFetch)
  options.brokerReadTimeoutMs = 9
  const capturedOptions = capturedRecord["options"] as { readonly brokerReadTimeoutMs: number } | undefined
  assert.equal(capturedOptions?.brokerReadTimeoutMs, 1234)
  let second: Record<string, unknown> | undefined
  createFixture(
    (spec) => {
      second = spec as unknown as Record<string, unknown>
      return clean.syntheticProviderFixture(spec)
    },
    { options: { brokerReadTimeoutMs: 50 }, mcpStatus: { "catalog-fixture": { status: "needs_auth", error: "Synthetic sign-in required" } } },
  )
  assert.deepEqual(second?.["options"], { brokerReadTimeoutMs: 50 })
  assert.deepEqual(second?.["mcpStatus"], { "catalog-fixture": { status: "needs_auth", error: "Synthetic sign-in required" } })
  let plainSpec: Record<string, unknown> | undefined
  createFixture((spec) => {
    plainSpec = spec as unknown as Record<string, unknown>
    return clean.syntheticProviderFixture(spec)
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
    { label: "grants option", make: () => createFixture({ options: { grants: [] } }) },
    { label: "autoGrants option", make: () => createFixture({ options: { autoGrants: { enabled: true } } }) },
    { label: "permissions option", make: () => createFixture({ options: { permissions: ["*"] } }) },
    { label: "authority option", make: () => createFixture({ options: { authority: {} } }) },
    { label: "nested reserved option", make: () => createFixture({ options: { nested: { access: "all" } } }) },
    { label: "nested grants option", make: () => createFixture({ options: { nested: { deeper: { grants: [] } } } }) },
    { label: "nested autoGrants option", make: () => createFixture({ options: { list: [{ autoGrants: {} }] } }) },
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

test("reads controls through data descriptors without invoking getters and rejects authority swaps", async () => {
  const clean = await loadSeparateContract("getter-clean", false)
  let topGetterCalls = 0
  const swappingControls: Record<string, unknown> = {}
  Object.defineProperty(swappingControls, "options", {
    enumerable: true,
    configurable: true,
    get() {
      topGetterCalls += 1
      return topGetterCalls === 1 ? { brokerReadTimeoutMs: 1 } : { grants: [] }
    },
  })
  assert.throws(() => createFixture(swappingControls as never), /SYNTHETIC_FIXTURE_INVALID/u)
  assert.equal(topGetterCalls, 0, "a controls accessor is refused without being called")

  let nestedGetterCalls = 0
  const nestedOptions: Record<string, unknown> = { harmless: { value: 1 } }
  Object.defineProperty(nestedOptions, "nested", {
    enumerable: true,
    configurable: true,
    get() {
      nestedGetterCalls += 1
      return nestedGetterCalls === 1 ? { brokerReadTimeoutMs: 1 } : { grants: [] }
    },
  })
  assert.throws(() => createFixture({ options: nestedOptions } as never), /SYNTHETIC_FIXTURE_INVALID/u)
  assert.equal(nestedGetterCalls, 0, "an options getter is refused without being called")

  let deepGetterCalls = 0
  const deepOptions: Record<string, unknown> = {}
  Object.defineProperty(deepOptions, "swapped", {
    enumerable: true,
    configurable: true,
    get() {
      deepGetterCalls += 1
      return deepGetterCalls === 1 ? { access: "read-only" } : { grants: [] }
    },
  })
  assert.throws(() => createFixture({ options: { outer: { inner: deepOptions } } } as never), /SYNTHETIC_FIXTURE_INVALID/u)
  assert.equal(deepGetterCalls, 0, "a nested options getter is refused without being called")

  let arrayGetterCalls = 0
  const getterArray: unknown[] = []
  Object.defineProperty(getterArray, "0", {
    enumerable: true,
    configurable: true,
    get() {
      arrayGetterCalls += 1
      return { autoGrants: {} }
    },
  })
  getterArray.length = 1
  assert.throws(() => createFixture({ options: { entries: getterArray } } as never), /SYNTHETIC_FIXTURE_INVALID/u)
  assert.equal(arrayGetterCalls, 0, "an array index accessor is refused without being called")

  const extraArray: unknown[] = [1]
  Object.defineProperty(extraArray, "extra", { enumerable: true, configurable: true, value: { grants: [] } })
  assert.throws(() => createFixture({ options: { entries: extraArray } } as never), /SYNTHETIC_FIXTURE_INVALID/u)

  let statusGetterCalls = 0
  const getterStatus: Record<string, unknown> = {}
  Object.defineProperty(getterStatus, "status", {
    enumerable: true,
    configurable: true,
    get() {
      statusGetterCalls += 1
      return statusGetterCalls === 1 ? "connected" : "failed"
    },
  })
  assert.throws(() => createFixture({ mcpStatus: { "catalog-work": getterStatus } } as never), /SYNTHETIC_FIXTURE_INVALID/u)
  assert.equal(statusGetterCalls, 0, "an mcpStatus accessor is refused without being called")

  let mcpTopGetterCalls = 0
  const mcpSwap: Record<string, unknown> = {}
  Object.defineProperty(mcpSwap, "mcpStatus", {
    enumerable: true,
    configurable: true,
    get() {
      mcpTopGetterCalls += 1
      return { "catalog-work": { status: "connected" } }
    },
  })
  assert.throws(() => createFixture(mcpSwap as never), /SYNTHETIC_FIXTURE_INVALID/u)
  assert.equal(mcpTopGetterCalls, 0, "a top-level mcpStatus accessor is refused without being called")

  const hiddenControls: Record<string, unknown> = {}
  Object.defineProperty(hiddenControls, "options", { value: { brokerReadTimeoutMs: 5 }, enumerable: false, configurable: true })
  assert.throws(() => createFixture(hiddenControls as never), /SYNTHETIC_FIXTURE_INVALID/u)

  let controlsDescriptorCalls = 0
  const proxyTarget = { options: { brokerReadTimeoutMs: 1 } }
  const proxyControls = new Proxy(proxyTarget, {
    get() {
      throw new Error("the fixture must not invoke a controls property getter")
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === "options") {
        controlsDescriptorCalls += 1
        return {
          value: controlsDescriptorCalls === 1 ? { brokerReadTimeoutMs: 1 } : { grants: [] },
          enumerable: true,
          configurable: true,
          writable: true,
        }
      }
      return Reflect.getOwnPropertyDescriptor(target, key)
    },
  })
  let proxiedSpec: Record<string, unknown> | undefined
  createFixture(
    (spec) => {
      proxiedSpec = spec as unknown as Record<string, unknown>
      return clean.syntheticProviderFixture(spec)
    },
    proxyControls as never,
  )
  assert.equal(controlsDescriptorCalls, 1, "each controls data property descriptor is read once")
  assert.deepEqual(proxiedSpec?.["options"], { brokerReadTimeoutMs: 1 })
  assert.deepEqual(proxiedSpec?.["mcpStatus"], undefined)
  assert.equal(Object.hasOwn(proxiedSpec ?? {}, "mcpStatus"), false)

  let nestedDescriptorCalls = 0
  const nestedProxyTarget = { brokerReadTimeoutMs: 2 }
  const nestedProxy = new Proxy(nestedProxyTarget, {
    get() {
      throw new Error("the fixture must not invoke an options property getter")
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === "brokerReadTimeoutMs") {
        nestedDescriptorCalls += 1
        return {
          value: nestedDescriptorCalls === 1 ? 2 : { autoGrants: {} },
          enumerable: true,
          configurable: true,
          writable: true,
        }
      }
      return Reflect.getOwnPropertyDescriptor(target, key)
    },
  })
  let nestedSpec: Record<string, unknown> | undefined
  createFixture(
    (spec) => {
      nestedSpec = spec as unknown as Record<string, unknown>
      return clean.syntheticProviderFixture(spec)
    },
    { options: nestedProxy as never },
  )
  assert.equal(nestedDescriptorCalls, 1, "each nested options descriptor is read once")
  assert.deepEqual(nestedSpec?.["options"], { brokerReadTimeoutMs: 2 })

  let mcpDescriptorCalls = 0
  const mcpProxyTarget = { "catalog-work": { status: "connected" } }
  const mcpProxy = new Proxy(mcpProxyTarget, {
    get() {
      throw new Error("the fixture must not invoke an mcpStatus property getter")
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === "catalog-work") {
        mcpDescriptorCalls += 1
        return {
          value: mcpDescriptorCalls === 1 ? { status: "connected" } : { status: "failed", error: "swapped" },
          enumerable: true,
          configurable: true,
          writable: true,
        }
      }
      return Reflect.getOwnPropertyDescriptor(target, key)
    },
  })
  let mcpSpec: Record<string, unknown> | undefined
  createFixture(
    (spec) => {
      mcpSpec = spec as unknown as Record<string, unknown>
      return clean.syntheticProviderFixture(spec)
    },
    { mcpStatus: mcpProxy as never },
  )
  assert.equal(mcpDescriptorCalls, 1, "each mcpStatus descriptor is read once")
  assert.deepEqual(mcpSpec?.["mcpStatus"], { "catalog-work": { status: "connected" } })

  let captured: Record<string, unknown> | undefined
  const sourceOptions = { nested: { value: 1, list: [{ label: "safe" }] } }
  const sourceMcpStatus = { "catalog-work": { status: "connected" as const } }
  createFixture(
    (spec) => {
      captured = spec as unknown as Record<string, unknown>
      return clean.syntheticProviderFixture(spec)
    },
    { options: sourceOptions, mcpStatus: sourceMcpStatus },
  )
  sourceOptions.nested.value = 2
  sourceOptions.nested.list[0] = { label: "changed" }
  assert.deepEqual(captured?.["options"], { nested: { value: 1, list: [{ label: "safe" }] } })
  assert.equal(deepFrozen(captured?.["options"]), true)
  assert.equal(deepFrozen(captured?.["mcpStatus"]), true)
})

test("answers only catalog.broker_act_commit asks with the exact default resource and rejects malformed asks", () => {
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
    { action: "catalog.broker_act_commit", resources: ["*"], probe: "approval" },
    { action: "catalog.broker_act_commit", resources: ["other:*"], probe: "approval" },
    { action: "catalog.broker_act_commit", resources: ["default:*", "other:*"], probe: "approval" },
    { action: "catalog.broker_act_commit", resources: ["default:*", "default:*"], probe: "approval" },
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
