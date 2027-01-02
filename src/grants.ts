/**
 * Grant record validation and the server-side grant lookup a broker call resolves before a fence.
 *
 * On stock OpenCode the grants are the person's `options.grants`; a host that installs an authority provider returns them
 * for each actual invocation instead. They are never read from caller JSON. What follows describes the provider's records.
 * A grant record names the verified principal and tenant, one consumer, one source **or**
 * action, one account, the confirmed selection or scope, the installed manifest hash, a grant id and revision, and
 * optional canonical UTC ISO expiry and disabled state. The catalog resolves the active grant from the host provider.
 * An ungranted consumer, another identity's grant, another account, another manifest, a stale grant id, an empty or
 * dropped selection, or an expired or disabled grant is refused before any target status or session opens.
 */
import { createHash } from "node:crypto"
import type { ActGrant, Grant } from "@we-the-rebel-alliance/plugin-contract/access"
import { canonicalJson, type SourceItem } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { ReadPolicySelection } from "@we-the-rebel-alliance/plugin-contract/read-policy"
import { refusal, RegisterError } from "@we-the-rebel-alliance/plugin-contract/register"

/** One consumer's consent: the verified principal and tenant, source or action, account, selection and manifest hash. */
export interface GrantSpec {
  readonly consumer: string
  /** The verified host principal this grant belongs to. */
  readonly principal: string
  /** The verified tenant this grant belongs to. */
  readonly tenant: string
  readonly source?: string
  readonly action?: string
  readonly account: string
  /** The confirmed scope map; kept for configuration and converted to an exact restricted selection. */
  readonly scope?: Readonly<Record<string, readonly string[]>>
  /** The discriminated grant selection resolved from `scope` or `selection`. */
  readonly selection?: ReadPolicySelection
  readonly manifestHash: string
  /** The active grant identity; derived from the grant's content when omitted. */
  readonly grantId?: string
  /** The current grant revision; defaults to 1. */
  readonly revision?: number
  /** Optional ISO date-time after which the grant is stale. */
  readonly expiresAt?: string
  readonly disabled?: boolean
}

const HASH = /^sha256:[0-9a-f]{64}$/
const CANONICAL_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const KEYS = new Set(["consumer", "principal", "tenant", "source", "action", "account", "scope", "selection", "manifestHash", "grantId", "revision", "expiresAt", "disabled"])
const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** True only for the exact canonical UTC ISO date-time that `Date.prototype.toISOString()` writes. */
function isCanonicalIso(value: string): boolean {
  if (!CANONICAL_ISO.test(value)) return false
  const millis = Date.parse(value)
  return Number.isFinite(millis) && new Date(millis).toISOString() === value
}

function optionError(problem: string): Error {
  return new Error(`OPTIONS_INVALID: grants ${problem}. Next step: fix the grant record supplied by the trusted host authority provider.`)
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") throw optionError(`${where} must be a non-empty string`)
  return value
}

/** An empty string, list, or object anywhere in a selection or parameter value is refused. */
function emptyValueProblem(value: unknown, where: string): string | undefined {
  if (typeof value === "string") return value.length === 0 ? `${where} must not be empty` : undefined
  if (Array.isArray(value)) {
    if (value.length === 0) return `${where} must not be empty`
    for (const [index, entry] of value.entries()) {
      const problem = emptyValueProblem(entry, `${where}[${index}]`)
      if (problem !== undefined) return problem
    }
    return undefined
  }
  if (plain(value)) {
    const keys = Object.keys(value)
    if (keys.length === 0) return `${where} must not be empty`
    for (const key of keys) {
      const problem = emptyValueProblem(value[key], `${where}.${key}`)
      if (problem !== undefined) return problem
    }
  }
  return undefined
}

