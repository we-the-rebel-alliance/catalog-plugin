/**
 * The two wire requests the catalog accepts, and the status answer it relays.
 *
 * A read request is the contract's own `BrokerRequest` (contract §14): `consumer` is the grant key, and
 * `package`, `version` and `manifestHash` describe the source's installed manifest. `isBrokerRequest` checks it,
 * refusing unknown keys and a request without a consumer.
 *
 * An act request names the plugin's action instead of its source. The preview carries the caller's input; the commit
 * carries the plan id the target's preview answered and the host-signed grant for that plan. The request is kept
 * separate from the RPC envelope: the envelope is OpenCode's, and the grant inside this request is the target plugin's,
 * never the catalog's.
 */
import { isBrokerRequest } from "@we-the-rebel-alliance/plugin-contract/catalog"
import { TESTED_OPENCODE } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { OptionScope } from "./grants.ts"

/** A value checked, or every problem with it. */
type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problems: readonly string[] }

/** The fields every act request carries, beside the action. */
interface ActBase {
  readonly package: string
  readonly version: string
  readonly manifestHash: string
  /** The grant key: who previews and commits. */
  readonly consumer: string
  /** The target action, such as `acme.messages.send`. */
  readonly action: string
  /** The target account alias; absent for a plugin's one default account. */
  readonly account?: string
}

/** A preview request: the action's input, checked by the target plugin. */
interface ActPreviewRequest extends ActBase {
  readonly input?: Readonly<Record<string, unknown>>
}

/** A commit request: the plan the target's preview answered, and the host-signed grant for it. */
interface ActCommitRequest extends ActBase {
  readonly planId: string
  /** The target's grant; absent is refused by the contract's `act` before any target call. */
  readonly grant?: string
}

const HASH = /^sha256:[0-9a-f]{64}$/
const PREVIEW_KEYS = new Set(["package", "version", "manifestHash", "consumer", "action", "account", "input"])
const COMMIT_KEYS = new Set(["package", "version", "manifestHash", "consumer", "action", "account", "planId", "grant"])

const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

function fieldText(value: unknown, key: string, problems: string[]): string | undefined {
  if (typeof value !== "string" || value.length === 0) {
    problems.push(`${key} must be a non-empty string`)
    return undefined
  }
  return value
}

/** The fields every act request shares; undefined while a problem already names them. */
function actBase(value: Record<string, unknown>, problems: string[]): Partial<ActBase> {
  const packageName = fieldText(value.package, "package", problems)
  const version = fieldText(value.version, "version", problems)
  const manifestHash = fieldText(value.manifestHash, "manifestHash", problems)
  if (manifestHash !== undefined && !HASH.test(manifestHash)) problems.push("manifestHash must be sha256: followed by 64 lowercase hex characters")
  const consumer = fieldText(value.consumer, "consumer", problems)
  const action = fieldText(value.action, "action", problems)
  const account = value.account === undefined ? undefined : fieldText(value.account, "account", problems)
  return {
    ...(packageName === undefined ? {} : { package: packageName }),
    ...(version === undefined ? {} : { version }),
    ...(manifestHash === undefined ? {} : { manifestHash }),
    ...(consumer === undefined ? {} : { consumer }),
    ...(action === undefined ? {} : { action }),
    ...(account === undefined ? {} : { account }),
  }
}

/** A preview request, checked strictly: no key outside the request, and an object input. */
export function parseActPreview(value: unknown): Parsed<ActPreviewRequest> {
  if (!plain(value)) return { ok: false, problems: ["the request must be an object"] }
  const problems: string[] = []
  for (const key of Object.keys(value)) if (!PREVIEW_KEYS.has(key)) problems.push(`${key} is not a key a preview request carries`)
  const base = actBase(value, problems)
  const input = value.input
  if (input !== undefined && !plain(input)) problems.push("input must be an object")
  if (problems.length > 0) return { ok: false, problems }
  return {
    ok: true,
    value: { ...(base as ActBase), ...(input === undefined ? {} : { input: input as Readonly<Record<string, unknown>> }) },
  }
}

/** A commit request, checked strictly: no key outside the request, and a plan id and grant to spend. */
export function parseActCommit(value: unknown): Parsed<ActCommitRequest> {
  if (!plain(value)) return { ok: false, problems: ["the request must be an object"] }
  const problems: string[] = []
  for (const key of Object.keys(value)) {
    if (key === "input") problems.push("a commit takes the planId and the grant, not an input")
    else if (!COMMIT_KEYS.has(key)) problems.push(`${key} is not a key a commit request carries`)
  }
  const base = actBase(value, problems)
  const planId = fieldText(value.planId, "planId", problems)
  const grant = value.grant === undefined ? undefined : fieldText(value.grant, "grant", problems)
  if (problems.length > 0) return { ok: false, problems }
  return { ok: true, value: { ...(base as ActBase), planId: planId as string, ...(grant === undefined ? {} : { grant }) } }
}

/** Re-exported so one module names the read request's checker. */
export { isBrokerRequest }

