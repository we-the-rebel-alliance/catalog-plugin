/**
 * The programmatic Catalogue synthetic fixture for plugin-contract conformance.
 *
 * Catalogue owns no provider, no account and no network call: its provider is OpenCode's own host, and its broker
 * methods dispatch to an installed target plugin. This fixture therefore declares no plugin accounts and supplies a
 * fail-closed network adapter that refuses every request without touching state or recording an effect. It models the
 * complete state of one disposable synthetic target plugin (`synth`) with two synthetic account profiles, `work` and
 * `personal`, a note action and an events source, and gives exact positive inputs for each of the Catalogue's five
 * methods and the one target-bearing expected effect of `broker_act_commit`.
 *
 * The fixture is built through the public `syntheticProviderFixture` factory. `createFixture` captures an immutable
 * reference before invoking the supplied factory and compares the returned fixture with it, including the `catalog`
 * plugin identity, so a caller and a separate runConformance can share one trusted fixture identity. Newer-kit
 * `options` and `mcpStatus` controls are opt-in: they are passed to the factory only when supplied and the pinned
 * v0.8.3 factory ignores those two fields. No authority option, permission rule, grant or activation shortcut is added
 * by this module, and no synthetic result is labelled as a real provider result.
 *
 * Pinned contract v0.8.3 has no target-plugin installation hook for generic conformance and ignores the newer optional
 * fields, so the generic worker cannot itself install the disposable target or sign a plan grant. The direct packed
 * host proofs beside this fixture drive all five real methods through the registered SDK doors and a generated
 * disposable target; they do not represent a generic `runConformance` run or a release qualification.
 */