/** A scope map as the contract reads it: keys to non-empty lists of non-empty strings. */
function scopeOf(value: unknown, where: string): Readonly<Record<string, readonly string[]>> {
  if (!plain(value)) throw optionError(`${where} must be an object`)
  const entries = Object.entries(value)
  if (entries.length === 0) throw optionError(`${where} must name at least one scope key, or be omitted for the whole source`)
  const scope: Record<string, readonly string[]> = {}
  for (const [key, values] of entries) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(key)) throw optionError(`${where}.${key} is not a declared scope key name`)
    if (!Array.isArray(values) || values.length === 0 || values.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
      throw optionError(`${where}.${key} must be a non-empty list of non-empty strings`)
    }
    scope[key] = [...values] as string[]
  }
  return scope
}

/** A discriminated grant selection: whole, or restricted with non-empty declared values. */
function selectionOfOption(value: unknown, where: string): ReadPolicySelection {
  if (!plain(value)) throw optionError(`${where} must be { kind: "whole" } or { kind: "restricted", values }`)
  if (value.kind === "whole") {
    if (Object.keys(value).some((key) => key !== "kind")) throw optionError(`${where} carries no other field for a whole selection`)
    return { kind: "whole" }
  }
  if (value.kind === "restricted") {
    if (Object.keys(value).some((key) => key !== "kind" && key !== "values")) throw optionError(`${where} carries only kind and values`)
    if (!plain(value.values)) throw optionError(`${where}.values must be an object`)
    if (Object.keys(value.values).length === 0) throw optionError(`${where}.values must name at least one restriction`)
    const empty = emptyValueProblem(value.values, `${where}.values`)
    if (empty !== undefined) throw optionError(empty)
    return { kind: "restricted", values: structuredClone(value.values) }
  }
  throw optionError(`${where}.kind must be whole or restricted`)
}

/** The canonical restricted selection a configured scope map names, or whole when absent. */
export function selectionFor(grant: GrantSpec): ReadPolicySelection {
  if (grant.selection !== undefined) return structuredClone(grant.selection)
  if (grant.scope !== undefined) return { kind: "restricted", values: structuredClone(grant.scope) as Record<string, unknown> }
  return { kind: "whole" }
}

/** The active grant id: explicit, or a stable digest of the consent record's bound fields. */
export function grantIdFor(grant: GrantSpec): string {
  if (grant.grantId !== undefined) return grant.grantId
  const selection = selectionFor(grant)
  const digest = createHash("sha256")
    .update(
      canonicalJson({
        consumer: grant.consumer,
        principal: grant.principal,
        tenant: grant.tenant,
        ...(grant.source === undefined ? {} : { source: grant.source }),
        ...(grant.action === undefined ? {} : { action: grant.action }),
        account: grant.account,
        manifestHash: grant.manifestHash,
        selection,
      }),
      "utf8",
    )
    .digest("hex")
  return `grn_${digest.slice(0, 32)}`
}

/** The active grant revision, defaulting to one. */
export function revisionFor(grant: GrantSpec): number {
  return grant.revision ?? 1
}

