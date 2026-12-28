/**
 * Automatic read-only grants derived from connected accounts (never actions).
 *
 * Connecting an account grants read-only access on every declared `events` and `snapshot` source of that plugin to
 * the allowed consumer background workers (`memory`, `decisions` and `artifacts`). No plugin is named or exempted
 * here; every installed plugin is discovered dynamically. Explicit `options.grants` entries always take precedence
 * (`disabled: true` wins).
 *
 * Safety invariants:
 * - Only background workers over RPC may use an auto-grant (`call.door === "rpc"`, never tool or Code Mode calls),
 *   and the calling session must be strictly fenced with `DENY_ALL` first, only explicit read-only rules after it,
 *   and matching consumer worker role metadata.
 * - Platform boundary: stock OpenCode 2.6.x does not supply cryptographic caller plugin identity on `ctx.rpc`, so
 *   session metadata and `sessionID` are defense-in-depth rather than cryptographic attestation against a peer plugin
 *   with direct RPC access. Hosts requiring cryptographic caller identity should install a trusted host authority.
 * - Consent is per source and based strictly on cost facts (cost class, unit prices, and daily limit), never on a
 *   hash of the whole manifest. Only what was agreed is stored: one record per `(consumer, package, source, account)`
 *   holding `connectionId` (from the host via `resolveActiveConnectionId`) and `agreedCost`. Pauses are computed on
 *   demand and never stored. Free sources always run; new records or a new `connectionId` agree at the current cost;
 *   same `connectionId` with an equal or lower cost runs without modifying the record; same `connectionId` with a
 *   higher cost or loosened/removed daily limit pauses that single source with zero writes to the agreed record.
 *   `needs_sign_in` alone never ends a pause. When the host returns no `connectionId`, the last known one counts,
 *   a pause stays, and `catalog.status` says so.
 * - The store uses `catalog.autoGrants.v2` (version 3); the legacy `catalog.autoGrants.v1` store is read once on
 *   migration and never modified, so rolling back keeps the previous version's store intact.
 * - A single unreadable agreed record closes only its own source, never the whole store.
 * - Disconnecting removes the active ledger entry and aborts in-flight reads for that `(package, account)`.
 * - A corrupt store envelope stays closed and is never overwritten.
 */
import type { Grant } from "@we-the-rebel-alliance/plugin-contract/access"
import type { CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import { refusal, RegisterError, type MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import type { OptionGrantSpec } from "./grants.ts"
import type { CallHost } from "./host/broker.ts"
import {
  costIncreaseBetween,
  parseStoredCostFacts,
  sourceCostFactsOf,
  type SourceCostFacts,
} from "./source-cost.ts"

/** Consumers eligible for automatic connection-derived read grants. */
export type AutoGrantConsumer = "memory" | "decisions" | "artifacts"

export const ALLOWED_AUTO_CONSUMERS: readonly AutoGrantConsumer[] = ["memory", "decisions", "artifacts"]
const ALLOWED_AUTO_CONSUMER_SET: ReadonlySet<string> = new Set(ALLOWED_AUTO_CONSUMERS)

export const AUTO_GRANTS_STORAGE_KEY = "catalog.autoGrants.v2"
export const AUTO_GRANTS_LEGACY_STORAGE_KEY = "catalog.autoGrants.v1"
export const AUTO_GRANTS_RECONCILE_INTERVAL_MS = 300_000
export const AUTO_GRANTS_RECONCILE_CONCURRENCY = 4
export const AUTO_GRANTS_RECONCILE_DEBOUNCE_MS = 250
export const AUTO_GRANTS_STATUS_TIMEOUT_MS = 10_000

const AUTO_GRANT_OPTION_KEYS = new Set(["enabled", "consumers"])
export const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])
const SHA256_RE = /^sha256:[0-9a-f]{64}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/
const SAFE_READ_ACTION_RE = /^[a-z0-9][a-z0-9_-]*\.[a-z0-9][a-z0-9_.-]*$/
const LEGACY_PAUSED_REASON = "previous price unknown"
const UNREADABLE_RECORD_REASON = "stored agreement unreadable"
const STATUS_REASON_MAX = 160
const plain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Validated `options.autoGrants` configuration. */
export interface AutoGrantsConfig {
  readonly enabled: boolean
  readonly consumers: readonly AutoGrantConsumer[]
}

/** One durable connection-derived read grant stored under `AUTO_GRANTS_STORAGE_KEY`. */
export interface AutoGrantEntry {
  readonly consumer: AutoGrantConsumer
  readonly package: string
  readonly pluginName: string
  readonly source: string
  readonly kind: "events" | "snapshot"
  readonly account: string
  /** Lasting provider owner id pinned beside `account`, when reported by live status. */
  readonly ownerId?: string
  readonly manifestHash: string
  /** Present on legacy v1/v2 records only; v3 compares per-source `agreedCost` instead. */
  readonly consentHash?: string
  readonly status: "active" | "needs_reconsent"
  readonly createdAt: string
  readonly updatedAt: string
}

/** Live ready account state derived from a plugin's status answer and host connection lookup. */
export interface ReadyAccountState {
  readonly ownerId?: string
  /** Active host connection id returned by `resolveActiveConnectionId`, when available. */
  readonly connectionId?: string
}

/** Per-account state derived from one plugin's live `status` answer. */
export interface ParsedStatusAccounts {
  readonly readyAccountOwners: ReadonlyMap<string, ReadyAccountState>
  readonly readyAccounts: ReadonlySet<string>
}

/** Durable per-`(consumer, package, source, account)` agreed cost record (no pause state is persisted). */
export interface AgreedSourceRecord {
  readonly consumer: AutoGrantConsumer
  readonly package: string
  readonly source: string
  readonly account: string
  /** Active host connection id when agreed; omitted when the host reported none. */
  readonly connectionId?: string
  /** Cost facts agreed for this connection; omitted for a paused v6 row (stays paused until a new connection). */
  readonly agreedCost?: SourceCostFacts
  readonly updatedAt: string
}

interface UnreadableAgreedSource {
  readonly consumer: AutoGrantConsumer
  readonly package: string
  readonly source: string
  readonly account: string
  readonly connectionId?: string
  readonly raw: unknown
}

interface PauseNotice {
  readonly pluginName: string
  readonly source: string
  readonly account: string
  readonly reason: string
  readonly noConnectionId: boolean
}

/** Minimal durable storage interface compatible with OpenCode 2.6.7 `context.storage`. */
export interface AutoGrantStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

/** Minimal session record read directly from the host to verify a background-worker caller. */
export interface CallerSessionInfo {
  readonly permissions?: ReadonlyArray<{
    readonly action?: string
    readonly resource?: string
    readonly effect?: string
  }>
  readonly metadata?: unknown
}

export type CallerSessionReader = (sessionID: string) => Promise<CallerSessionInfo | undefined>

function autoGrantsOptionError(problem: string): Error {
  return new Error(`OPTIONS_INVALID: options.autoGrants ${problem}. Next step: fix the plugin's autoGrants option.`)
}