/** One read request using the `options.grants` shape (without host-authority `grantId`, `selection`, `cacheKey`). */
export interface LegacyBrokerRequest {
  readonly package: string
  readonly version: string
  readonly manifestHash: string
  readonly consumer: string
  readonly source: string
  readonly account?: string
  readonly cursor?: string
  readonly since?: string
  readonly limit?: number
  readonly thumbnails?: true
  readonly scope?: OptionScope
  readonly params?: Readonly<Record<string, unknown>>
  readonly pick?: readonly string[]
}

const LEGACY_REQUEST_KEYS = new Set([
  "package",
  "version",
  "manifestHash",
  "consumer",
  "source",
  "account",
  "cursor",
  "since",
  "limit",
  "thumbnails",
  "scope",
  "params",
  "pick",
])

/** True when `request` has the `options.grants` broker read request shape and no unknown keys. */
export function isLegacyBrokerRequest(request: unknown): request is LegacyBrokerRequest {
  if (!plain(request)) return false
  for (const key of Object.keys(request)) if (!LEGACY_REQUEST_KEYS.has(key)) return false
  for (const key of ["package", "version", "consumer", "source"] as const) {
    const value = request[key]
    if (typeof value !== "string" || value.length === 0) return false
  }
  if (typeof request.manifestHash !== "string" || !HASH.test(request.manifestHash)) return false
  if (request.account !== undefined && (typeof request.account !== "string" || request.account.length === 0)) return false
  if (request.cursor !== undefined && (typeof request.cursor !== "string" || request.cursor.length === 0)) return false
  if (request.since !== undefined && (typeof request.since !== "string" || request.since.length === 0)) return false
  if (request.limit !== undefined && !(typeof request.limit === "number" && Number.isInteger(request.limit) && request.limit > 0)) return false
  if (request.thumbnails !== undefined && request.thumbnails !== true) return false
  if (request.scope !== undefined) {
    if (!plain(request.scope)) return false
    for (const [key, values] of Object.entries(request.scope)) {
      if (key.trim() === "" || key === "__proto__" || key === "constructor" || key === "prototype") return false
      if (typeof values === "string" && values.trim() !== "") continue
      if (!Array.isArray(values) || values.length === 0 || values.some((entry) => typeof entry !== "string" || entry.trim() === "")) return false
    }
  }
  if (request.params !== undefined && !plain(request.params)) return false
  if (request.pick !== undefined && !(Array.isArray(request.pick) && request.pick.every((value) => typeof value === "string"))) return false
  return true
}

/** The account states a status answer reports (contract §5). */
const STATES = new Set(["ready", "needs_sign_in", "error"])
const FIXES = new Set(["sign_in", "settings", "provider_admin", "none"])
const STATUS_IDENTITY_MAX = 320
const STATUS_REASON_MAX = 160
const STATUS_KEYS = new Set(["name", "version", "host", "state", "accounts", "unguardedAgents", "nextStep"])
const HOST_KEYS = new Set(["version", "range", "tested", "note"])
const ACCOUNT_KEYS = new Set(["alias", "state", "integrationID", "server", "credentials", "owner", "reason", "shortfalls", "disabledSources"])
const CREDENTIAL_KEYS = new Set(["credentialID", "active", "email", "workspace", "user"])
const SHORTFALL_KEYS = new Set(["what", "fix", "signIn"])
const statusText = (value: unknown, max = STATUS_IDENTITY_MAX): value is string => typeof value === "string" && value.length > 0 && value.length <= max

type Sources = readonly { readonly id: string }[]

export function validDisabledSources(value: unknown, sources?: Sources): value is string[] {
  return Array.isArray(value) && value.length > 0 && new Set(value).size === value.length &&
    value.every((id) => statusText(id) && id.trim() === id && !/\p{Cc}/u.test(id) &&
      (sources === undefined || sources.some((source) => source.id === id)))
}

/** Only the keys a status object defines; an unknown key would relay untrusted content the contract does not name. */
function unknownKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, where: string, problems: string[]): void {
  for (const key of Object.keys(value)) if (!allowed.has(key)) problems.push(`${where} carries the unknown key ${key}`)
}

/**
 * A target plugin's `status` answer, checked strictly against the shape contract §11 defines. The catalog relays it;
 * it does not invent one, and a status it cannot read is reported as refused rather than guessed.
 */