/** Validate one trusted host-supplied list of grant records. */
export function parseGrants(raw: unknown): readonly GrantSpec[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw optionError("must be a list")
  return raw.map((entry, index) => {
    const where = `[${index}]`
    if (!plain(entry)) throw optionError(`${where} must be an object`)
    for (const key of Object.keys(entry)) if (!KEYS.has(key)) throw optionError(`${where} carries ${key}`)
    const consumer = text(entry.consumer, `${where}.consumer`)
    const principal = text(entry.principal, `${where}.principal`)
    const tenant = text(entry.tenant, `${where}.tenant`)
    const account = text(entry.account, `${where}.account`)
    const manifestHash = text(entry.manifestHash, `${where}.manifestHash`)
    if (!HASH.test(manifestHash)) throw optionError(`${where}.manifestHash must be sha256: followed by 64 lowercase hex characters`)
    const source = entry.source === undefined ? undefined : text(entry.source, `${where}.source`)
    const action = entry.action === undefined ? undefined : text(entry.action, `${where}.action`)
    if ((source === undefined) === (action === undefined)) throw optionError(`${where} must name exactly one of source and action`)
    if (entry.scope !== undefined && entry.selection !== undefined) throw optionError(`${where} names both scope and selection`)
    const scope = entry.scope === undefined ? undefined : scopeOf(entry.scope, `${where}.scope`)
    const selection = entry.selection === undefined ? (scope === undefined ? { kind: "whole" as const } : { kind: "restricted" as const, values: structuredClone(scope) as Record<string, unknown> }) : selectionOfOption(entry.selection, `${where}.selection`)
    if (action !== undefined && selection.kind === "restricted") throw optionError(`${where} gives scope or selection to an action grant`)
    const grantId = entry.grantId === undefined ? undefined : text(entry.grantId, `${where}.grantId`)
    if (grantId !== undefined && grantId.length > 320) throw optionError(`${where}.grantId must be at most 320 characters`)
    const revision = entry.revision
    if (revision !== undefined && !(typeof revision === "number" && Number.isInteger(revision) && revision >= 0)) throw optionError(`${where}.revision must be a non-negative integer`)
    const expiresAt = entry.expiresAt === undefined ? undefined : text(entry.expiresAt, `${where}.expiresAt`)
    if (expiresAt !== undefined && !isCanonicalIso(expiresAt)) {
      throw optionError(`${where}.expiresAt must be the exact canonical UTC ISO date-time written by Date.prototype.toISOString()`)
    }
    const disabled = entry.disabled
    if (disabled !== undefined && typeof disabled !== "boolean") throw optionError(`${where}.disabled must be a boolean`)
    const grant: GrantSpec = {
      consumer,
      principal,
      tenant,
      ...(source === undefined ? {} : { source }),
      ...(action === undefined ? {} : { action }),
      account,
      selection,
      manifestHash,
      ...(grantId === undefined ? {} : { grantId }),
      revision: revision ?? 1,
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(disabled === true ? { disabled: true } : {}),
    }
    return { ...grant, grantId: grantIdFor(grant) }
  })
}

/** True when the grant names an expiry at or before `now`; a malformed date is stale. */
function isExpired(grant: { readonly expiresAt?: string }, now: number): boolean {
  return grant.expiresAt !== undefined && !(Date.parse(grant.expiresAt) > now)
}

function expiredRefusal(consumer: string, target: string): RegisterError {
  return new RegisterError(
    refusal("PERMISSION_DENIED", `the grant for ${consumer} on ${target} has expired`, "Ask the person to grant it again."),
  )
}

interface ReadGrantRef {
  readonly consumer: string
  readonly principal: string
  readonly tenant: string
  readonly source: string
  readonly account: string
  readonly manifestHash: string
  readonly grantId: string
}

/**
 * The active read grant for these exact references, checked before any status or session:
 * consumer, verified principal, tenant, source, manifest, account and grant id must match one configured grant, and
 * it must be enabled and unexpired.
 */
export function checkReadGrant(grants: readonly GrantSpec[], request: ReadGrantRef, now: number): GrantSpec {
  const named = grants.filter(
    (grant) =>
      grant.consumer === request.consumer &&
      grant.principal === request.principal &&
      grant.tenant === request.tenant &&
      grant.source === request.source,
  )
  if (named.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `no grant for ${request.consumer} on ${request.source} for this verified caller`, "Ask the person to grant this consumer the source, then read again."))
  }
  const current = named.filter((grant) => grant.manifestHash === request.manifestHash)
  if (current.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `the grant for ${request.consumer} on ${request.source} was for another manifest`, "Ask the person to review the installed manifest and grant it again."))
  }
  const granted = current.find((grant) => grantIdFor(grant) === request.grantId)
  if (granted === undefined) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `the grant for ${request.consumer} on ${request.source} is stale or unknown`, "Read the current grant again; do not reuse an old grant id."))
  }
  if (granted.account !== request.account) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `the grant for ${request.consumer} on ${request.source} is for another account`, `Ask the person to grant ${request.account}, or read the granted account.`))
  }
  if (granted.disabled === true) {
    throw new RegisterError(refusal("SOURCE_DISABLED", `${request.source} is turned off for ${request.consumer}`, "Turn the grant on again to read it."))
  }
  if (isExpired(granted, now)) throw expiredRefusal(request.consumer, request.source)
  return granted
}