/** Parse and validate `options.autoGrants`, defaulting to `{ enabled: true, consumers: ["memory", "decisions", "artifacts"] }`. */
export function parseAutoGrantsOption(options: Readonly<Record<string, unknown>>): AutoGrantsConfig {
  if (!Object.hasOwn(options, "autoGrants") || options.autoGrants === undefined) {
    return { enabled: true, consumers: [...ALLOWED_AUTO_CONSUMERS] }
  }
  const raw = options.autoGrants
  if (!plain(raw)) throw autoGrantsOptionError("must be an object")
  for (const key of Object.keys(raw)) {
    if (!AUTO_GRANT_OPTION_KEYS.has(key)) throw autoGrantsOptionError(`carries unknown key ${key}`)
  }
  let enabled = true
  if (Object.hasOwn(raw, "enabled") && raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") throw autoGrantsOptionError("enabled must be a boolean")
    enabled = raw.enabled
  }
  let consumers: readonly AutoGrantConsumer[] = [...ALLOWED_AUTO_CONSUMERS]
  if (Object.hasOwn(raw, "consumers") && raw.consumers !== undefined) {
    if (!Array.isArray(raw.consumers)) throw autoGrantsOptionError("consumers must be a list")
    const seen = new Set<AutoGrantConsumer>()
    for (const [index, entry] of raw.consumers.entries()) {
      if (typeof entry !== "string" || !ALLOWED_AUTO_CONSUMER_SET.has(entry)) {
        throw autoGrantsOptionError(`consumers[${index}] must be one of ${ALLOWED_AUTO_CONSUMERS.join(", ")}`)
      }
      seen.add(entry as AutoGrantConsumer)
    }
    consumers = [...seen]
  }
  return { enabled, consumers }
}

/** True when `consumer` is eligible for an automatic connection-derived read grant. */
export function allowedAutoConsumerFor(config: AutoGrantsConfig, consumer: string): consumer is AutoGrantConsumer {
  if (!config.enabled) return false
  if (!ALLOWED_AUTO_CONSUMER_SET.has(consumer)) return false
  return config.consumers.includes(consumer as AutoGrantConsumer)
}

/** True when explicit `options.grants` governs this `(consumer, source)` pair (including `disabled: true`). */
export function hasExplicitReadGrant(grants: readonly OptionGrantSpec[], consumer: string, source: string): boolean {
  return grants.some((grant) => grant.consumer === consumer && grant.source === source)
}

/** Build the exact set of read-only permission actions permitted on a worker session for one target read. */
export function allowedWorkerActionsFor(pluginName: string, sourceMethod?: string): ReadonlySet<string> {
  const actions = new Set<string>([
    "catalog.broker_read",
    `${pluginName}.status`,
    `${pluginName}.read`,
    `${pluginName}.events_list`,
    `${pluginName}.snapshot_read`,
  ])
  if (typeof sourceMethod === "string") {
    if (sourceMethod.includes(".")) {
      if (SAFE_READ_ACTION_RE.test(sourceMethod) && sourceMethod.startsWith(`${pluginName}.`)) {
        actions.add(sourceMethod)
      }
    } else if (/^[a-z0-9][a-z0-9_-]*$/.test(sourceMethod)) {
      actions.add(`${pluginName}.${sourceMethod}`)
    }
  }
  return actions
}

/**
 * Enforce OpenCode last-match-wins fencing strictly:
 * rule 0 must be `DENY_ALL`, and every later rule must either deny or allow an explicit read-only action
 * (never wildcards, `ask`, or unrelated actions such as `bash`).
 */
function isFencedReadOnlySession(
  permissions: CallerSessionInfo["permissions"],
  allowedActions: ReadonlySet<string>,
): boolean {
  if (!Array.isArray(permissions) || permissions.length === 0) return false
  const first = permissions[0]
  if (first?.action !== "*" || first?.resource !== "*" || first?.effect !== "deny") return false
  for (let index = 1; index < permissions.length; index += 1) {
    const rule = permissions[index]
    if (!plain(rule) || typeof rule.action !== "string" || typeof rule.resource !== "string") return false
    if (rule.effect === "deny") continue
    if (rule.effect !== "allow") return false
    if (rule.action.includes("*") || rule.action.includes("?")) return false
    if (!SAFE_READ_ACTION_RE.test(rule.action)) return false
    if (!allowedActions.has(rule.action)) return false
  }
  return true
}

function hasConsumerWorkerMetadata(metadata: unknown, consumer: AutoGrantConsumer): boolean {
  if (!plain(metadata)) return false
  if (consumer === "memory") {
    const section = metadata.memory
    return plain(section) && section.role === "source-sync"
  }
  if (consumer === "artifacts") {
    const section = metadata.artifacts
    return plain(section) && section.role === "source-sync"
  }
  const section = metadata.decisions
  return plain(section) && section.role === "source-broker"
}

/**
 * Enforce that an automatic connection grant is used only by the named consumer's background worker over RPC,
 * never by a model tool call or Code Mode script, and never from an unfenced or widened session.
 */
export async function assertAutoGrantCaller(
  call: Pick<MethodCall, "door" | "sessionID">,
  sessionReader: CallerSessionReader | undefined,
  consumer: AutoGrantConsumer,
  allowedActions: ReadonlySet<string> = new Set(["catalog.broker_read"]),
): Promise<void> {
  if (call.door !== "rpc") {
    throw new RegisterError(
      refusal(
        "PERMISSION_DENIED",
        "automatic connection grants may only be used by the consumer's background worker over RPC, never from a tool call",
        "Let the background worker collect the source, or add an explicit options.grants entry.",
      ),
    )
  }
  if (sessionReader === undefined) {
    throw new RegisterError(
      refusal(
        "PERMISSION_DENIED",
        "cannot verify the calling session for an automatic connection grant",
        "Run on a host that exposes session.get, or add an explicit options.grants entry.",
      ),
    )
  }
  const session = await sessionReader(call.sessionID).catch(() => undefined)
  if (
    session === undefined ||
    !isFencedReadOnlySession(session.permissions, allowedActions) ||
    !hasConsumerWorkerMetadata(session.metadata, consumer)
  ) {
    throw new RegisterError(
      refusal(
        "PERMISSION_DENIED",
        `automatic connection grant for ${consumer} requires a fenced background worker session`,
        "Call broker_read from the consumer's fenced background worker session, or add an explicit options.grants entry.",
      ),
    )
  }
}

function normalizeOwnerId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || FORBIDDEN_KEYS.has(trimmed)) return undefined
  return trimmed
}

function normalizeConnectionId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return undefined
  }
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 512 || FORBIDDEN_KEYS.has(trimmed)) return undefined
  return trimmed
}

/**
 * Extract ready accounts (with optional owner id) from a plugin's live `status` answer.
 * Conflicting duplicate entries for the same alias fail closed (the alias is omitted).
 */