export function checkStatus(value: unknown, sources?: Sources): { readonly ok: true; readonly status: unknown } | { readonly ok: false; readonly code: "SCHEMA_VIOLATION"; readonly message: string } {
  const problems: string[] = []
  if (!plain(value)) problems.push("status is not an object")
  else {
    unknownKeys(value, STATUS_KEYS, "status", problems)
    if (!statusText(value.name, 320)) problems.push("status.name must be a non-empty string")
    if (!statusText(value.version, 320)) problems.push("status.version must be a non-empty string")
    if (!STATES.has(String(value.state))) problems.push("status.state must be ready, needs_sign_in or error")
    const host = value.host
    if (!plain(host)) problems.push("status.host must be { version, range, tested }")
    else {
      unknownKeys(host, HOST_KEYS, "status.host", problems)
      if (!statusText(host.version, 320)) problems.push("status.host.version must be a non-empty string")
      if (!statusText(host.range, 320)) problems.push("status.host.range must be a non-empty string")
      if (!Array.isArray(host.tested) || host.tested.length > 1 || host.tested.some((entry) => entry !== TESTED_OPENCODE)) {
        problems.push(`status.host.tested must be [] or ["${TESTED_OPENCODE}"]`)
      }
      if (host.note !== undefined && (typeof host.note !== "string" || host.note.length === 0 || host.note.length > 300)) {
        problems.push("status.host.note must be a string of 1 to 300 characters")
      }
    }
    const accounts = value.accounts
    if (!Array.isArray(accounts)) problems.push("status.accounts must be a list")
    else {
      for (const [index, entry] of accounts.entries()) {
        const where = `status.accounts[${index}]`
        if (!plain(entry)) {
          problems.push(`${where} must be an object`)
          break
        }
        unknownKeys(entry, ACCOUNT_KEYS, where, problems)
        if (!statusText(entry.alias, 64)) problems.push(`${where}.alias must be a non-empty string`)
        if (!STATES.has(String(entry.state))) problems.push(`${where}.state must be ready, needs_sign_in or error`)
        if (entry.integrationID !== undefined && !statusText(entry.integrationID)) problems.push(`${where}.integrationID must be a non-empty string of at most ${STATUS_IDENTITY_MAX}`)
        if (entry.server !== undefined && !statusText(entry.server)) problems.push(`${where}.server must be a non-empty string of at most ${STATUS_IDENTITY_MAX}`)
        if (entry.owner !== undefined && !plain(entry.owner)) problems.push(`${where}.owner must be an object`)
        if (entry.disabledSources !== undefined && !validDisabledSources(entry.disabledSources, sources)) {
          problems.push(`${where}.disabledSources must be a non-empty list of unique source ids`)
        }
        if (entry.reason !== undefined && (typeof entry.reason !== "string" || entry.reason.length === 0 || entry.reason.length > STATUS_REASON_MAX)) {
          problems.push(`${where}.reason must be a string of at most ${STATUS_REASON_MAX} characters`)
        }
        if (entry.credentials !== undefined) {
          if (!Array.isArray(entry.credentials) || entry.credentials.length === 0) problems.push(`${where}.credentials must be a non-empty list`)
          else {
            let active = 0
            for (const [credentialIndex, credential] of entry.credentials.entries()) {
              const at = `${where}.credentials[${credentialIndex}]`
              if (!plain(credential)) {
                problems.push(`${at} must be an object`)
                break
              }
              unknownKeys(credential, CREDENTIAL_KEYS, at, problems)
              if (!statusText(credential.credentialID)) problems.push(`${at}.credentialID must be a non-empty string of at most ${STATUS_IDENTITY_MAX}`)
              if (typeof credential.active !== "boolean") problems.push(`${at}.active must be a boolean`)
              else if (credential.active) active++
              for (const key of ["email", "workspace", "user"] as const) {
                if (credential[key] !== undefined && !statusText(credential[key])) problems.push(`${at}.${key} must be a non-empty string of at most ${STATUS_IDENTITY_MAX}`)
              }
            }
            if (active > 1) problems.push(`${where}.credentials has more than one active credential`)
          }
        }
        if (entry.shortfalls !== undefined) {
          if (!Array.isArray(entry.shortfalls) || entry.shortfalls.length === 0) problems.push(`${where}.shortfalls must be a non-empty list`)
          else {
            for (const [shortfallIndex, shortfall] of entry.shortfalls.entries()) {
              const at = `${where}.shortfalls[${shortfallIndex}]`
              if (!plain(shortfall)) {
                problems.push(`${at} must be an object`)
                break
              }
              unknownKeys(shortfall, SHORTFALL_KEYS, at, problems)
              if (!statusText(shortfall.what, STATUS_REASON_MAX)) problems.push(`${at}.what must be a string of 1 to ${STATUS_REASON_MAX} characters`)
              if (!FIXES.has(String(shortfall.fix))) problems.push(`${at}.fix must be sign_in, settings, provider_admin or none`)
              if (shortfall.signIn !== undefined && !plain(shortfall.signIn)) problems.push(`${at}.signIn must be an object`)
            }
          }
        }
      }
    }
    if (!Array.isArray(value.unguardedAgents) || value.unguardedAgents.some((entry) => typeof entry !== "string")) problems.push("status.unguardedAgents must be a list of strings")
    if (!Object.hasOwn(value, "nextStep") || (value.nextStep !== null && typeof value.nextStep !== "string")) problems.push("status.nextStep must be a string or null")
  }
  if (problems.length > 0) return { ok: false, code: "SCHEMA_VIOLATION", message: `SCHEMA_VIOLATION: the status answer breaks contract §11: ${problems[0]}. Next step: report it to the plugin's maintainers.` }
  return { ok: true, status: value }
}