interface ActGrantRef {
  readonly consumer: string
  readonly principal: string
  readonly tenant: string
  readonly action: string
  readonly manifestHash: string
}

/**
 * Refuse a preview or commit before the target's status or any session is touched: the verified caller must have an
 * enabled, unexpired grant for the action and installed manifest hash. The account check stays in `actGrant` after
 * alias resolution.
 */
export function precheckActGrant(grants: readonly GrantSpec[], request: ActGrantRef, now: number): void {
  const named = grants.filter(
    (grant) =>
      grant.consumer === request.consumer &&
      grant.principal === request.principal &&
      grant.tenant === request.tenant &&
      grant.action === request.action,
  )
  if (named.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `no grant for ${request.consumer} on ${request.action} for this verified caller`, "Ask the person to grant this consumer the action, then preview it again."))
  }
  const current = named.filter((grant) => grant.manifestHash === request.manifestHash)
  if (current.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `the grant for ${request.consumer} on ${request.action} was for another manifest`, "Ask the person to review the installed manifest and grant it again."))
  }
  const enabled = current.filter((grant) => grant.disabled !== true)
  if (enabled.length === 0) {
    throw new RegisterError(refusal("SOURCE_DISABLED", `${request.action} is turned off for ${request.consumer}`, "Turn the grant on again to act on it."))
  }
  if (!enabled.some((grant) => !isExpired(grant, now))) throw expiredRefusal(request.consumer, request.action)
}

/** The one act grant a consumer's preview or commit runs under. */
export function actGrant(
  grants: readonly GrantSpec[],
  request: ActGrantRef & { readonly account: string },
  now: number,
): ActGrant {
  const named = grants.filter(
    (grant) =>
      grant.consumer === request.consumer &&
      grant.principal === request.principal &&
      grant.tenant === request.tenant &&
      grant.action === request.action,
  )
  if (named.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `no grant for ${request.consumer} on ${request.action} for this verified caller`, "Ask the person to grant this consumer the action, then preview it again."))
  }
  const current = named.filter((grant) => grant.manifestHash === request.manifestHash)
  if (current.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `the grant for ${request.consumer} on ${request.action} was for another manifest`, "Ask the person to review the installed manifest and grant it again."))
  }
  const account = current.filter((grant) => grant.account === request.account)
  if (account.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `the grant for ${request.consumer} on ${request.action} is for another account`, `Ask the person to grant ${request.account}, or act on the granted account.`))
  }
  const enabled = account.filter((grant) => grant.disabled !== true)
  if (enabled.length === 0) {
    throw new RegisterError(refusal("SOURCE_DISABLED", `${request.action} is turned off for ${request.consumer}`, "Turn the grant on again to act on it."))
  }
  if (!enabled.some((grant) => !isExpired(grant, now))) throw expiredRefusal(request.consumer, request.action)
  return { consumer: request.consumer, action: request.action, account: request.account, manifestHash: request.manifestHash }
}

/** Keep an exact scalar or query distinct from a list of identifiers. */
export type OptionScope = Readonly<Record<string, string | readonly string[]>>

/** One consumer's consent configured through `options.grants` on plain OpenCode. */
export interface OptionGrantSpec {
  readonly consumer: string
  readonly source?: string
  readonly action?: string
  readonly account: string
  /** The confirmed scope; absent means the whole source. */
  readonly scope?: OptionScope
  readonly manifestHash: string
  readonly expiresAt?: string
  readonly disabled?: boolean
}