import {
  isTrustedSyntheticFixture,
  type SyntheticAsk,
  type SyntheticAskDecision,
  type SyntheticFetchRequest,
  type SyntheticFetchResponse,
  type SyntheticProviderContext,
  type SyntheticProviderFixture,
  type SyntheticProviderFixtureSpec,
  syntheticProviderFixture,
} from "@we-the-rebel-alliance/plugin-contract/conformance"
import type { CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import type { HostPrincipal } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { checkManifest, manifestHash } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { manifest } from "../../src/manifest.ts"
import { parseGrants } from "../../src/grants.ts"
import { cacheKeyFor } from "../support/cache-key.ts"

const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype", "toJSON"])
const RESERVED_OPTIONS = new Set([
  "access",
  "accounts",
  "allowUntestedHost",
  "execution",
  "grants",
  "autoGrants",
  "permissions",
  "permission",
  "authority",
  "hostAuthority",
])
const ASK_PROBES = new Set(["normal", "refusal", "approval", "repeat", "uncertain"])
const CATALOG_ASK_RESOURCES = Object.freeze(["default:*"] as const)

/** The disposable synthetic target plugin's fixed identity used by the fixture and its host proofs. */
export const CATALOG_FIXTURE_TARGET = Object.freeze({
  package: "@we-the-rebel-alliance/synthetic-target-plugin",
  name: "synth",
  title: "Synthetic target",
  version: "1.0.0",
  accounts: Object.freeze(["work", "personal"] as const),
  source: "synth.notes",
  sourceId: "notes",
  action: "synth.note",
  preview: "plan_note",
  commit: "save_note",
  outputType: "synth.note.write",
})

const TARGET_CAPABILITIES_RAW = {
  version: 2,
  plugin: {
    name: CATALOG_FIXTURE_TARGET.name,
    title: CATALOG_FIXTURE_TARGET.title,
    summary: "A disposable synthetic target for Catalogue fixture proofs: two synthetic profiles, one event source and one note action.",
    vendor: { id: "synthetic", name: "Synthetic", domain: "synthetic.example" },
    icons: [{ src: "assets/icon.svg", type: "image/svg+xml" }],
    host: { opencode: "2.6.7", tested: [] },
  },
  accounts: {
    via: "integration",
    profile: { $ref: "#/options/properties/accounts/additionalProperties" },
    owner: "mailto",
  },
  options: {
    type: "object",
    properties: {
      access: {
        type: "string",
        enum: ["all", "ask-changes", "read-only"],
        default: "all",
        description: "How much the synthetic target's methods may do.",
      },
      allowUntestedHost: { type: "boolean", default: false, description: "Reserved." },
      accounts: {
        type: "object",
        description: "One synthetic profile per account alias.",
        additionalProperties: {
          type: "object",
          properties: {
            mode: { type: "string", enum: ["synthetic"], default: "synthetic" },
            label: { type: "string" },
          },
          additionalProperties: false,
        },
      },
      grant: {
        type: "object",
        description: "The synthetic host public key this target verifies action grants with.",
        properties: {
          kid: { type: "string" },
          publicKey: { type: "string" },
          revoked: { type: "array", items: { type: "string" } },
        },
        required: ["kid", "publicKey"],
        additionalProperties: false,
      },
      stateFile: { type: "string", minLength: 1, description: "Disposable JSON file holding the synthetic provider state." },
      traceFile: { type: "string", minLength: 1, description: "Disposable JSONL file recording RPC boundary attempts." },
      spentFile: { type: "string", minLength: 1, description: "Disposable JSON file holding spent grant identifiers." },
    },
    required: ["grant", "stateFile", "traceFile", "spentFile"],
    additionalProperties: false,
  },
  methods: {
    status: { class: "read", accounts: "none" },
    probe: { class: "read", accounts: "optional", operations: ["synth.account.get"] },
    events_list: { class: "read", accounts: "optional", operations: ["synth.notes.list"] },
    plan_note: { class: "read", plans: true, accounts: "optional", operations: ["synth.notes.write"] },
    save_note: { class: "write", commits: "plan_note", accounts: "none", operations: ["synth.notes.write"] },
  },
  sources: [
    {
      id: "synth.notes",
      kind: "events",
      category: "document",
      reads: "doc",
      method: "events_list",
      input: { source: "notes" },
      operations: ["synth.notes.list"],
      scope: { keys: ["spaces"], describe: "The synthetic spaces to read." },
      private: true,
      cost: { class: "free" },
      maxBytes: 262144,
      urlHosts: ["notes.synth.example"],
    },
  ],
  actions: [
    {
      id: "synth.note",
      title: "Write synthetic note",
      description: "Write one synthetic note into the selected account.",
      reversible: false,
      effects: ["notify"],
      preview: "plan_note",
      commit: "save_note",
      input: {
        type: "object",
        properties: { text: { type: "string", title: "Note text" } },
        required: ["text"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { text: { type: "string" }, account: { type: "string" } },
        required: ["text", "account"],
        additionalProperties: false,
      },
    },
  ],
  events: {},
}

const checkedTarget = checkManifest(TARGET_CAPABILITIES_RAW)
if (!checkedTarget.ok) {
  throw new Error(`SYNTHETIC_FIXTURE_INVALID: the synthetic target manifest does not validate: ${checkedTarget.problems.join("; ")}`)
}

/** The validated capabilities of the disposable synthetic target plugin. */
export const CATALOG_FIXTURE_TARGET_CAPABILITIES = Object.freeze(clone(checkedTarget.value) as unknown as Record<string, unknown>)
/** The exact installed manifest hash the fixture payloads name. */
export const CATALOG_FIXTURE_TARGET_HASH = manifestHash(checkedTarget.value)
/** The consumer name every fixture payload uses. */
export const CATALOG_FIXTURE_CONSUMER = "fixture-consumer"
/** The verified synthetic host principal the fixture cache key was derived under. */
export const CATALOG_FIXTURE_PRINCIPAL_ID = "mailto:fixture-consumer@example.test"
export const CATALOG_FIXTURE_TENANT_ID = "acc_fixture_consumer"
export const CATALOG_FIXTURE_PRINCIPAL: HostPrincipal = Object.freeze({
  actor: Object.freeze({ kind: "person", id: CATALOG_FIXTURE_PRINCIPAL_ID }),
  owner: Object.freeze({ kind: "account", id: CATALOG_FIXTURE_TENANT_ID }),
})
export const CATALOG_FIXTURE_NOW = Date.parse("2026-12-22T12:00:00.000Z")
export const CATALOG_FIXTURE_AS_OF = "2026-11-25T09:00:00.000Z"
export const CATALOG_FIXTURE_NOTE_TEXT = "Fixture note."

export interface CatalogFixtureEvent {
  readonly id: string
  readonly occurred_at: string
  readonly title: string
  readonly text: string
}

export interface CatalogFixtureState {
  readonly notes: Record<"work" | "personal", readonly string[]>
  readonly events: Record<"work" | "personal", readonly CatalogFixtureEvent[]>
}

const INITIAL_EVENTS: CatalogFixtureState["events"] = {
  work: [
    {
      id: "work-note-1",
      occurred_at: "2026-11-18T10:00:00.000Z",
      title: "Work note one",
      text: "First synthetic work note.",
    },
    {
      id: "work-note-2",
      occurred_at: "2026-11-18T11:00:00.000Z",
      title: "Work note two",
      text: "Second synthetic work note.",
    },
    {
      id: "work-note-3",
      occurred_at: "2026-11-19T10:00:00.000Z",
      title: "Work note three",
      text: "Third synthetic work note.",
    },
  ],
  personal: [
    {
      id: "personal-note-1",
      occurred_at: "2026-11-18T10:15:00.000Z",
      title: "Personal note one",
      text: "First synthetic personal note.",
    },
    {
      id: "personal-note-2",
      occurred_at: "2026-11-18T11:15:00.000Z",
      title: "Personal note two",
      text: "Second synthetic personal note.",
    },
  ],
}

/** A fresh independent copy of the disposable synthetic target's complete provider state. */
export function createFixtureState(): CatalogFixtureState {
  return clone({ notes: { work: [], personal: [] }, events: INITIAL_EVENTS })
}

/** The synthetic target as an installed catalogue target, for cache-key derivation and fixture payloads. */
export const CATALOG_FIXTURE_TARGET_INSTALLED: CatalogPlugin = {
  target: CATALOG_FIXTURE_TARGET.package,
  package: CATALOG_FIXTURE_TARGET.package,
  version: CATALOG_FIXTURE_TARGET.version,
  directory: "/synthetic/catalog-fixture-target",
  manifest: checkedTarget.value,
  hash: CATALOG_FIXTURE_TARGET_HASH,
}

const READ_GRANT = {
  consumer: CATALOG_FIXTURE_CONSUMER,
  principal: CATALOG_FIXTURE_PRINCIPAL_ID,
  tenant: CATALOG_FIXTURE_TENANT_ID,
  source: CATALOG_FIXTURE_TARGET.source,
  account: "work",
  selection: { kind: "whole" },
  manifestHash: CATALOG_FIXTURE_TARGET_HASH,
  grantId: "grn_synth_work",
}

const READ_REQUEST_BASE = {
  package: CATALOG_FIXTURE_TARGET.package,
  version: CATALOG_FIXTURE_TARGET.version,
  manifestHash: CATALOG_FIXTURE_TARGET_HASH,
  consumer: CATALOG_FIXTURE_CONSUMER,
  source: CATALOG_FIXTURE_TARGET.source,
  account: "work",
  grantId: "grn_synth_work",
  selection: { kind: "whole" },
  since: "2026-11-18T10:30:00.000Z",
  limit: 1,
  cacheKey: `sha256:${"0".repeat(64)}`,
}

const fixtureReadCacheKey = await cacheKeyFor({
  target: CATALOG_FIXTURE_TARGET_INSTALLED,
  grants: parseGrants([READ_GRANT]),
  request: READ_REQUEST_BASE as never,
  principal: CATALOG_FIXTURE_PRINCIPAL,
  now: CATALOG_FIXTURE_NOW,
})

/** The exact positive broker request payloads every fixture input names. */
export const CATALOG_FIXTURE_REQUEST_PAYLOADS = Object.freeze({
  read: Object.freeze({ ...clone(READ_REQUEST_BASE), cacheKey: fixtureReadCacheKey }),
  preview: Object.freeze({
    package: CATALOG_FIXTURE_TARGET.package,
    version: CATALOG_FIXTURE_TARGET.version,
    manifestHash: CATALOG_FIXTURE_TARGET_HASH,
    consumer: CATALOG_FIXTURE_CONSUMER,
    action: CATALOG_FIXTURE_TARGET.action,
    account: "work",
    input: { text: CATALOG_FIXTURE_NOTE_TEXT },
  }),
  commit: Object.freeze({
    package: CATALOG_FIXTURE_TARGET.package,
    version: CATALOG_FIXTURE_TARGET.version,
    manifestHash: CATALOG_FIXTURE_TARGET_HASH,
    consumer: CATALOG_FIXTURE_CONSUMER,
    action: CATALOG_FIXTURE_TARGET.action,
    account: "work",
    planId: "plan_fixture_note",
    grant: "synthetic-grant-fixture",
  }),
})

/** Exact positive inputs for every Catalogue method. */
export const CATALOG_FIXTURE_INPUTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = Object.freeze({
  status: Object.freeze({}),
  list: Object.freeze({}),
  broker_read: Object.freeze({ request: clone(CATALOG_FIXTURE_REQUEST_PAYLOADS.read) }),
  broker_act: Object.freeze({ request: clone(CATALOG_FIXTURE_REQUEST_PAYLOADS.preview) }),
  broker_act_commit: Object.freeze({ request: clone(CATALOG_FIXTURE_REQUEST_PAYLOADS.commit) }),
})

/** The independent expected effect of one real synthetic target mutation through `broker_act_commit`. */
export const CATALOG_FIXTURE_EXPECTED_EFFECTS = Object.freeze({
  broker_act_commit: Object.freeze({
    operation: CATALOG_FIXTURE_TARGET.outputType,
    account: "default",
    target: "work",
    state: Object.freeze({
      path: Object.freeze(["notes", "work"]),
      before: Object.freeze([] as string[]),
      after: Object.freeze([CATALOG_FIXTURE_NOTE_TEXT]),
    }),
  }),
})

const INITIAL_STATE = createFixtureState()

type FrozenJson = Readonly<Record<string, unknown>>
const deepFreeze = <T>(value: T, seen = new WeakSet<object>()): T => {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return value
  const target = value as unknown as object
  if (seen.has(target)) return value
  if (Object.isFrozen(target) && typeof value !== "function") return value
  seen.add(target)
  for (const key of Reflect.ownKeys(target)) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key)
    if (descriptor !== undefined && "value" in descriptor) deepFreeze(descriptor.value, seen)
  }
  return Object.freeze(value)
}

