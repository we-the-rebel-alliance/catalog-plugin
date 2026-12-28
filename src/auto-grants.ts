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
 *   hash of the whole manifest. Non-cost updates (category, options, descriptions, action inputs, or newly added
 *   sources) never pause a connected source. Only a cost increase pauses that single source while sibling sources
 *   keep running; cheaper prices, moving to free, and new or lower daily limits continue immediately.
 * - A paused paid source stays paused across short failures and restarts until either the source becomes free or
 *   the account gets a real new connection (observed `needs_sign_in` returning to `ready`, or a changed active
 *   `credentialID`). `catalog.status` names every paused service/source, its reason, and a plain next step.
 * - Disconnecting removes the active ledger entry and aborts in-flight reads for that `(package, account)`.
 * - A corrupt store stays closed and is never overwritten.
 */
import type { Grant } from "@we-the-rebel-alliance/plugin-contract/access"
import type { CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import { refusal, RegisterError, type MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import type { OptionGrantSpec } from "./grants.ts"
import type { CallHost } from "./host/broker.ts"
import {
  costFactsEqual,
  costIncreaseBetween,
  parseStoredCostFacts,
  sourceCostFactsOf,
  type SourceCostFacts,
} from "./source-cost.ts"

/** Consumers eligible for automatic connection-derived read grants. */
export type AutoGrantConsumer = "memory" | "decisions" | "artifacts"

export const ALLOWED_AUTO_CONSUMERS: readonly AutoGrantConsumer[] = ["memory", "decisions", "artifacts"]
const ALLOWED_AUTO_CONSUMER_SET: ReadonlySet<string> = new Set(ALLOWED_AUTO_CONSUMERS)

export const AUTO_GRANTS_STORAGE_KEY = "catalog.autoGrants.v1"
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
  /** Present on legacy v1/v2 records only; v3 compares per-source `costFacts` instead. */
  readonly consentHash?: string
  /** Cost facts recorded for this source in v3. */
  readonly costFacts?: SourceCostFacts
  readonly status: "active" | "needs_reconsent"
  /** Concise plain-language reason when `status === "needs_reconsent"`. */
  readonly pauseReason?: string
  readonly createdAt: string
  readonly updatedAt: string
}

/** Live ready account state derived from a plugin's status answer. */
export interface ReadyAccountState {
  readonly ownerId?: string
  /** Active credential id when the account reports exactly one active credential. */
  readonly credentialId?: string
}

/** Per-account state derived from one plugin's live `status` answer. */
export interface ParsedStatusAccounts {
  readonly readyAccountOwners: ReadonlyMap<string, ReadyAccountState>
  readonly readyAccounts: ReadonlySet<string>
  /** Aliases whose status rows unambiguously report `state === "needs_sign_in"`. */
  readonly signedOutAccounts: ReadonlySet<string>
}

interface PausedCostState {
  readonly reason: string
  readonly nextCost: SourceCostFacts
  readonly credentialId?: string
  readonly pausedAt: string
}

/** Durable per-`(consumer, package, source, account)` cost baseline and pause state. */
export interface SourceCostRecord {
  readonly consumer: AutoGrantConsumer
  readonly package: string
  readonly source: string
  readonly account: string
  readonly approvedCost?: SourceCostFacts
  readonly paused?: PausedCostState
  /** Set when migrated from a paused v1/v2 entry whose previous price was not stored. */
  readonly legacyPaused?: boolean
  readonly updatedAt: string
}

interface DisconnectedAccountRecord {
  readonly package: string
  readonly account: string
  readonly observedAt: string
}

interface LegacyPausedPackageRecord {
  readonly consumer: AutoGrantConsumer
  readonly package: string
  readonly updatedAt: string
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

function activeCredentialIdOf(entry: Record<string, unknown>): string | undefined {
  const credentials = entry.credentials
  if (!Array.isArray(credentials)) return undefined
  const activeIds = new Set<string>()
  for (const cred of credentials) {
    if (!plain(cred) || cred.active !== true || typeof cred.credentialID !== "string") continue
    const trimmed = cred.credentialID.trim()
    if (trimmed.length > 0 && !FORBIDDEN_KEYS.has(trimmed)) activeIds.add(trimmed)
  }
  return activeIds.size === 1 ? [...activeIds][0] : undefined
}

/**
 * Extract ready accounts (with optional owner id and active credential id) and unambiguously signed-out accounts
 * (`state === "needs_sign_in"`) from a plugin's live `status` answer.
 */
export function accountStatesFromStatus(status: unknown): ParsedStatusAccounts {
  const byAlias = new Map<
    string,
    {
      readonly states: Set<string>
      readonly ownerIds: Set<string>
      readonly credentialIds: Set<string>
      sawOwnerId: boolean
      sawMissingOwnerId: boolean
      invalidOwner: boolean
    }
  >()
  if (!plain(status)) {
    return { readyAccountOwners: new Map(), readyAccounts: new Set(), signedOutAccounts: new Set() }
  }
  const accounts = status.accounts
  if (!Array.isArray(accounts)) {
    return { readyAccountOwners: new Map(), readyAccounts: new Set(), signedOutAccounts: new Set() }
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
        credentialIds: new Set(),
        sawOwnerId: false,
        sawMissingOwnerId: false,
        invalidOwner: false,
      }
      byAlias.set(alias, bucket)
    }
    bucket.states.add(state)
    const credentialId = activeCredentialIdOf(entry)
    if (credentialId !== undefined) bucket.credentialIds.add(credentialId)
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
  const signedOutAccounts = new Set<string>()
  for (const [alias, bucket] of byAlias) {
    if (bucket.states.size === 1 && bucket.states.has("needs_sign_in")) {
      signedOutAccounts.add(alias)
      continue
    }
    if (bucket.states.size !== 1 || !bucket.states.has("ready")) continue
    if (bucket.invalidOwner || bucket.ownerIds.size > 1 || (bucket.sawOwnerId && bucket.sawMissingOwnerId)) continue
    const ownerId = bucket.ownerIds.size === 1 ? [...bucket.ownerIds][0] : undefined
    const credentialId = bucket.credentialIds.size === 1 ? [...bucket.credentialIds][0] : undefined
    readyAccountOwners.set(alias, {
      ...(ownerId === undefined ? {} : { ownerId }),
      ...(credentialId === undefined ? {} : { credentialId }),
    })
  }
  return {
    readyAccountOwners,
    readyAccounts: new Set(readyAccountOwners.keys()),
    signedOutAccounts,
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

function accountKey(packageName: string, account: string): string {
  return `${packageName}\u0000${account}`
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
  let costFacts: SourceCostFacts | undefined
  if (Object.hasOwn(item, "costFacts") && item.costFacts !== undefined) {
    costFacts = parseStoredCostFacts(item.costFacts)
    if (costFacts === undefined) return undefined
  }
  let ownerId: string | undefined
  if (Object.hasOwn(item, "ownerId") && item.ownerId !== undefined) {
    if (!isExactNonEmptyText(item.ownerId)) return undefined
    ownerId = item.ownerId
  }
  let pauseReason: string | undefined
  if (Object.hasOwn(item, "pauseReason") && item.pauseReason !== undefined) {
    if (!isNonEmptyText(item.pauseReason)) return undefined
    pauseReason = item.pauseReason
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
    ...(costFacts !== undefined ? { costFacts } : {}),
    status: item.status,
    ...(pauseReason !== undefined ? { pauseReason } : {}),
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

function parseStoredSourceCost(item: unknown): SourceCostRecord | undefined {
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
  let approvedCost: SourceCostFacts | undefined
  if (Object.hasOwn(item, "approvedCost") && item.approvedCost !== undefined) {
    approvedCost = parseStoredCostFacts(item.approvedCost)
    if (approvedCost === undefined) return undefined
  }
  let paused: PausedCostState | undefined
  if (Object.hasOwn(item, "paused") && item.paused !== undefined) {
    if (!plain(item.paused)) return undefined
    if (!isNonEmptyText(item.paused.reason) || !isIsoStamp(item.paused.pausedAt)) return undefined
    const nextCost = parseStoredCostFacts(item.paused.nextCost)
    if (nextCost === undefined) return undefined
    let credentialId: string | undefined
    if (Object.hasOwn(item.paused, "credentialId") && item.paused.credentialId !== undefined) {
      if (!isExactNonEmptyText(item.paused.credentialId)) return undefined
      credentialId = item.paused.credentialId
    }
    paused = {
      reason: item.paused.reason,
      nextCost,
      ...(credentialId !== undefined ? { credentialId } : {}),
      pausedAt: item.paused.pausedAt,
    }
  }
  let legacyPaused: boolean | undefined
  if (Object.hasOwn(item, "legacyPaused") && item.legacyPaused !== undefined) {
    if (typeof item.legacyPaused !== "boolean") return undefined
    legacyPaused = item.legacyPaused
  }
  if (approvedCost === undefined && paused === undefined && legacyPaused !== true) return undefined
  return {
    consumer: item.consumer,
    package: item.package,
    source: item.source,
    account: item.account,
    ...(approvedCost !== undefined ? { approvedCost } : {}),
    ...(paused !== undefined ? { paused } : {}),
    ...(legacyPaused === true ? { legacyPaused: true } : {}),
    updatedAt: item.updatedAt,
  }
}

function parseStoredDisconnected(item: unknown): DisconnectedAccountRecord | undefined {
  if (!plain(item)) return undefined
  if (!isNonEmptyText(item.package) || !isNonEmptyText(item.account) || !isIsoStamp(item.observedAt)) return undefined
  return { package: item.package, account: item.account, observedAt: item.observedAt }
}

function parseStoredLegacyPausedPackage(item: unknown): LegacyPausedPackageRecord | undefined {
  if (!plain(item)) return undefined
  if (!isConsumer(item.consumer) || !isNonEmptyText(item.package) || !isIsoStamp(item.updatedAt)) return undefined
  return { consumer: item.consumer, package: item.package, updatedAt: item.updatedAt }
}

function parseStoredState(
  raw: unknown,
  stamp: string,
): {
  readonly entries: AutoGrantEntry[]
  readonly sourceCostState: SourceCostRecord[]
  readonly disconnectedAccounts: DisconnectedAccountRecord[]
  readonly legacyPausedPackages: LegacyPausedPackageRecord[]
  readonly corrupt: boolean
  readonly migratedFromLegacy: boolean
} {
  if (raw === undefined || raw === null) {
    return {
      entries: [],
      sourceCostState: [],
      disconnectedAccounts: [],
      legacyPausedPackages: [],
      corrupt: false,
      migratedFromLegacy: false,
    }
  }
  if (!plain(raw) || (raw.version !== 1 && raw.version !== 2 && raw.version !== 3) || !Array.isArray(raw.entries)) {
    return {
      entries: [],
      sourceCostState: [],
      disconnectedAccounts: [],
      legacyPausedPackages: [],
      corrupt: true,
      migratedFromLegacy: false,
    }
  }
  const version = raw.version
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

  const byCostKey = new Map<string, SourceCostRecord>()
  const disconnectedAccounts = new Map<string, DisconnectedAccountRecord>()
  const legacyPausedPackages = new Map<string, LegacyPausedPackageRecord>()

  if (version === 3) {
    if (!Array.isArray(raw.sourceCostState)) {
      corrupt = true
    } else {
      for (const item of raw.sourceCostState) {
        const parsed = parseStoredSourceCost(item)
        if (parsed === undefined) {
          corrupt = true
          continue
        }
        const key = sourceCostKey(parsed.consumer, parsed.package, parsed.source, parsed.account)
        if (byCostKey.has(key)) {
          corrupt = true
          continue
        }
        byCostKey.set(key, parsed)
      }
    }
    if (raw.disconnectedAccounts !== undefined) {
      if (!Array.isArray(raw.disconnectedAccounts)) {
        corrupt = true
      } else {
        for (const item of raw.disconnectedAccounts) {
          const parsed = parseStoredDisconnected(item)
          if (parsed === undefined) {
            corrupt = true
            continue
          }
          disconnectedAccounts.set(accountKey(parsed.package, parsed.account), parsed)
        }
      }
    }
    if (raw.legacyPausedPackages !== undefined) {
      if (!Array.isArray(raw.legacyPausedPackages)) {
        corrupt = true
      } else {
        for (const item of raw.legacyPausedPackages) {
          const parsed = parseStoredLegacyPausedPackage(item)
          if (parsed === undefined) {
            corrupt = true
            continue
          }
          legacyPausedPackages.set(consentKey(parsed.consumer, parsed.package), parsed)
        }
      }
    }
    return {
      entries,
      sourceCostState: [...byCostKey.values()],
      disconnectedAccounts: [...disconnectedAccounts.values()],
      legacyPausedPackages: [...legacyPausedPackages.values()],
      corrupt,
      migratedFromLegacy: false,
    }
  }

  // Migrate v1/v2 stores written by catalog-plugin <= 0.0.0-beta.6.
  // - Active rows have no stored cost facts; their first v7 reconcile baselines their current cost.
  // - Paused rows carry legacyPaused: true so free sources resume automatically and paid sources stay paused.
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
        if (parsed.reconsentConsentHash !== undefined || parsed.approvedConsentHash === undefined) {
          legacyPausedPackages.set(key, {
            consumer: parsed.consumer,
            package: parsed.package,
            updatedAt: parsed.updatedAt,
          })
        }
      }
    }
  }

  const migratedEntries: AutoGrantEntry[] = entries.map((entry) => {
    if (entry.status !== "needs_reconsent") return entry
    const sKey = sourceCostKey(entry.consumer, entry.package, entry.source, entry.account)
    byCostKey.set(sKey, {
      consumer: entry.consumer,
      package: entry.package,
      source: entry.source,
      account: entry.account,
      legacyPaused: true,
      updatedAt: entry.updatedAt || stamp,
    })
    return {
      ...entry,
      pauseReason: LEGACY_PAUSED_REASON,
    }
  })

  return {
    entries: migratedEntries,
    sourceCostState: [...byCostKey.values()],
    disconnectedAccounts: [],
    legacyPausedPackages: [...legacyPausedPackages.values()],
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
  /** Reconcile one installed plugin against its currently ready account aliases, optional owner/credential state, and signed-out aliases. */
  reconcileTarget(
    target: CatalogPlugin,
    readyAccounts: ReadonlySet<string>,
    readyAccountOwners?: ReadonlyMap<string, ReadyAccountState>,
    signedOutAccounts?: ReadonlySet<string>,
  ): Promise<void>
  /** Reconcile every installed plugin and revoke entries for removed plugins or disconnected accounts. */
  reconcileAll(host: Pick<CallHost, "listing" | "status">): Promise<void>
  /** Verify an active auto-grant (reconciling live status first) and register an abort handle for the read. */
  checkout(input: {
    readonly consumer: AutoGrantConsumer
    readonly target: CatalogPlugin
    readonly source: string
    readonly account: string
    readonly readyAccounts: ReadonlySet<string>
    readonly readyAccountOwners?: ReadonlyMap<string, ReadyAccountState>
    readonly signedOutAccounts?: ReadonlySet<string>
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
  const sourceCostState = new Map<string, SourceCostRecord>()
  const disconnectedAccounts = new Map<string, DisconnectedAccountRecord>()
  const legacyPausedPackages = new Map<string, LegacyPausedPackageRecord>()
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
      sourceCostState: [...sourceCostState.values()],
      disconnectedAccounts: [...disconnectedAccounts.values()],
      legacyPausedPackages: [...legacyPausedPackages.values()],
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
        const raw = await options.storage.get(AUTO_GRANTS_STORAGE_KEY)
        const parsed = parseStoredState(raw, new Date(now()).toISOString())
        corruptLedger = parsed.corrupt
        for (const record of parsed.sourceCostState) {
          sourceCostState.set(sourceCostKey(record.consumer, record.package, record.source, record.account), record)
        }
        for (const record of parsed.disconnectedAccounts) {
          disconnectedAccounts.set(accountKey(record.package, record.account), record)
        }
        for (const record of parsed.legacyPausedPackages) {
          legacyPausedPackages.set(consentKey(record.consumer, record.package), record)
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

  const hasPausedStateForAccount = (packageName: string, account: string): boolean => {
    for (const record of sourceCostState.values()) {
      if (record.package === packageName && record.account === account && (record.paused !== undefined || record.legacyPaused === true)) {
        return true
      }
    }
    for (const entry of entries.values()) {
      if (entry.package === packageName && entry.account === account && entry.status === "needs_reconsent") {
        return true
      }
    }
    return false
  }

  const reconcileTargetLocked = async (
    target: CatalogPlugin,
    readyAccounts: ReadonlySet<string>,
    readyAccountOwners?: ReadonlyMap<string, ReadyAccountState>,
    signedOutAccounts?: ReadonlySet<string>,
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
    let changed = false
    const accountsToAbort = new Set<string>()
    const sourcesToAbort: Array<{ readonly account: string; readonly source: string }> = []

    // Record explicitly signed-out accounts (`needs_sign_in`) so a subsequent reconnect ends a cost pause.
    // Transient failures (`error` or thrown `status()`) are never added here.
    if (signedOutAccounts !== undefined && !corruptLedger) {
      for (const account of signedOutAccounts) {
        if (readyAccounts.has(account)) continue
        const aKey = accountKey(packageName, account)
        const shouldTrack = hasPausedStateForAccount(packageName, account) || legacyPausedPackages.size > 0
        if (shouldTrack && !disconnectedAccounts.has(aKey)) {
          disconnectedAccounts.set(aKey, { package: packageName, account, observedAt: stamp })
          changed = true
        }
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
        accountsToAbort.add(entry.account)
        changed = true
        continue
      }
      const hasLiveOwners = readyAccountOwners !== undefined
      const liveOwnerId = liveOwnerFor(readyAccountOwners, entry.account)
      if (hasLiveOwners && entry.ownerId !== undefined && liveOwnerId !== entry.ownerId) {
        entries.delete(key)
        accountsToAbort.add(entry.account)
        changed = true
      }
    }

    if (options.config.enabled && !corruptLedger) {
      for (const account of readyAccounts) {
        const aKey = accountKey(packageName, account)
        const wasSignedOut = disconnectedAccounts.has(aKey)
        const ownerId = liveOwnerFor(readyAccountOwners, account)
        const liveCredentialId = readyAccountOwners?.get(account)?.credentialId

        for (const consumer of options.config.consumers) {
          if (!allowedAutoConsumerFor(options.config, consumer)) continue
          const cKey = consentKey(consumer, packageName)
          const wasLegacyPausedPkg = legacyPausedPackages.has(cKey)

          for (const [source, sourceInfo] of readSources) {
            if (isExplicitlyGoverned(consumer, source)) continue
            const currentCost = sourceInfo.costFacts
            const sKey = sourceCostKey(consumer, packageName, source, account)
            const prevRecord = sourceCostState.get(sKey)
            let desiredStatus: "active" | "needs_reconsent" = "active"
            let pauseReason: string | undefined

            if (prevRecord?.paused !== undefined) {
              const credChanged =
                prevRecord.paused.credentialId !== undefined &&
                liveCredentialId !== undefined &&
                liveCredentialId !== prevRecord.paused.credentialId
              if (currentCost.class === "free" || wasSignedOut || credChanged) {
                sourceCostState.set(sKey, {
                  consumer,
                  package: packageName,
                  source,
                  account,
                  approvedCost: currentCost,
                  updatedAt: stamp,
                })
                changed = true
              } else {
                desiredStatus = "needs_reconsent"
                pauseReason = prevRecord.paused.reason
                const shouldStoreCred = prevRecord.paused.credentialId === undefined && liveCredentialId !== undefined
                if (!costFactsEqual(prevRecord.paused.nextCost, currentCost) || shouldStoreCred) {
                  sourceCostState.set(sKey, {
                    ...prevRecord,
                    paused: {
                      ...prevRecord.paused,
                      nextCost: currentCost,
                      ...(liveCredentialId !== undefined ? { credentialId: liveCredentialId } : {}),
                    },
                    updatedAt: stamp,
                  })
                  changed = true
                }
              }
            } else if (prevRecord?.legacyPaused === true || (prevRecord === undefined && wasLegacyPausedPkg)) {
              if (currentCost.class === "free" || wasSignedOut) {
                sourceCostState.set(sKey, {
                  consumer,
                  package: packageName,
                  source,
                  account,
                  approvedCost: currentCost,
                  updatedAt: stamp,
                })
                changed = true
              } else {
                desiredStatus = "needs_reconsent"
                pauseReason = LEGACY_PAUSED_REASON
                sourceCostState.set(sKey, {
                  consumer,
                  package: packageName,
                  source,
                  account,
                  paused: {
                    reason: LEGACY_PAUSED_REASON,
                    nextCost: currentCost,
                    ...(liveCredentialId !== undefined ? { credentialId: liveCredentialId } : {}),
                    pausedAt: stamp,
                  },
                  updatedAt: stamp,
                })
                changed = true
              }
            } else if (prevRecord?.approvedCost !== undefined) {
              const increase = costIncreaseBetween(prevRecord.approvedCost, currentCost)
              if (increase !== undefined) {
                desiredStatus = "needs_reconsent"
                pauseReason = increase.short
                sourceCostState.set(sKey, {
                  consumer,
                  package: packageName,
                  source,
                  account,
                  approvedCost: prevRecord.approvedCost,
                  paused: {
                    reason: increase.short,
                    nextCost: currentCost,
                    ...(liveCredentialId !== undefined ? { credentialId: liveCredentialId } : {}),
                    pausedAt: stamp,
                  },
                  updatedAt: stamp,
                })
                changed = true
              } else if (!costFactsEqual(prevRecord.approvedCost, currentCost)) {
                sourceCostState.set(sKey, {
                  consumer,
                  package: packageName,
                  source,
                  account,
                  approvedCost: currentCost,
                  updatedAt: stamp,
                })
                changed = true
              }
            } else {
              // New connection or newly added source of a connected plugin: granted immediately.
              sourceCostState.set(sKey, {
                consumer,
                package: packageName,
                source,
                account,
                approvedCost: currentCost,
                updatedAt: stamp,
              })
              changed = true
            }

            const key = entryKey(consumer, packageName, source, account)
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
                costFacts: currentCost,
                status: desiredStatus,
                ...(pauseReason !== undefined ? { pauseReason } : {}),
                createdAt: stamp,
                updatedAt: stamp,
              })
              changed = true
            } else {
              const hasLiveOwners = readyAccountOwners !== undefined
              const ownerToPin = hasLiveOwners && existing.ownerId === undefined ? ownerId : undefined
              const costChanged = existing.costFacts === undefined || !costFactsEqual(existing.costFacts, currentCost)
              if (
                existing.status !== desiredStatus ||
                existing.pauseReason !== pauseReason ||
                existing.manifestHash !== target.hash ||
                costChanged ||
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
                  costFacts: currentCost,
                  status: desiredStatus,
                  ...(pauseReason !== undefined ? { pauseReason } : {}),
                  createdAt: existing.createdAt,
                  updatedAt: stamp,
                }
                entries.set(key, nextEntry)
                changed = true
                if (desiredStatus === "needs_reconsent" && existing.status !== "needs_reconsent") {
                  sourcesToAbort.push({ account, source })
                }
              }
            }
          }
        }

        if (wasSignedOut) {
          disconnectedAccounts.delete(aKey)
          changed = true
        }
      }

      if (readyAccounts.size > 0) {
        for (const consumer of options.config.consumers) {
          if (!allowedAutoConsumerFor(options.config, consumer)) continue
          const cKey = consentKey(consumer, packageName)
          if (legacyPausedPackages.delete(cKey)) changed = true
        }
      }
    }

    for (const account of accountsToAbort) {
      abortAccount(packageName, account)
    }
    for (const item of sourcesToAbort) {
      abortSource(packageName, item.account, item.source)
    }

    if (changed) bumpPackageEpoch(packageName)
    if (!corruptLedger && (changed || persistDirty)) await persist()
  }

  const reconcileTarget = async (
    target: CatalogPlugin,
    readyAccounts: ReadonlySet<string>,
    readyAccountOwners?: ReadonlyMap<string, ReadyAccountState>,
    signedOutAccounts?: ReadonlySet<string>,
  ): Promise<void> =>
    runExclusive(() => reconcileTargetLocked(target, readyAccounts, readyAccountOwners, signedOutAccounts))

  const reconcileAll = async (host: Pick<CallHost, "listing" | "status">): Promise<void> => {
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
          bumpPackageEpoch(entry.package)
          abortAccount(entry.package, entry.account)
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
          const hasStored = [...entries.values()].some((entry) => entry.package === plugin.package)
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
          results[index] = {
            status: "fulfilled",
            value: { plugin, parsed: accountStatesFromStatus(status) },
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
          // Short failure: clear active entries while unreachable, but keep sourceCostState and never mark signed out.
          options.onError?.(result.reason)
          abortPackage(pkg)
          let deleted = false
          for (const [key, entry] of [...entries.entries()]) {
            if (entry.package === pkg) {
              entries.delete(key)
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
          result.value.parsed.signedOutAccounts,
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

      await reconcileTargetLocked(input.target, input.readyAccounts, effectiveOwners, input.signedOutAccounts)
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
        const why = entry.pauseReason ?? "cost changed"
        throw new RegisterError(
          refusal(
            "PERMISSION_DENIED",
            `${entry.source} is paused (${why})`,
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

  const statusProblems = (): readonly string[] => {
    if (!options.config.enabled) return []
    if (corruptLedger) {
      return ["Stored automatic grant state is invalid and stays closed. Clear it or add options.grants."]
    }
    const paused = new Map<string, { readonly pluginName: string; readonly source: string; readonly account: string; readonly reason: string }>()
    for (const entry of entries.values()) {
      if (entry.status !== "needs_reconsent") continue
      const key = `${entry.source}\u0000${entry.account}`
      if (!paused.has(key)) {
        paused.set(key, {
          pluginName: entry.pluginName,
          source: entry.source,
          account: entry.account,
          reason: entry.pauseReason ?? "cost changed",
        })
      }
    }
    for (const record of sourceCostState.values()) {
      if (record.paused === undefined && record.legacyPaused !== true) continue
      const key = `${record.source}\u0000${record.account}`
      if (!paused.has(key)) {
        const pluginName = record.source.split(".")[0] || record.package
        paused.set(key, {
          pluginName,
          source: record.source,
          account: record.account,
          reason: record.paused?.reason ?? LEGACY_PAUSED_REASON,
        })
      }
    }
    if (paused.size === 0) return []
    const items = [...paused.values()]
    const first = items[0]
    if (first === undefined) return []
    if (items.length === 1) {
      return [`${first.pluginName} (${first.source}): ${first.reason}. Reconnect ${first.pluginName} to resume.`]
    }
    return [`${first.pluginName} (${first.source}) and ${items.length - 1} more paused: ${first.reason}. Reconnect to resume.`]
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