const OPTION_KEYS = new Set(["consumer", "source", "action", "account", "scope", "manifestHash", "expiresAt", "disabled"])

function grantsOptionError(problem: string): Error {
  return new Error(`OPTIONS_INVALID: options.grants ${problem}. Next step: fix the plugin's grants option.`)
}

function optionText(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") throw grantsOptionError(`${where} must be a non-empty string`)
  return value
}

/** Stock scopes preserve the exact bytes of non-empty strings and the order of opaque lists. */
function optionScopeOf(value: unknown, where: string): OptionScope | undefined {
  if (value === undefined) return undefined
  if (!plain(value)) throw grantsOptionError(`${where} must be an object`)
  const scope: Record<string, string | readonly string[]> = {}
  for (const [key, values] of Object.entries(value)) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(key) || key === "constructor" || key === "prototype") throw grantsOptionError(`${where} has an invalid key`)
    if (typeof values === "string" && values.trim() !== "") {
      scope[key] = values
      continue
    }
    if (!Array.isArray(values) || values.length === 0 || values.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
      throw grantsOptionError(`${where}.${key} must be a non-empty string or list of non-empty strings`)
    }
    scope[key] = [...values] as string[]
  }
  return Object.keys(scope).length === 0 ? undefined : scope
}

/** Validate `options.grants` from plugin options; a malformed grant refuses setup with `OPTIONS_INVALID`. */
export function optionGrantsOf(options: Readonly<Record<string, unknown>>): readonly OptionGrantSpec[] {
  const raw = options.grants
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw grantsOptionError("must be a list")
  return raw.map((entry, index) => {
    const where = `[${index}]`
    if (!plain(entry)) throw grantsOptionError(`${where} must be an object`)
    for (const key of Object.keys(entry)) if (!OPTION_KEYS.has(key)) throw grantsOptionError(`${where} carries ${key}`)
    const consumer = optionText(entry.consumer, `${where}.consumer`)
    const account = optionText(entry.account, `${where}.account`)
    const manifestHash = optionText(entry.manifestHash, `${where}.manifestHash`)
    if (!HASH.test(manifestHash)) throw grantsOptionError(`${where}.manifestHash must be sha256: followed by 64 lowercase hex characters`)
    const source = entry.source === undefined ? undefined : optionText(entry.source, `${where}.source`)
    const action = entry.action === undefined ? undefined : optionText(entry.action, `${where}.action`)
    if ((source === undefined) === (action === undefined)) throw grantsOptionError(`${where} must name exactly one of source and action`)
    const scope = optionScopeOf(entry.scope, `${where}.scope`)
    if (action !== undefined && scope !== undefined) throw grantsOptionError(`${where} gives scope to an action grant`)
    const expiresAt = entry.expiresAt === undefined ? undefined : optionText(entry.expiresAt, `${where}.expiresAt`)
    const disabled = entry.disabled
    if (disabled !== undefined && typeof disabled !== "boolean") throw grantsOptionError(`${where}.disabled must be a boolean`)
    return {
      consumer,
      ...(source === undefined ? {} : { source }),
      ...(action === undefined ? {} : { action }),
      account,
      ...(scope === undefined ? {} : { scope }),
      manifestHash,
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(disabled === true ? { disabled: true } : {}),
    }
  })
}

/** Compare sets by membership. Opaque lists and scalar filters keep their exact values. */
function scopeIdentity(scope: OptionScope, declaration: SourceItem["scope"]): string {
  const normalised = { ...scope }
  for (const rule of declaration?.keys ?? []) {
    if (typeof rule !== "string" && rule.kind !== "set") continue
    const key = typeof rule === "string" ? rule : rule.key
    const value = scope[key]
    if (Array.isArray(value)) normalised[key] = [...new Set<string>(value)].sort()
  }
  return canonicalJson(normalised)
}