export function accountStatesFromStatus(status: unknown): ParsedStatusAccounts {
  const byAlias = new Map<
    string,
    {
      readonly states: Set<string>
      readonly ownerIds: Set<string>
      sawOwnerId: boolean
      sawMissingOwnerId: boolean
      invalidOwner: boolean
    }
  >()
  if (!plain(status)) {
    return { readyAccountOwners: new Map(), readyAccounts: new Set() }
  }
  const accounts = status.accounts
  if (!Array.isArray(accounts)) {
    return { readyAccountOwners: new Map(), readyAccounts: new Set() }
  }
  for (const entry of accounts) {
    if (!plain(entry)) continue
    if (typeof entry.alias !== "string") continue
    const alias = entry.alias.trim()
    if (alias === "" || FORBIDDEN_KEYS.has(alias)) continue
    const state = typeof entry.state === "string" ? entry.state : "unknown"
    let bucket = byAlias.get(alias)
    if (bucket === undefined) {
      bucket = {
        states: new Set(),
        ownerIds: new Set(),
        sawOwnerId: false,
        sawMissingOwnerId: false,
        invalidOwner: false,
      }
      byAlias.set(alias, bucket)
    }
    bucket.states.add(state)
    if (!Object.hasOwn(entry, "owner") || entry.owner === undefined) {
      bucket.sawMissingOwnerId = true
      continue
    }
    if (!plain(entry.owner) || !Object.hasOwn(entry.owner, "id") || typeof entry.owner.id !== "string") {
      bucket.invalidOwner = true
      continue
    }
    const trimmed = entry.owner.id.trim()
    if (trimmed.length === 0 || FORBIDDEN_KEYS.has(trimmed)) {
      bucket.invalidOwner = true
      continue
    }
    bucket.sawOwnerId = true
    bucket.ownerIds.add(trimmed)
  }
  const readyAccountOwners = new Map<string, ReadyAccountState>()
  for (const [alias, bucket] of byAlias) {
    if (bucket.states.size !== 1 || !bucket.states.has("ready")) continue
    if (bucket.invalidOwner || bucket.ownerIds.size > 1 || (bucket.sawOwnerId && bucket.sawMissingOwnerId)) continue
    const ownerId = bucket.ownerIds.size === 1 ? [...bucket.ownerIds][0] : undefined
    readyAccountOwners.set(alias, {
      ...(ownerId === undefined ? {} : { ownerId }),
    })
  }
  return {
    readyAccountOwners,
    readyAccounts: new Set(readyAccountOwners.keys()),
  }
}

/**
 * Extract account aliases reporting `state === "ready"` from a plugin's status answer, along with each
 * account's lasting `owner.id` and active credential id when present. Conflicting duplicate entries fail closed.
 */
export function readyAccountStatesFromStatus(status: unknown): ReadonlyMap<string, ReadyAccountState> {
  return accountStatesFromStatus(status).readyAccountOwners
}

/**
 * Extract account aliases reporting `state === "ready"` from a plugin's status answer.
 * Conflicting duplicate entries for the same alias fail closed (the alias is omitted).
 */
export function readyAccountsFromStatus(status: unknown): ReadonlySet<string> {
  return accountStatesFromStatus(status).readyAccounts
}

function entryKey(consumer: string, packageName: string, source: string, account: string): string {
  return `${consumer}\u0000${packageName}\u0000${source}\u0000${account}`
}

function sourceCostKey(consumer: string, packageName: string, source: string, account: string): string {
  return `${consumer}\u0000${packageName}\u0000${source}\u0000${account}`
}

function consentKey(consumer: string, packageName: string): string {
  return `${consumer}\u0000${packageName}`
}

function readKey(packageName: string, account: string, source: string): string {
  return `${packageName}\u0000${account}\u0000${source}`
}

const isConsumer = (value: unknown): value is AutoGrantConsumer =>
  typeof value === "string" && ALLOWED_AUTO_CONSUMER_SET.has(value)
const isNonEmptyText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && !FORBIDDEN_KEYS.has(value.trim())
const isExactNonEmptyText = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value === value.trim() && !FORBIDDEN_KEYS.has(value)
const isSha256 = (value: unknown): value is string => typeof value === "string" && SHA256_RE.test(value)
const isIsoStamp = (value: unknown): value is string => {
  if (typeof value !== "string" || !ISO_RE.test(value)) return false
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) return false
  const canonical = new Date(ms).toISOString()
  return value === canonical || `${value.slice(0, -1)}.000Z` === canonical
}

function parseStoredEntry(item: unknown, version: 1 | 2 | 3): AutoGrantEntry | undefined {
  if (!plain(item)) return undefined
  if (!isConsumer(item.consumer)) return undefined
  if (item.kind !== "events" && item.kind !== "snapshot") return undefined
  if (item.status !== "active" && item.status !== "needs_reconsent") return undefined
  if (
    !isNonEmptyText(item.package) ||
    !isNonEmptyText(item.pluginName) ||
    !isNonEmptyText(item.source) ||
    !isNonEmptyText(item.account) ||
    !isSha256(item.manifestHash) ||
    !isIsoStamp(item.createdAt) ||
    !isIsoStamp(item.updatedAt)
  ) {
    return undefined
  }
  let consentHash: string | undefined
  if (version === 1 || version === 2) {
    if (!isSha256(item.consentHash)) return undefined
    consentHash = item.consentHash
  } else if (Object.hasOwn(item, "consentHash") && item.consentHash !== undefined) {
    if (!isSha256(item.consentHash)) return undefined
    consentHash = item.consentHash
  }
  let ownerId: string | undefined
  if (Object.hasOwn(item, "ownerId") && item.ownerId !== undefined) {
    if (!isExactNonEmptyText(item.ownerId)) return undefined
    ownerId = item.ownerId
  }
  return {
    consumer: item.consumer,
    package: item.package,
    pluginName: item.pluginName,
    source: item.source,
    kind: item.kind,
    account: item.account,
    ...(ownerId !== undefined ? { ownerId } : {}),
    manifestHash: item.manifestHash,
    ...(consentHash !== undefined ? { consentHash } : {}),
    status: item.status,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }
}

function parseStoredLegacyConsent(item: unknown): {
  readonly consumer: AutoGrantConsumer
  readonly package: string
  readonly approvedConsentHash?: string
  readonly reconsentConsentHash?: string
  readonly updatedAt: string
} | undefined {
  if (!plain(item)) return undefined
  if (!isConsumer(item.consumer)) return undefined
  if (!isNonEmptyText(item.package) || !isIsoStamp(item.updatedAt)) return undefined
  if (item.approvedConsentHash !== undefined && !isSha256(item.approvedConsentHash)) return undefined
  if (item.reconsentConsentHash !== undefined && !isSha256(item.reconsentConsentHash)) return undefined
  if (item.approvedConsentHash === undefined && item.reconsentConsentHash === undefined) return undefined
  return {
    consumer: item.consumer,
    package: item.package,
    ...(item.approvedConsentHash !== undefined ? { approvedConsentHash: item.approvedConsentHash } : {}),
    ...(item.reconsentConsentHash !== undefined ? { reconsentConsentHash: item.reconsentConsentHash } : {}),
    updatedAt: item.updatedAt,
  }
}

function parseStoredAgreedSource(item: unknown): AgreedSourceRecord | undefined {
  if (!plain(item)) return undefined
  if (!isConsumer(item.consumer)) return undefined
  if (
    !isNonEmptyText(item.package) ||
    !isNonEmptyText(item.source) ||
    !isNonEmptyText(item.account) ||
    !isIsoStamp(item.updatedAt)
  ) {
    return undefined
  }
  let connectionId: string | undefined
  if (Object.hasOwn(item, "connectionId") && item.connectionId !== undefined) {
    connectionId = normalizeConnectionId(item.connectionId)
    if (connectionId === undefined) return undefined
  }
  let agreedCost: SourceCostFacts | undefined
  if (Object.hasOwn(item, "agreedCost") && item.agreedCost !== undefined) {
    agreedCost = parseStoredCostFacts(item.agreedCost)
    if (agreedCost === undefined) return undefined
  }
  return {
    consumer: item.consumer,
    package: item.package,
    source: item.source,
    account: item.account,
    ...(connectionId !== undefined ? { connectionId } : {}),
    ...(agreedCost !== undefined ? { agreedCost } : {}),
    updatedAt: item.updatedAt,
  }
}