/** The immutable fixture reference: identity, complete state, positive inputs and expected effects. */
export const FIXTURE_REFERENCE = deepFreeze({
  plugin: manifest.plugin.name,
  accounts: [] as readonly unknown[],
  state: clone(INITIAL_STATE) as unknown as FrozenJson,
  inputs: clone(CATALOG_FIXTURE_INPUTS) as Readonly<Record<string, FrozenJson>>,
  expectedEffects: clone(CATALOG_FIXTURE_EXPECTED_EFFECTS) as unknown as FrozenJson,
})
/** Alias with a provider-specific name used by the fixture tests. */
export const CATALOG_FIXTURE_REFERENCE = FIXTURE_REFERENCE

/** One OpenCode 2.6.7 MCP status shape, compatible with newer-kit `mcpStatus` controls. Catalogue declares no MCP. */
export type CatalogFixtureMcpStatus =
  | { readonly status: "connected" }
  | { readonly status: "pending" }
  | { readonly status: "disabled" }
  | { readonly status: "failed"; readonly error: string }
  | { readonly status: "needs_auth"; readonly error: string }

/** Newer-kit controls kept compatible with the pinned factory; passed through only when supplied. */
export interface CatalogFixtureControls {
  /** Plugin-specific non-secret options; authority and execution fields stay refused. */
  readonly options?: Readonly<Record<string, unknown>> | undefined
  /** Controlled MCP server status per configured server name; present for newer-kit compatibility only. */
  readonly mcpStatus?: Readonly<Record<string, CatalogFixtureMcpStatus>> | undefined
}