/** True when every requested scope value is in the grant's scope; an absent grant scope is the whole source. */
function scopeCovers(grant: OptionGrantSpec, scope: OptionScope | undefined, declaration: SourceItem["scope"]): boolean {
  const confirmed = grant.scope
  if (confirmed === undefined) return true
  // A partial consent cannot imply defaults for the missing dimensions.
  if (declaration && declaration.keys.some((rule) => !Object.hasOwn(confirmed, typeof rule === "string" ? rule : rule.key))) {
    return scope !== undefined && scopeIdentity(scope, declaration) === scopeIdentity(confirmed, declaration)
  }
  for (const [key, values] of Object.entries(scope ?? {})) {
    const granted = confirmed[key]
    if (granted === undefined) return false
    const rule = declaration?.keys.find((entry) => (typeof entry === "string" ? entry : entry.key) === key)
    if (typeof values === "string" || typeof granted === "string") {
      if (granted !== values) return false
    } else if (typeof rule === "object" && rule.kind !== "set") {
      if (canonicalJson(granted) !== canonicalJson(values)) return false
    } else {
      if (values.some((value) => !granted.includes(value))) return false
      if ((typeof rule !== "object" || rule.independent !== true || rule.dynamic) && granted.some((value) => !values.includes(value))) return false
    }
  }
  return true
}

/** Refuse a read before touching the target's status or any session when no matching grant is enabled and unexpired. */
export function precheckOptionReadGrant(
  grants: readonly OptionGrantSpec[],
  request: { readonly consumer: string; readonly source: string; readonly manifestHash: string },
  now: number,
): void {
  const named = grants.filter((grant) => grant.consumer === request.consumer && grant.source === request.source)
  if (named.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `no grant for ${request.consumer} on ${request.source}`, "Ask the person to grant this consumer the source, then read again."))
  }
  const current = named.filter((grant) => grant.manifestHash === request.manifestHash)
  if (current.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `the grant for ${request.consumer} on ${request.source} was for another manifest`, "Ask the person to review the installed manifest and grant it again."))
  }
  const enabled = current.filter((grant) => grant.disabled !== true)
  if (enabled.length === 0) {
    throw new RegisterError(refusal("SOURCE_DISABLED", `${request.source} is turned off for ${request.consumer}`, "Turn the grant on again to read it."))
  }
  if (!enabled.some((grant) => !isExpired(grant, now))) throw expiredRefusal(request.consumer, request.source)
}

/** The read grant and effective narrowed scope for an `options.grants` read. */
export function optionReadGrant(
  grants: readonly OptionGrantSpec[],
  request: {
    readonly consumer: string
    readonly source: string
    readonly account: string
    readonly manifestHash: string
    readonly scope?: OptionScope
  },
  now: number,
  declaration?: SourceItem["scope"],
): { readonly grant: Grant; readonly effectiveScope?: OptionScope } {
  const named = grants.filter((grant) => grant.consumer === request.consumer && grant.source === request.source)
  if (named.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `no grant for ${request.consumer} on ${request.source}`, "Ask the person to grant this consumer the source, then read again."))
  }
  const current = named.filter((grant) => grant.manifestHash === request.manifestHash)
  if (current.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `the grant for ${request.consumer} on ${request.source} was for another manifest`, "Ask the person to review the installed manifest and grant it again."))
  }
  const account = current.filter((grant) => grant.account === request.account)
  if (account.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `the grant for ${request.consumer} on ${request.source} is for another account`, `Ask the person to grant ${request.account}, or read the granted account.`))
  }
  const enabled = account.filter((grant) => grant.disabled !== true)
  if (enabled.length === 0) {
    throw new RegisterError(refusal("SOURCE_DISABLED", `${request.source} is turned off for ${request.consumer}`, "Turn the grant on again to read it."))
  }
  const active = enabled.filter((grant) => !isExpired(grant, now))
  if (active.length === 0) throw expiredRefusal(request.consumer, request.source)
  const matching = active.filter((grant) => scopeCovers(grant, request.scope, declaration))
  if (!matching.length) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `the read asks for more of ${request.source} than ${request.consumer} was granted`, "Read within the granted scope, or ask the person to widen it."))
  }
  // Never combine dimensions from separate consents. Omitted keys inherit one unambiguous grant.
  const whole = matching.some((grant) => grant.scope === undefined)
  const selected = whole ? undefined : matching[0]?.scope
  const values = { ...selected, ...request.scope }
  if (!whole && matching.some((grant) => scopeIdentity({ ...grant.scope, ...request.scope }, declaration) !== scopeIdentity(values, declaration))) {
    throw new RegisterError(refusal("PERMISSION_DENIED", "several granted selections match this read", "Specify the intended scope."))
  }
  // The account and operation fence uses the contract's list form. The target receives the original typed values.
  const scope = selected === undefined ? undefined : Object.fromEntries(
    Object.entries(selected).map(([key, value]) => [key, typeof value === "string" ? [value] : [...value]]),
  )
  return {
    grant: { consumer: request.consumer, source: request.source, account: request.account, ...(scope === undefined ? {} : { scope }), manifestHash: request.manifestHash },
    ...(Object.keys(values).length === 0 ? {} : { effectiveScope: structuredClone(values) }),
  }
}