function extractRecordIdentity(item: unknown): {
  readonly consumer: AutoGrantConsumer
  readonly package: string
  readonly source: string
  readonly account: string
  readonly connectionId?: string
} | undefined {
  if (!plain(item)) return undefined
  if (!isConsumer(item.consumer)) return undefined
  if (!isNonEmptyText(item.package) || !isNonEmptyText(item.source) || !isNonEmptyText(item.account)) return undefined
  const connectionId = Object.hasOwn(item, "connectionId") ? normalizeConnectionId(item.connectionId) : undefined
  return {
    consumer: item.consumer,
    package: item.package,
    source: item.source,
    account: item.account,
    ...(connectionId !== undefined ? { connectionId } : {}),
  }
}

function parseStoredState(
  raw: unknown,
  stamp: string,
  allowLegacy: boolean,
): {
  readonly entries: AutoGrantEntry[]
  readonly agreedSources: AgreedSourceRecord[]
  readonly unreadableSources: UnreadableAgreedSource[]
  readonly corrupt: boolean
  readonly migratedFromLegacy: boolean
} {
  if (raw === undefined || raw === null) {
    return {
      entries: [],
      agreedSources: [],
      unreadableSources: [],
      corrupt: false,
      migratedFromLegacy: false,
    }
  }
  const allowedVersion = allowLegacy
    ? plain(raw) && (raw.version === 1 || raw.version === 2)
    : plain(raw) && raw.version === 3
  if (!plain(raw) || !allowedVersion || !Array.isArray(raw.entries)) {
    return {
      entries: [],
      agreedSources: [],
      unreadableSources: [],
      corrupt: true,
      migratedFromLegacy: false,
    }
  }
  const version = raw.version as 1 | 2 | 3
  let corrupt = false
  const entries: AutoGrantEntry[] = []
  const seenEntries = new Set<string>()
  for (const item of raw.entries) {
    const parsed = parseStoredEntry(item, version)
    if (parsed === undefined) {
      corrupt = true
      continue
    }
    const key = entryKey(parsed.consumer, parsed.package, parsed.source, parsed.account)
    if (seenEntries.has(key)) {
      corrupt = true
      continue
    }
    seenEntries.add(key)
    entries.push(parsed)
  }

  const agreedSources = new Map<string, AgreedSourceRecord>()
  const unreadableSources = new Map<string, UnreadableAgreedSource>()

  if (version === 3) {
    if (!Array.isArray(raw.agreedSources)) {
      corrupt = true
    } else {
      for (const item of raw.agreedSources) {
        const parsed = parseStoredAgreedSource(item)
        if (parsed === undefined) {
          const identity = extractRecordIdentity(item)
          if (identity === undefined) {
            corrupt = true
            continue
          }
          const sKey = sourceCostKey(identity.consumer, identity.package, identity.source, identity.account)
          agreedSources.delete(sKey)
          unreadableSources.set(sKey, { ...identity, raw: item })
          continue
        }
        const key = sourceCostKey(parsed.consumer, parsed.package, parsed.source, parsed.account)
        if (unreadableSources.has(key) || agreedSources.has(key)) {
          agreedSources.delete(key)
          unreadableSources.set(key, {
            consumer: parsed.consumer,
            package: parsed.package,
            source: parsed.source,
            account: parsed.account,
            ...(parsed.connectionId !== undefined ? { connectionId: parsed.connectionId } : {}),
            raw: item,
          })
          continue
        }
        agreedSources.set(key, parsed)
      }
    }
    return {
      entries,
      agreedSources: [...agreedSources.values()],
      unreadableSources: [...unreadableSources.values()],
      corrupt,
      migratedFromLegacy: false,
    }
  }

  // Migrate v1/v2 stores written by catalog-plugin <= 0.0.0-beta.6 (read-only from catalog.autoGrants.v1).
  // - Active rows get no paused record, so their first v7 reconcile agrees at today's price.
  // - Paused rows get a record without agreedCost: free sources resume automatically; paid sources stay paused until a new connectionId.
  // - Accounts with no row in the v6 store count as new.
  if (version === 2) {
    if (!Array.isArray(raw.consentState)) {
      corrupt = true
    } else {
      const seenConsent = new Set<string>()
      for (const item of raw.consentState) {
        const parsed = parseStoredLegacyConsent(item)
        if (parsed === undefined) {
          corrupt = true
          continue
        }
        const key = consentKey(parsed.consumer, parsed.package)
        if (seenConsent.has(key)) {
          corrupt = true
          continue
        }
        seenConsent.add(key)
      }
    }
  }

  for (const entry of entries) {
    if (entry.status !== "needs_reconsent") continue
    const sKey = sourceCostKey(entry.consumer, entry.package, entry.source, entry.account)
    agreedSources.set(sKey, {
      consumer: entry.consumer,
      package: entry.package,
      source: entry.source,
      account: entry.account,
      updatedAt: entry.updatedAt || stamp,
    })
  }

  return {
    entries,
    agreedSources: [...agreedSources.values()],
    unreadableSources: [],
    corrupt,
    migratedFromLegacy: true,
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export interface AutoGrantCheckout {
  readonly grant: Grant
  /** Lasting provider owner id pinned on the checked-out entry, when known. */
  readonly ownerId?: string
  readonly signal: AbortSignal
  release(): void
}

export interface AutoGrantLedger {
  readonly config: AutoGrantsConfig
  /** Load persisted entries from durable storage; safe to call concurrently and repeatedly. */
  load(): Promise<void>
  /** Reconcile one installed plugin against its currently ready account aliases and optional owner/connection state. */
  reconcileTarget(
    target: CatalogPlugin,
    readyAccounts: ReadonlySet<string>,
    readyAccountOwners?: ReadonlyMap<string, ReadyAccountState>,
  ): Promise<void>
  /** Reconcile every installed plugin and revoke entries for removed plugins or disconnected accounts. */
  reconcileAll(host: Pick<CallHost, "listing" | "status" | "connectionId">): Promise<void>
  /** Verify an active auto-grant (reconciling live status first) and register an abort handle for the read. */
  checkout(input: {
    readonly consumer: AutoGrantConsumer
    readonly target: CatalogPlugin
    readonly source: string
    readonly account: string
    readonly readyAccounts: ReadonlySet<string>
    readonly readyAccountOwners?: ReadonlyMap<string, ReadyAccountState>
    readonly ownerId?: string
    readonly callSignal: AbortSignal
  }): Promise<AutoGrantCheckout>
  /** Snapshot of durable ledger entries (metadata only; never content or credentials). */
  list(): readonly AutoGrantEntry[]
  /** Plain-language problems for `catalog.status` when any source is paused or the store is corrupt. */
  statusProblems(): readonly string[]
  /** Abort in-flight reads and delete all persisted entries for `(package, account)` (e.g. on owner mismatch). */
  revokeAccount(packageName: string, account: string): Promise<void>
  /** Abort all in-flight reads for a disconnected `(package, account)`. */
  abortAccount(packageName: string, account: string): void
  /** Abort all in-flight reads for a plugin package (used when status fails during reconcile). */
  abortPackage(packageName: string): void
  /** Abort all in-flight auto-grant reads (used during plugin dispose). */
  abortAll(): void
}

/** Build the durable connection-derived read grant ledger backed by `context.storage`. */
export function createAutoGrantLedger(options: {
  readonly config: AutoGrantsConfig
  readonly storage: AutoGrantStorage | undefined
  readonly now?: () => number
  readonly statusTimeoutMs?: number
  readonly isExplicitlyGoverned?: (consumer: string, source: string) => boolean
  readonly onError?: (error: unknown) => void
}): AutoGrantLedger {
  const now = options.now ?? Date.now
  const statusTimeoutMs = options.statusTimeoutMs ?? AUTO_GRANTS_STATUS_TIMEOUT_MS
  const isExplicitlyGoverned = options.isExplicitlyGoverned ?? (() => false)
  const entries = new Map<string, AutoGrantEntry>()
  const agreedSources = new Map<string, AgreedSourceRecord>()
  const unreadableSources = new Map<string, UnreadableAgreedSource>()
  const pauseNotices = new Map<string, PauseNotice>()
  const activeReads = new Map<string, Set<AbortController>>()
  const packageEpoch = new Map<string, number>()
  let globalEpoch = 0
  let loaded = false
  let loadPromise: Promise<void> | undefined
  let corruptLedger = false
  let persistDirty = false
  let queue: Promise<void> = Promise.resolve()
  let persistChain: Promise<void> = Promise.resolve()

  const bumpPackageEpoch = (packageName: string): void => {
    packageEpoch.set(packageName, (packageEpoch.get(packageName) ?? 0) + 1)
  }

  const runExclusive = async <T>(fn: () => Promise<T>): Promise<T> => {
    const previous = queue
    let release!: () => void
    queue = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }

  const persist = async (): Promise<void> => {
    if (corruptLedger) return
    const storage = options.storage
    if (storage === undefined) return
    const snapshot = {
      version: 3,
      entries: [...entries.values()],
      agreedSources: [
        ...agreedSources.values(),
        ...[...unreadableSources.values()].map((item) => item.raw),
      ],
    }
    persistDirty = true
    const next = persistChain.then(() => storage.set(AUTO_GRANTS_STORAGE_KEY, snapshot))
    persistChain = next.catch(() => undefined)
    try {
      await next
      persistDirty = false
    } catch (error) {
      persistDirty = true
      throw error
    }
  }

  const abortAccount = (packageName: string, account: string): void => {
    const prefix = `${packageName}\u0000${account}\u0000`
    for (const [key, set] of [...activeReads.entries()]) {
      if (!key.startsWith(prefix)) continue
      for (const controller of set) {
        controller.abort(new Error("account disconnected"))
      }
      activeReads.delete(key)
    }
  }

  const abortSource = (packageName: string, account: string, source: string): void => {
    const key = readKey(packageName, account, source)
    const set = activeReads.get(key)
    if (set === undefined) return
    for (const controller of set) {
      controller.abort(new Error("source paused"))
    }
    activeReads.delete(key)
  }

  const abortPackage = (packageName: string): void => {
    bumpPackageEpoch(packageName)
    const prefix = `${packageName}\u0000`
    for (const [key, set] of [...activeReads.entries()]) {
      if (!key.startsWith(prefix)) continue
      for (const controller of set) {
        controller.abort(new Error("account status unavailable"))
      }
      activeReads.delete(key)
    }
  }

  const abortAll = (): void => {
    globalEpoch += 1
    for (const set of activeReads.values()) {
      for (const controller of set) controller.abort(new Error("catalog disposed"))
    }
    activeReads.clear()
  }

  const load = async (): Promise<void> => {
    if (loaded) return
    if (loadPromise !== undefined) return loadPromise
    loadPromise = (async () => {
      if (options.storage === undefined) {
        loaded = true
        return
      }
      try {
        const currentRaw = await options.storage.get(AUTO_GRANTS_STORAGE_KEY)
        const hasCurrent = currentRaw !== undefined && currentRaw !== null
        const raw = hasCurrent ? currentRaw : await options.storage.get(AUTO_GRANTS_LEGACY_STORAGE_KEY)
        const parsed = parseStoredState(raw, new Date(now()).toISOString(), !hasCurrent)
        corruptLedger = parsed.corrupt
        for (const record of parsed.agreedSources) {
          agreedSources.set(sourceCostKey(record.consumer, record.package, record.source, record.account), record)
        }
        for (const item of parsed.unreadableSources) {
          unreadableSources.set(sourceCostKey(item.consumer, item.package, item.source, item.account), item)
        }
        for (const entry of parsed.entries) {
          entries.set(entryKey(entry.consumer, entry.package, entry.source, entry.account), entry)
        }
        if (parsed.migratedFromLegacy && !corruptLedger) {
          persistDirty = true
        }
        loaded = true
      } finally {
        // Leave loaded = false when storage.get fails so a transient failure fails closed and never overwrites stored state.
        loadPromise = undefined
      }
    })()
    return loadPromise
  }

  const revokeAccountLocked = async (packageName: string, account: string): Promise<void> => {
    bumpPackageEpoch(packageName)
    abortAccount(packageName, account)
    let deleted = false
    for (const [key, entry] of [...entries.entries()]) {
      if (entry.package === packageName && entry.account === account) {
        entries.delete(key)
        deleted = true
      }
    }
    if (!corruptLedger && (deleted || persistDirty)) {
      await persist().catch((error) => {
        options.onError?.(error)
      })
    }
  }

  const revokeAccount = async (packageName: string, account: string): Promise<void> => {
    bumpPackageEpoch(packageName)
    abortAccount(packageName, account)
    await runExclusive(() => revokeAccountLocked(packageName, account))
  }

  const liveOwnerFor = (
    readyAccountOwners: ReadonlyMap<string, ReadyAccountState> | undefined,
    account: string,
  ): string | undefined => {
    if (readyAccountOwners === undefined) return undefined
    return normalizeOwnerId(readyAccountOwners.get(account)?.ownerId)
  }

  const reconcileTargetLocked = async (
    target: CatalogPlugin,
    readyAccounts: ReadonlySet<string>,
    readyAccountOwners?: ReadonlyMap<string, ReadyAccountState>,
  ): Promise<void> => {
    await load()
    const pluginName = target.manifest.plugin.name
    const packageName = target.package
    const readSources = new Map<string, { readonly kind: "events" | "snapshot"; readonly costFacts: SourceCostFacts }>()
    for (const source of target.manifest.sources) {
      if (source.kind === "events" || source.kind === "snapshot") {
        readSources.set(source.id, { kind: source.kind, costFacts: sourceCostFactsOf(source) })
      }
    }
    const stamp = new Date(now()).toISOString()
    let storeChanged = false
    let memChanged = false
    const accountsToAbort = new Set<string>()
    const sourcesToAbort: Array<{ readonly account: string; readonly source: string }> = []

    // Prune agreed records for removed sources, disallowed consumers, or sources governed by explicit options.grants.
    for (const [key, record] of [...agreedSources.entries()]) {
      if (record.package !== packageName) continue
      const stillAllowed = allowedAutoConsumerFor(options.config, record.consumer)
      const explicit = isExplicitlyGoverned(record.consumer, record.source)
      if (!readSources.has(record.source) || !stillAllowed || explicit) {
        agreedSources.delete(key)
        pauseNotices.delete(key)
        storeChanged = true
      }
    }
    for (const [key, item] of [...unreadableSources.entries()]) {
      if (item.package !== packageName) continue
      const stillAllowed = allowedAutoConsumerFor(options.config, item.consumer)
      const explicit = isExplicitlyGoverned(item.consumer, item.source)
      if (!readSources.has(item.source) || !stillAllowed || explicit) {
        unreadableSources.delete(key)
        pauseNotices.delete(key)
        storeChanged = true
      }
    }

    // Remove entries that are no longer ready, removed from the manifest, disallowed, explicitly governed, or changed owner.
    for (const [key, entry] of [...entries.entries()]) {
      if (entry.package !== packageName) continue
      const sourceInfo = readSources.get(entry.source)
      const stillAllowed = allowedAutoConsumerFor(options.config, entry.consumer)
      const explicit = isExplicitlyGoverned(entry.consumer, entry.source)
      if (!readyAccounts.has(entry.account) || sourceInfo === undefined || !stillAllowed || explicit) {
        entries.delete(key)
        pauseNotices.delete(key)
        accountsToAbort.add(entry.account)
        storeChanged = true
        continue
      }
      const hasLiveOwners = readyAccountOwners !== undefined
      const liveOwnerId = liveOwnerFor(readyAccountOwners, entry.account)
      if (hasLiveOwners && entry.ownerId !== undefined && liveOwnerId !== entry.ownerId) {
        entries.delete(key)
        pauseNotices.delete(key)
        accountsToAbort.add(entry.account)
        storeChanged = true
      }
    }

    if (options.config.enabled && !corruptLedger) {
      for (const account of readyAccounts) {
        const ownerId = liveOwnerFor(readyAccountOwners, account)
        const liveConnectionId = normalizeConnectionId(readyAccountOwners?.get(account)?.connectionId)

        for (const consumer of options.config.consumers) {
          if (!allowedAutoConsumerFor(options.config, consumer)) continue

          for (const [source, sourceInfo] of readSources) {
            if (isExplicitlyGoverned(consumer, source)) continue
            const currentCost = sourceInfo.costFacts
            const sKey = sourceCostKey(consumer, packageName, source, account)
            const key = entryKey(consumer, packageName, source, account)
            let desiredStatus: "active" | "needs_reconsent" = "active"
            let pauseReason: string | undefined
            let pauseNoConnId = false

            const unreadable = unreadableSources.get(sKey)
            if (unreadable !== undefined) {
              const newConnectionAfterUnreadable =
                unreadable.connectionId !== undefined &&
                liveConnectionId !== undefined &&
                liveConnectionId !== unreadable.connectionId
              if (newConnectionAfterUnreadable) {
                unreadableSources.delete(sKey)
                agreedSources.set(sKey, {
                  consumer,
                  package: packageName,
                  source,
                  account,
                  connectionId: liveConnectionId,
                  agreedCost: currentCost,
                  updatedAt: stamp,
                })
                storeChanged = true
              } else {
                desiredStatus = "needs_reconsent"
                pauseReason = UNREADABLE_RECORD_REASON
                pauseNoConnId = liveConnectionId === undefined
              }
            } else {
              const prevRecord = agreedSources.get(sKey)
              const isNewConnection =
                prevRecord !== undefined &&
                prevRecord.connectionId !== undefined &&
                liveConnectionId !== undefined &&
                liveConnectionId !== prevRecord.connectionId

              if (currentCost.class === "free") {
                // Free sources always run, whatever the record says.
                if (prevRecord === undefined || isNewConnection) {
                  agreedSources.set(sKey, {
                    consumer,
                    package: packageName,
                    source,
                    account,
                    ...(liveConnectionId !== undefined ? { connectionId: liveConnectionId } : {}),
                    agreedCost: currentCost,
                    updatedAt: stamp,
                  })
                  storeChanged = true
                } else if (prevRecord.connectionId === undefined && liveConnectionId !== undefined) {
                  agreedSources.set(sKey, {
                    ...prevRecord,
                    connectionId: liveConnectionId,
                  })
                  storeChanged = true
                }
              } else if (prevRecord === undefined || isNewConnection) {
                // No record, or the host names another connectionId: agreed at the price that stands there now.
                agreedSources.set(sKey, {
                  consumer,
                  package: packageName,
                  source,
                  account,
                  ...(liveConnectionId !== undefined ? { connectionId: liveConnectionId } : {}),
                  agreedCost: currentCost,
                  updatedAt: stamp,
                })
                storeChanged = true
              } else if (prevRecord.agreedCost === undefined) {
                // Migrated paused row from v6 (no previous price stored): stays paused until a new connectionId.
                desiredStatus = "needs_reconsent"
                pauseReason = LEGACY_PAUSED_REASON
                pauseNoConnId = liveConnectionId === undefined
                if (prevRecord.connectionId === undefined && liveConnectionId !== undefined) {
                  agreedSources.set(sKey, {
                    ...prevRecord,
                    connectionId: liveConnectionId,
                  })
                  storeChanged = true
                }
              } else {
                const increase = costIncreaseBetween(prevRecord.agreedCost, currentCost)
                if (increase === undefined) {
                  // Same connectionId, price as agreed or lower: goes on without changing the agreed record.
                  if (prevRecord.connectionId === undefined && liveConnectionId !== undefined) {
                    agreedSources.set(sKey, {
                      ...prevRecord,
                      connectionId: liveConnectionId,
                    })
                    storeChanged = true
                  }
                } else {
                  // Same connectionId, dearer or limit higher/gone: paused, nothing written to agreedSources.
                  desiredStatus = "needs_reconsent"
                  pauseReason = increase.short
                  pauseNoConnId = liveConnectionId === undefined
                  if (prevRecord.connectionId === undefined && liveConnectionId !== undefined) {
                    agreedSources.set(sKey, {
                      ...prevRecord,
                      connectionId: liveConnectionId,
                    })
                    storeChanged = true
                  }
                }
              }
            }

            if (desiredStatus === "needs_reconsent") {
              pauseNotices.set(key, {
                pluginName,
                source,
                account,
                reason: pauseReason ?? "cost changed",
                noConnectionId: pauseNoConnId,
              })
            } else {
              pauseNotices.delete(key)
            }

            const existing = entries.get(key)
            if (existing === undefined) {
              entries.set(key, {
                consumer,
                package: packageName,
                pluginName,
                source,
                kind: sourceInfo.kind,
                account,
                ...(ownerId !== undefined ? { ownerId } : {}),
                manifestHash: target.hash,
                status: desiredStatus,
                createdAt: stamp,
                updatedAt: stamp,
              })
              if (desiredStatus === "active") storeChanged = true
              else memChanged = true
            } else {
              const hasLiveOwners = readyAccountOwners !== undefined
              const ownerToPin = hasLiveOwners && existing.ownerId === undefined ? ownerId : undefined
              if (
                existing.status !== desiredStatus ||
                existing.manifestHash !== target.hash ||
                ownerToPin !== undefined
              ) {
                const nextEntry: AutoGrantEntry = {
                  consumer,
                  package: packageName,
                  pluginName,
                  source,
                  kind: sourceInfo.kind,
                  account,
                  ...((ownerToPin ?? existing.ownerId) !== undefined ? { ownerId: ownerToPin ?? existing.ownerId } : {}),
                  manifestHash: target.hash,
                  status: desiredStatus,
                  createdAt: existing.createdAt,
                  updatedAt: stamp,
                }
                entries.set(key, nextEntry)
                if (desiredStatus === "needs_reconsent") {
                  memChanged = true
                  if (existing.status !== "needs_reconsent") {
                    sourcesToAbort.push({ account, source })
                  }
                } else {
                  storeChanged = true
                }
              }
            }
          }
        }
      }
    }

    for (const account of accountsToAbort) {
      abortAccount(packageName, account)
    }
    for (const item of sourcesToAbort) {
      abortSource(packageName, item.account, item.source)
    }

    if (storeChanged || memChanged) bumpPackageEpoch(packageName)
    if (!corruptLedger && (storeChanged || persistDirty)) await persist()
  }

  const reconcileTarget = async (
    target: CatalogPlugin,
    readyAccounts: ReadonlySet<string>,
    readyAccountOwners?: ReadonlyMap<string, ReadyAccountState>,
  ): Promise<void> =>
    runExclusive(() => reconcileTargetLocked(target, readyAccounts, readyAccountOwners))

  const reconcileAll = async (host: Pick<CallHost, "listing" | "status" | "connectionId">): Promise<void> => {
    try {
      await load()
    } catch (error) {
      options.onError?.(error)
      abortAll()
      return
    }
    let listing: Awaited<ReturnType<CallHost["listing"]>>
    try {
      listing = await withTimeout(host.listing(), statusTimeoutMs, "catalog listing")
    } catch (error) {
      options.onError?.(error)
      abortAll()
      await runExclusive(async () => {
        abortAll()
        const hadEntries = entries.size > 0
        entries.clear()
        pauseNotices.clear()
        if (!corruptLedger && (hadEntries || persistDirty)) {
          await persist().catch((persistError) => {
            options.onError?.(persistError)
          })
        }
      })
      return
    }
    const installedPackages = new Set(listing.plugins.map((plugin) => plugin.package))
    const candidates = await runExclusive(async () => {
      let changed = false
      for (const [key, entry] of [...entries.entries()]) {
        if (!installedPackages.has(entry.package)) {
          entries.delete(key)
          pauseNotices.delete(key)
          bumpPackageEpoch(entry.package)
          abortAccount(entry.package, entry.account)
          changed = true
        }
      }
      for (const [key, record] of [...agreedSources.entries()]) {
        if (!installedPackages.has(record.package)) {
          agreedSources.delete(key)
          pauseNotices.delete(key)
          changed = true
        }
      }
      for (const [key, item] of [...unreadableSources.entries()]) {
        if (!installedPackages.has(item.package)) {
          unreadableSources.delete(key)
          pauseNotices.delete(key)
          changed = true
        }
      }
      if (!corruptLedger && (changed || persistDirty)) {
        await persist().catch((error) => {
          options.onError?.(error)
        })
      }
      return listing.plugins
        .filter((plugin) => {
          const hasReadSource = plugin.manifest.sources.some((source) => source.kind === "events" || source.kind === "snapshot")
          const hasStored =
            [...entries.values()].some((entry) => entry.package === plugin.package) ||
            [...agreedSources.values()].some((record) => record.package === plugin.package)
          return hasReadSource || hasStored
        })
        .map((plugin) => ({
          plugin,
          epochBefore: packageEpoch.get(plugin.package) ?? 0,
          globalEpochBefore: globalEpoch,
        }))
    })
    const results: Array<
      | PromiseSettledResult<{
          readonly plugin: CatalogPlugin
          readonly parsed: ParsedStatusAccounts
        }>
      | undefined
    > = new Array(candidates.length)
    let nextIndex = 0
    const workerCount = Math.min(AUTO_GRANTS_RECONCILE_CONCURRENCY, candidates.length)
    const workers = Array.from({ length: workerCount }, async () => {
      while (nextIndex < candidates.length) {
        const index = nextIndex
        nextIndex += 1
        const candidate = candidates[index]
        if (candidate === undefined) continue
        if (globalEpoch !== candidate.globalEpochBefore) continue
        const { plugin } = candidate
        try {
          const status = await withTimeout(host.status({ package: plugin.package }), statusTimeoutMs, `${plugin.package} status`)
          const parsed = accountStatesFromStatus(status)
          let readyAccountOwners = parsed.readyAccountOwners
          if (host.connectionId !== undefined && parsed.readyAccounts.size > 0) {
            const enriched = new Map(parsed.readyAccountOwners)
            for (const account of parsed.readyAccounts) {
              const connectionId = await withTimeout(
                host.connectionId({
                  pluginName: plugin.manifest.plugin.name,
                  account,
                  aliases: [account],
                }),
                statusTimeoutMs,
                `${plugin.package} connection`,
              ).catch(() => undefined)
              if (connectionId !== undefined) {
                const prev = enriched.get(account)
                enriched.set(account, { ...(prev ?? {}), connectionId })
              }
            }
            readyAccountOwners = enriched
          }
          results[index] = {
            status: "fulfilled",
            value: {
              plugin,
              parsed: {
                readyAccountOwners,
                readyAccounts: parsed.readyAccounts,
              },
            },
          }
        } catch (reason) {
          results[index] = { status: "rejected", reason }
        }
      }
    })
    await Promise.all(workers)
    await runExclusive(async () => {
      for (let index = 0; index < results.length; index += 1) {
        const result = results[index]
        const candidate = candidates[index]
        if (candidate === undefined || result === undefined) continue
        const pkg = candidate.plugin.package
        if ((packageEpoch.get(pkg) ?? 0) !== candidate.epochBefore || globalEpoch !== candidate.globalEpochBefore) {
          continue
        }
        if (result.status === "rejected") {
          // Short failure: clear active entries while unreachable, keeping agreedSources intact.
          options.onError?.(result.reason)
          abortPackage(pkg)
          let deleted = false
          for (const [key, entry] of [...entries.entries()]) {
            if (entry.package === pkg) {
              entries.delete(key)
              pauseNotices.delete(key)
              deleted = true
            }
          }
          if (!corruptLedger && (deleted || persistDirty)) {
            await persist().catch((error) => {
              options.onError?.(error)
            })
          }
          continue
        }
        await reconcileTargetLocked(
          result.value.plugin,
          result.value.parsed.readyAccounts,
          result.value.parsed.readyAccountOwners,
        ).catch((error) => {
          options.onError?.(error)
        })
      }
    })
  }

  const checkout: AutoGrantLedger["checkout"] = async (input) =>
    runExclusive(async () => {
      await load()
      const hasDirectOwner = Object.hasOwn(input, "ownerId") && input.ownerId !== undefined
      const directOwnerId = hasDirectOwner ? normalizeOwnerId(input.ownerId) : undefined
      const rawMapState = input.readyAccountOwners !== undefined ? input.readyAccountOwners.get(input.account) : undefined
      const hasMapOwnerValue = rawMapState !== undefined && Object.hasOwn(rawMapState, "ownerId") && rawMapState.ownerId !== undefined
      const mapOwnerId = hasMapOwnerValue ? normalizeOwnerId(rawMapState.ownerId) : undefined
      const hasOwnerInfo = hasDirectOwner || input.readyAccountOwners !== undefined
      let effectiveOwners = input.readyAccountOwners
      if (hasMapOwnerValue && mapOwnerId === undefined) {
        await revokeAccountLocked(input.target.package, input.account)
        throw new RegisterError(
          refusal(
            "ACCOUNT_MISMATCH",
            `${input.target.package} account ${input.account} reported a conflicting or invalid owner identity`,
            "Re-read the source afresh for the current signed-in owner.",
          ),
        )
      }
      if (hasDirectOwner) {
        if (directOwnerId === undefined || (hasMapOwnerValue && mapOwnerId !== directOwnerId)) {
          await revokeAccountLocked(input.target.package, input.account)
          throw new RegisterError(
            refusal(
              "ACCOUNT_MISMATCH",
              `${input.target.package} account ${input.account} reported a conflicting or invalid owner identity`,
              "Re-read the source afresh for the current signed-in owner.",
            ),
          )
        }
        if (effectiveOwners === undefined) {
          effectiveOwners = new Map([[input.account, { ownerId: directOwnerId }]])
        } else if (!hasMapOwnerValue) {
          const mergedOwners = new Map(effectiveOwners)
          mergedOwners.set(input.account, { ...rawMapState, ownerId: directOwnerId })
          effectiveOwners = mergedOwners
        }
      }
      const liveOwnerId = hasDirectOwner ? directOwnerId : mapOwnerId

      if (hasOwnerInfo && input.readyAccounts.has(input.account)) {
        let pinnedMismatch = false
        for (const entry of entries.values()) {
          if (entry.package === input.target.package && entry.account === input.account && entry.ownerId !== undefined && entry.ownerId !== liveOwnerId) {
            pinnedMismatch = true
            break
          }
        }
        if (pinnedMismatch) {
          await revokeAccountLocked(input.target.package, input.account)
          throw new RegisterError(
            refusal(
              "ACCOUNT_MISMATCH",
              `${input.target.package} account ${input.account} is now signed in as a different owner`,
              "Re-read the source afresh for the current signed-in owner.",
            ),
          )
        }
      }

      await reconcileTargetLocked(input.target, input.readyAccounts, effectiveOwners)
      if (!input.readyAccounts.has(input.account)) {
        throw new RegisterError(
          refusal(
            "NEEDS_SIGN_IN",
            `${input.target.package} account ${input.account} is not connected`,
            "Connect the account to resume reading this source.",
          ),
        )
      }
      if (corruptLedger) {
        throw new RegisterError(
          refusal(
            "PERMISSION_DENIED",
            "stored automatic grant state is invalid and stays closed",
            "Clear the broken store or add explicit options.grants entries.",
          ),
        )
      }
      const key = entryKey(input.consumer, input.target.package, input.source, input.account)
      const entry = entries.get(key)
      if (entry === undefined) {
        throw new RegisterError(
          refusal(
            "PERMISSION_DENIED",
            `no automatic grant for ${input.consumer} on ${input.source}`,
            "Connect the account or add an explicit options.grants entry.",
          ),
        )
      }
      if (entry.status === "needs_reconsent") {
        const notice = pauseNotices.get(key)
        const why = notice?.reason ?? "cost changed"
        const detail = notice?.noConnectionId ? `${why}; no connection id` : why
        throw new RegisterError(
          refusal(
            "PERMISSION_DENIED",
            `${entry.source} (${entry.account}) is paused (${detail})`,
            `Reconnect ${entry.pluginName} (${entry.account}) to resume.`,
          ),
        )
      }
      const controller = new AbortController()
      const rKey = readKey(input.target.package, input.account, input.source)
      let bucket = activeReads.get(rKey)
      if (bucket === undefined) {
        bucket = new Set()
        activeReads.set(rKey, bucket)
      }
      bucket.add(controller)
      const signal = AbortSignal.any([input.callSignal, controller.signal])
      return {
        grant: {
          consumer: input.consumer,
          source: input.source,
          account: input.account,
          manifestHash: input.target.hash,
        },
        ...(entry.ownerId !== undefined ? { ownerId: entry.ownerId } : {}),
        signal,
        release() {
          const current = activeReads.get(rKey)
          if (current === undefined) return
          current.delete(controller)
          if (current.size === 0) activeReads.delete(rKey)
        },
      }
    })

  const formatPauseLine = (first: PauseNotice, extraCount: number): string => {
    const reason = first.noConnectionId ? `${first.reason}; no connection id` : first.reason
    const suffix = extraCount === 0 ? `. Reconnect ${first.pluginName} to resume.` : ". Reconnect to resume."
    const label = extraCount === 0 ? `${first.pluginName} (${first.source}/${first.account})` : `${first.pluginName} (${first.source}/${first.account}) +${extraCount}`
    const prefix = `${label}: `
    const full = `${prefix}${reason}${suffix}`
    if (full.length <= STATUS_REASON_MAX) return full
    const reasonBudget = STATUS_REASON_MAX - prefix.length - suffix.length
    if (reasonBudget >= 10) {
      return `${prefix}${reason.slice(0, reasonBudget - 1)}…${suffix}`
    }
    const shortPrefix = `${first.pluginName}/${first.account}: `
    const shortBudget = STATUS_REASON_MAX - shortPrefix.length - suffix.length
    if (shortBudget >= 10) {
      return `${shortPrefix}${reason.slice(0, shortBudget - 1)}…${suffix}`
    }
    const fallback = `${first.account}: paused${suffix}`
    return fallback.length <= STATUS_REASON_MAX ? fallback : `${fallback.slice(0, STATUS_REASON_MAX - suffix.length - 1)}…${suffix}`
  }

  const statusProblems = (): readonly string[] => {
    if (!options.config.enabled) return []
    if (corruptLedger) {
      return ["Stored automatic grant state is invalid and stays closed. Clear it or add options.grants."]
    }
    const paused = new Map<string, PauseNotice>()
    for (const notice of pauseNotices.values()) {
      const key = `${notice.source}\u0000${notice.account}`
      if (!paused.has(key)) paused.set(key, notice)
    }
    for (const item of unreadableSources.values()) {
      const key = `${item.source}\u0000${item.account}`
      if (!paused.has(key)) {
        const pluginName = item.source.split(".")[0] || item.package
        paused.set(key, {
          pluginName,
          source: item.source,
          account: item.account,
          reason: UNREADABLE_RECORD_REASON,
          noConnectionId: false,
        })
      }
    }
    for (const record of agreedSources.values()) {
      if (record.agreedCost !== undefined) continue
      const key = `${record.source}\u0000${record.account}`
      if (!paused.has(key)) {
        const pluginName = record.source.split(".")[0] || record.package
        paused.set(key, {
          pluginName,
          source: record.source,
          account: record.account,
          reason: LEGACY_PAUSED_REASON,
          noConnectionId: false,
        })
      }
    }
    if (paused.size === 0) return []
    const items = [...paused.values()]
    const first = items[0]
    if (first === undefined) return []
    return [formatPauseLine(first, items.length - 1)]
  }

  return {
    config: options.config,
    load,
    reconcileTarget,
    reconcileAll,
    checkout,
    list: () => [...entries.values()],
    statusProblems,
    revokeAccount,
    abortAccount,
    abortPackage,
    abortAll,
  }
}

export interface ReconcileScheduler {
  /** Schedule a debounced reconcile; rapid bursts coalesce into one sweep, and mid-sweep calls queue one follow-up. */
  schedule(): void
  /** Run a reconcile immediately (single-flight: joins and queues one follow-up when a sweep is already running). */
  runNow(): Promise<void>
  /** Clear any pending debounce timer, drop queued follow-ups, and prevent further runs. */
  dispose(): void
}

/**
 * Coalesce and debounce auto-grant reconciles so bursts of account or MCP events trigger one sweep after settling,
 * at most one sweep runs at a time, and an event arriving mid-sweep triggers exactly one follow-up.
 */
export function createReconcileScheduler(
  run: () => Promise<void>,
  options?: { readonly debounceMs?: number },
): ReconcileScheduler {
  const debounceMs = options?.debounceMs ?? AUTO_GRANTS_RECONCILE_DEBOUNCE_MS
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight: Promise<void> | undefined
  let pending = false

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const start = (): Promise<void> => {
    if (disposed) return Promise.resolve()
    clearTimer()
    if (inFlight !== undefined) {
      pending = true
      return inFlight
    }
    const loop = (async () => {
      try {
        do {
          pending = false
          await run().catch(() => undefined)
        } while (!disposed && pending)
      } finally {
        inFlight = undefined
      }
    })()
    inFlight = loop
    return loop
  }

  const schedule = (): void => {
    if (disposed) return
    if (inFlight !== undefined) {
      pending = true
      clearTimer()
      return
    }
    clearTimer()
    timer = setTimeout(() => {
      timer = undefined
      void start()
    }, debounceMs)
    timer.unref?.()
  }

  const dispose = (): void => {
    disposed = true
    pending = false
    clearTimer()
  }

  return { schedule, runNow: start, dispose }
}