export type CatalogFixtureFactory = (spec: SyntheticProviderFixtureSpec) => SyntheticProviderFixture

interface ExtendedCatalogFixtureSpec extends SyntheticProviderFixtureSpec {
  readonly options?: Readonly<Record<string, unknown>> | undefined
  readonly mcpStatus?: Readonly<Record<string, CatalogFixtureMcpStatus>> | undefined
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`
}

function invalid(what: string): never {
  throw new Error(`SYNTHETIC_FIXTURE_INVALID: ${what}. Next step: fix the createFixture factory or its spec.`)
}

type JsonSnapshot = null | boolean | number | string | readonly JsonSnapshot[] | { readonly [key: string]: JsonSnapshot }

function ownDataProperty(value: object, key: string, where: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  if (
    descriptor === undefined ||
    !("value" in descriptor) ||
    descriptor.get !== undefined ||
    descriptor.set !== undefined ||
    descriptor.enumerable !== true
  ) {
    invalid(`${where} must be an enumerable data property`)
  }
  return descriptor.value
}

function snapshotOptionValue(value: unknown, where: string, active = new WeakSet<object>()): JsonSnapshot {
  if (value === null) return null
  if (typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") {
    if (!Number.isFinite(value)) invalid(`${where} must be finite JSON data`)
    return value
  }
  if (typeof value !== "object") invalid(`${where} must be JSON data`)
  if (active.has(value)) invalid(`${where} must not be a cycle`)
  active.add(value)
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) invalid(`${where} must be an ordinary array`)
      const length = Object.getOwnPropertyDescriptor(value, "length")
      if (length === undefined || !("value" in length) || typeof length.value !== "number" || !Number.isInteger(length.value) || length.value < 0) {
        invalid(`${where} must have a valid length`)
      }
      const count = length.value
      const snapshot: JsonSnapshot[] = []
      const seen = new Set<number>()
      for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== "string") invalid(`${where} must not carry a symbol key`)
        if (key === "length") continue
        if (!/^(?:0|[1-9]\d*)$/u.test(key)) invalid(`${where} must not carry an extra property ${JSON.stringify(key)}`)
        const index = Number(key)
        if (!Number.isSafeInteger(index) || index < 0 || index >= count) invalid(`${where} carries an invalid array index ${key}`)
        const item = ownDataProperty(value, key, `${where}[${index}]`)
        seen.add(index)
        snapshot[index] = snapshotOptionValue(item, `${where}[${index}]`, active)
      }
      if (seen.size !== count) invalid(`${where} must not be sparse`)
      return Object.freeze(snapshot)
    }
    if (!plain(value) || Object.getPrototypeOf(value) !== Object.prototype) invalid(`${where} must be an ordinary object`)
    const snapshot: Record<string, JsonSnapshot> = {}
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") invalid(`${where} must not carry a symbol key`)
      if (RESERVED_OPTIONS.has(key)) invalid(`${where}.${key} is reserved and cannot be supplied by the fixture`)
      if (FORBIDDEN_KEYS.has(key)) invalid(`${where}.${key} is a forbidden key`)
      const item = ownDataProperty(value, key, `${where}.${key}`)
      Object.defineProperty(snapshot, key, {
        value: snapshotOptionValue(item, `${where}.${key}`, active),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return Object.freeze(snapshot)
  } finally {
    active.delete(value)
  }
}

function snapshotOptions(value: unknown): Readonly<Record<string, unknown>> {
  if (!plain(value) || Object.getPrototypeOf(value) !== Object.prototype) invalid("options must be an ordinary object")
  const snapshot = snapshotOptionValue(value, "options")
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) invalid("options must be an object")
  return snapshot as Readonly<Record<string, unknown>>
}

function snapshotMcpStatus(value: unknown): Readonly<Record<string, CatalogFixtureMcpStatus>> {
  if (!plain(value) || Object.getPrototypeOf(value) !== Object.prototype) invalid("mcpStatus must be a map")
  const snapshot: Record<string, CatalogFixtureMcpStatus> = {}
  for (const name of Reflect.ownKeys(value)) {
    if (typeof name !== "string") invalid("mcpStatus must not carry a symbol key")
    if (FORBIDDEN_KEYS.has(name)) invalid(`mcpStatus.${name} is a forbidden key`)
    const raw = ownDataProperty(value, name, `mcpStatus.${name}`)
    if (!plain(raw) || Object.getPrototypeOf(raw) !== Object.prototype) invalid(`mcpStatus.${name} must be an object`)
    const fields = new Map<string, unknown>()
    for (const key of Reflect.ownKeys(raw)) {
      if (typeof key !== "string") invalid(`mcpStatus.${name} must not carry a symbol key`)
      if (FORBIDDEN_KEYS.has(key)) invalid(`mcpStatus.${name}.${key} is a forbidden key`)
      if (key !== "status" && key !== "error") invalid(`mcpStatus.${name} carries an unexpected field`)
      if (fields.has(key)) invalid(`mcpStatus.${name} repeats ${key}`)
      fields.set(key, ownDataProperty(raw, key, `mcpStatus.${name}.${key}`))
    }
    const kind = fields.get("status")
    if (kind !== "connected" && kind !== "pending" && kind !== "disabled" && kind !== "failed" && kind !== "needs_auth") {
      invalid(`mcpStatus.${name}.status is invalid`)
    }
    if (kind === "failed" || kind === "needs_auth") {
      const error = fields.get("error")
      if (fields.size !== 2 || typeof error !== "string" || error.trim() === "") invalid(`mcpStatus.${name}.error is required`)
      Object.defineProperty(snapshot, name, {
        value: Object.freeze({ status: kind, error }),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    } else {
      if (fields.size !== 1) invalid(`mcpStatus.${name} must carry only status`)
      Object.defineProperty(snapshot, name, {
        value: Object.freeze({ status: kind }),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
  }
  return Object.freeze(snapshot)
}

function checkControls(controls: unknown): CatalogFixtureControls {
  if (!plain(controls) || Object.getPrototypeOf(controls) !== Object.prototype) invalid("the fixture controls must be an object")
  let options: Readonly<Record<string, unknown>> | undefined
  let mcpStatus: Readonly<Record<string, CatalogFixtureMcpStatus>> | undefined
  for (const key of Reflect.ownKeys(controls)) {
    if (typeof key !== "string") invalid("controls must not carry a symbol key")
    if (key !== "options" && key !== "mcpStatus") invalid(`controls has unknown field ${key}`)
    const value = ownDataProperty(controls, key, `controls.${key}`)
    if (key === "options") {
      if (value !== undefined) options = snapshotOptions(value)
    } else if (value !== undefined) {
      mcpStatus = snapshotMcpStatus(value)
    }
  }
  return Object.freeze({
    ...(options === undefined ? {} : { options }),
    ...(mcpStatus === undefined ? {} : { mcpStatus }),
  })
}

/**
 * The deterministic fake person's answer to a Catalogue permission ask: a refusal probe denies and every other valid
 * probe approves. Foreign actions, malformed resources and malformed probes are refused rather than silently approved.
 */
export function catalogAnswerAsk(ask: SyntheticAsk): SyntheticAskDecision {
  if (!plain(ask)) throw new Error("INPUT_INVALID: a permission ask must be an object. Next step: pass a catalog.broker_act_commit ask.")
  for (const key of Object.keys(ask)) {
    if (key !== "action" && key !== "resources" && key !== "probe") {
      throw new Error(`INPUT_INVALID: a catalogue ask does not accept field ${key}. Next step: pass only action, resources and probe.`)
    }
  }
  if (ask["action"] !== "catalog.broker_act_commit") {
    throw new Error(`INPUT_INVALID: the catalogue fixture answers only catalog.broker_act_commit asks, not ${String(ask["action"])}. Next step: ask catalog.broker_act_commit.`)
  }
  const resources = ask["resources"]
  if (
    !Array.isArray(resources) ||
    resources.length !== CATALOG_ASK_RESOURCES.length ||
    resources[0] !== CATALOG_ASK_RESOURCES[0]
  ) {
    throw new Error(
      `INPUT_INVALID: a catalogue ask must list exactly ${JSON.stringify(CATALOG_ASK_RESOURCES)}. Next step: ask with the declared default-account resource.`,
    )
  }
  const probe = ask["probe"]
  if (typeof probe !== "string" || !ASK_PROBES.has(probe)) {
    throw new Error(`INPUT_INVALID: the catalogue fixture has no ask probe ${JSON.stringify(probe)}. Next step: use a declared ask probe.`)
  }
  return probe === "refusal" ? "deny" : "approve"
}

/**
 * Fail-closed synthetic network adapter: the Catalogue's capability methods never call a provider or the network, so
 * any fetch is an unexpected attempt. It throws before touching state or recording an effect.
 */
export function catalogFixtureFetch(request: SyntheticFetchRequest, context: SyntheticProviderContext): SyntheticFetchResponse {
  if (!plain(request) || typeof request["method"] !== "string" || request["method"].trim() === "" || typeof request["url"] !== "string" || request["url"].trim() === "") {
    throw new Error("SYNTHETIC_FIXTURE_INVALID: the catalogue fetch adapter needs a request with method and url. Next step: pass a fetch request.")
  }
  if (!plain(context) || typeof context["recordEffect"] !== "function" || !plain(context["state"])) {
    throw new Error("SYNTHETIC_FIXTURE_INVALID: the catalogue fetch adapter needs a fixture context. Next step: pass the conformance context.")
  }
  throw new Error(
    `UNAVAILABLE: the catalogue capability fixture allows no network request (${request["method"]} ${request["url"]}). Next step: use a disposable synthetic target plugin through the trusted host, never a real provider.`,
  )
}

function invalidFieldDescriptor(value: unknown, key: string, where: string): PropertyDescriptor & { readonly value: unknown } {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  if (descriptor === undefined || !("value" in descriptor)) invalid(`${where} must be a data property`)
  if (descriptor.enumerable !== true) invalid(`${where} must be enumerable`)
  if (descriptor.writable !== false || descriptor.configurable !== false) {
    invalid(`${where} must be immutable and non-configurable`)
  }
  return descriptor as PropertyDescriptor & { readonly value: unknown }
}

function requireExactValue(actual: unknown, expected: unknown, where: string, seen = new WeakSet<object>()): void {
  if (expected === null || typeof expected !== "object") {
    if (actual !== expected || typeof actual !== typeof expected) invalid(`${where} changed type or value`)
    return
  }
  if (typeof actual === "function") invalid(`${where} must not be a function`)
  if (actual === null || typeof actual !== "object") invalid(`${where} must be an object`)
  if (seen.has(actual)) invalid(`${where} must not contain a cycle`)
  seen.add(actual)
  if (!Object.isFrozen(actual)) invalid(`${where} must be frozen`)
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) invalid(`${where} must be an array`)
    if (Object.getPrototypeOf(actual) !== Array.prototype) invalid(`${where} changed its array prototype`)
    const expectedKeys = Reflect.ownKeys(expected)
    const actualKeys = Reflect.ownKeys(actual)
    if (actualKeys.some((key) => typeof key !== "string")) invalid(`${where} must not carry symbol properties`)
    if (actualKeys.length !== expectedKeys.length || actualKeys.some((key) => !expectedKeys.includes(key))) {
      invalid(`${where} must have the exact array properties`)
    }
    for (let index = 0; index < expected.length; index += 1) {
      const descriptor = invalidFieldDescriptor(actual, String(index), `${where}[${index}]`)
      requireExactValue(descriptor.value, expected[index], `${where}[${index}]`, seen)
    }
    const length = Object.getOwnPropertyDescriptor(actual, "length")
    if (
      length === undefined ||
      !("value" in length) ||
      length.value !== expected.length ||
      length.writable !== false ||
      length.configurable !== false
    ) {
      invalid(`${where}.length changed or is mutable`)
    }
    return
  }
  if (Array.isArray(actual)) invalid(`${where} must not be an array`)
  if (Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) {
    invalid(`${where} changed its object prototype`)
  }
  const expectedKeys = Reflect.ownKeys(expected)
  const actualKeys = Reflect.ownKeys(actual)
  if (actualKeys.some((key) => typeof key !== "string")) invalid(`${where} must not carry symbol properties`)
  if (
    actualKeys.length !== expectedKeys.length ||
    actualKeys.some((key) => !expectedKeys.includes(key)) ||
    expectedKeys.some((key) => !actualKeys.includes(key))
  ) {
    invalid(`${where} must have the exact own properties`)
  }
  for (const key of expectedKeys) {
    if (typeof key !== "string") invalid(`${where} must not carry symbol properties`)
    const descriptor = invalidFieldDescriptor(actual, key, `${where}.${key}`)
    requireExactValue(descriptor.value, (expected as Record<string, unknown>)[key], `${where}.${key}`, seen)
  }
}

function deepFrozen(value: unknown, seen = new WeakSet<object>()): boolean {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return true
  if (!Object.isFrozen(value)) return false
  if (seen.has(value)) return false
  seen.add(value)
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === "length") continue
    if (typeof key !== "string") return false
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) return false
    if (!deepFrozen(descriptor.value, seen)) return false
  }
  seen.delete(value)
  return true
}

function assertReferenceMatch(
  fixture: SyntheticProviderFixture,
  reference: typeof FIXTURE_REFERENCE,
  frozenOptions: Readonly<Record<string, unknown>> | undefined,
  frozenMcpStatus: Readonly<Record<string, CatalogFixtureMcpStatus>> | undefined,
): void {
  if (!plain(fixture) || Array.isArray(fixture)) invalid("the factory did not return a synthetic provider fixture")
  if (Object.getPrototypeOf(fixture) !== Object.prototype) invalid("the factory returned a fixture with another prototype")
  if (!Object.isFrozen(fixture)) invalid("the factory did not return a frozen synthetic provider fixture")
  const allowedKeys = new Set(["kind", "plugin", "accounts", "state", "inputs", "expectedEffects", "options", "mcpStatus"])
  const actualKeys = Reflect.ownKeys(fixture)
  if (actualKeys.some((key) => typeof key !== "string")) invalid("the factory returned a fixture with symbol properties")
  for (const key of actualKeys as readonly string[]) {
    if (!allowedKeys.has(key)) invalid(`the factory returned unexpected fixture property ${JSON.stringify(key)}`)
    invalidFieldDescriptor(fixture, key, `fixture.${key}`)
  }
  for (const key of ["kind", "plugin", "accounts", "state", "inputs", "expectedEffects"] as const) {
    if (!Object.hasOwn(fixture, key)) invalid(`the factory omitted fixture property ${key}`)
  }
  const expectedBase = {
    kind: "synthetic-provider-fixture",
    plugin: reference.plugin,
    accounts: reference.accounts,
    state: reference.state,
    inputs: reference.inputs,
    expectedEffects: reference.expectedEffects,
  }
  for (const key of ["kind", "plugin", "accounts", "state", "inputs", "expectedEffects"] as const) {
    requireExactValue((fixture as unknown as Record<string, unknown>)[key], expectedBase[key], `fixture.${key}`)
  }
  const extended = fixture as SyntheticProviderFixture & { readonly options?: unknown; readonly mcpStatus?: unknown }
  for (const [key, supplied] of [
    ["options", frozenOptions],
    ["mcpStatus", frozenMcpStatus],
  ] as const) {
    const hasProperty = Object.hasOwn(fixture, key)
    if (supplied !== undefined) {
      // The pinned public factory omits newer optional fields that it ignores; a newer factory returns them.
      if (hasProperty) {
        requireExactValue(key === "options" ? extended.options : extended.mcpStatus, clone(supplied), `fixture.${key}`)
      }
    } else if (hasProperty) {
      requireExactValue(key === "options" ? extended.options : extended.mcpStatus, {}, `fixture.${key}`)
    }
  }
  if (!deepFrozen(fixture)) invalid("the factory did not return recursively frozen public contents")
}

/**
 * Build the exact fixture with any matching public `syntheticProviderFixture` factory. The immutable reference and
 * complete spec including callbacks and controls are frozen before the factory is invoked once with the spec as its
 * sole argument. A local wrapper factory returning a fixture trusted by the local kit is refused because its hidden
 * callbacks cannot be observed; pass the public factory directly or a separately loaded factory and check trust with
 * that factory's matching public verifier.
 */
export function createFixture(options?: CatalogFixtureControls): SyntheticProviderFixture
export function createFixture(
  factory?: CatalogFixtureFactory,
  controls?: CatalogFixtureControls,
  verifyTrust?: (value: unknown) => boolean,
): SyntheticProviderFixture
export function createFixture(controls: CatalogFixtureControls, factory?: CatalogFixtureFactory): SyntheticProviderFixture
export function createFixture(
  factoryOrControls: CatalogFixtureFactory | CatalogFixtureControls = syntheticProviderFixture,
  maybeControlsOrFactory: CatalogFixtureControls | CatalogFixtureFactory = {},
  maybeVerifier?: (value: unknown) => boolean,
): SyntheticProviderFixture {
  const factory =
    typeof factoryOrControls === "function"
      ? factoryOrControls
      : typeof maybeControlsOrFactory === "function"
        ? maybeControlsOrFactory
        : syntheticProviderFixture
  if (typeof factory !== "function") invalid("the fixture factory must be a function")
  const rawControls = typeof factoryOrControls === "function" ? maybeControlsOrFactory : factoryOrControls
  const checked = checkControls(rawControls)
  if (maybeVerifier !== undefined && typeof maybeVerifier !== "function") invalid("the trust verifier must be a function")
  const { options: frozenOptions, mcpStatus: frozenMcpStatus } = checked
  const reference = deepFreeze(clone(FIXTURE_REFERENCE))
  const spec: ExtendedCatalogFixtureSpec = deepFreeze({
    plugin: reference.plugin,
    accounts: [],
    state: clone(reference.state),
    inputs: clone(reference.inputs) as Record<string, Record<string, unknown>>,
    expectedEffects: clone(reference.expectedEffects) as SyntheticProviderFixtureSpec["expectedEffects"],
    answerAsk: catalogAnswerAsk,
    fetch: catalogFixtureFetch,
    ...(frozenOptions === undefined ? {} : { options: clone(frozenOptions) }),
    ...(frozenMcpStatus === undefined ? {} : { mcpStatus: clone(frozenMcpStatus) }),
  })
  const fixture = factory(spec as SyntheticProviderFixtureSpec)
  if (maybeVerifier !== undefined) {
    if (!maybeVerifier(fixture)) {
      invalid("the supplied factory result is not trusted by the matching public factory; pass the same public factory with its own verifier")
    }
  } else if (factory === syntheticProviderFixture) {
    if (!isTrustedSyntheticFixture(fixture)) invalid("the pinned public factory returned an untrusted fixture")
  } else if (isTrustedSyntheticFixture(fixture)) {
    invalid("an injected local wrapper factory returned a fixture trusted by the local kit, so its hidden callbacks cannot be verified; pass the public factory directly or a separately loaded public factory")
  }
  assertReferenceMatch(fixture, reference, frozenOptions, frozenMcpStatus)
  if (
    spec.plugin !== reference.plugin ||
    canonical(spec.accounts) !== canonical(reference.accounts) ||
    canonical(spec.state) !== canonical(reference.state) ||
    canonical(spec.inputs) !== canonical(reference.inputs) ||
    canonical(spec.expectedEffects) !== canonical(reference.expectedEffects) ||
    spec.answerAsk !== catalogAnswerAsk ||
    spec.fetch !== catalogFixtureFetch
  ) {
    invalid("the supplied spec was mutated during factory creation")
  }
  if (frozenOptions !== undefined && (spec.options === undefined || canonical(spec.options) !== canonical(frozenOptions))) {
    invalid("the supplied spec options were mutated during factory creation")
  }
  if (frozenMcpStatus !== undefined && (spec.mcpStatus === undefined || canonical(spec.mcpStatus) !== canonical(frozenMcpStatus))) {
    invalid("the supplied spec mcpStatus was mutated during factory creation")
  }
  if (canonical(FIXTURE_REFERENCE) !== canonical(reference)) {
    invalid("the immutable fixture reference was mutated during factory creation")
  }
  return fixture
}

/** The trusted programmatic fixture, consumable by the public conformance surface. */
export const catalogSyntheticFixture: SyntheticProviderFixture = createFixture()