/** Refuse an action preview or commit before status or session when no matching `options.grants` entry is enabled and unexpired. */
export function precheckOptionActGrant(
  grants: readonly OptionGrantSpec[],
  request: { readonly consumer: string; readonly action: string; readonly manifestHash: string },
  now: number,
): void {
  const named = grants.filter((grant) => grant.consumer === request.consumer && grant.action === request.action)
  if (named.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `no grant for ${request.consumer} on ${request.action}`, "Ask the person to grant this consumer the action, then preview it again."))
  }
  const current = named.filter((grant) => grant.manifestHash === request.manifestHash)
  if (current.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `the grant for ${request.consumer} on ${request.action} was for another manifest`, "Ask the person to review the installed manifest and grant it again."))
  }
  const enabled = current.filter((grant) => grant.disabled !== true)
  if (enabled.length === 0) {
    throw new RegisterError(refusal("SOURCE_DISABLED", `${request.action} is turned off for ${request.consumer}`, "Turn the grant on again to act on it."))
  }
  if (!enabled.some((grant) => !isExpired(grant, now))) throw expiredRefusal(request.consumer, request.action)
}

/** The one act grant from `options.grants` for an action preview or commit. */
export function optionActGrant(
  grants: readonly OptionGrantSpec[],
  request: { readonly consumer: string; readonly action: string; readonly account: string; readonly manifestHash: string },
  now: number,
): ActGrant {
  const named = grants.filter((grant) => grant.consumer === request.consumer && grant.action === request.action)
  if (named.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `no grant for ${request.consumer} on ${request.action}`, "Ask the person to grant this consumer the action, then preview it again."))
  }
  const current = named.filter((grant) => grant.manifestHash === request.manifestHash)
  if (current.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `the grant for ${request.consumer} on ${request.action} was for another manifest`, "Ask the person to review the installed manifest and grant it again."))
  }
  const account = current.filter((grant) => grant.account === request.account)
  if (account.length === 0) {
    throw new RegisterError(refusal("PERMISSION_DENIED", `the grant for ${request.consumer} on ${request.action} is for another account`, `Ask the person to grant ${request.account}, or act on the granted account.`))
  }
  const enabled = account.filter((grant) => grant.disabled !== true)
  if (enabled.length === 0) {
    throw new RegisterError(refusal("SOURCE_DISABLED", `${request.action} is turned off for ${request.consumer}`, "Turn the grant on again to act on it."))
  }
  if (!enabled.some((grant) => !isExpired(grant, now))) throw expiredRefusal(request.consumer, request.action)
  return { consumer: request.consumer, action: request.action, account: request.account, manifestHash: request.manifestHash }
}
