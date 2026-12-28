/**
 * Automatic read-only grants derived from connected accounts (never actions).
 *
 * When `options.autoGrants.enabled` is true (the default), connecting an account on any installed plugin grants
 * read-only access on its declared `events` and `snapshot` sources to the allowed consumer background workers
 * (`memory`, `decisions` and `artifacts`). No plugin is named or exempted here; every installed plugin is discovered
 * dynamically. Explicit `options.grants` entries always take precedence (`disabled: true` wins).
 *
 * Safety invariants:
 * - Only background workers over RPC may use an auto-grant (`call.door === "rpc"`, never tool or Code Mode calls),
 *   and the calling session must be strictly fenced with `DENY_ALL` first, only explicit read-only rules after it,
 *   and matching consumer worker role metadata.
 * - Platform boundary: stock OpenCode 2.6.x does not supply cryptographic caller plugin identity on `ctx.rpc`, so
 *   session metadata and `sessionID` are defense-in-depth rather than cryptographic attestation against a peer plugin
 *   with direct RPC access. Hosts requiring cryptographic caller identity should install a trusted host authority.
 * - Each `(consumer, package)` pins its approved `consentHash` separately from active entries. A display-only upgrade
 *   with the same `consentHash` continues without asking; a widening upgrade with a different `consentHash` pauses
 *   every source of that plugin (including newly added sources) as `needs_reconsent`, and disconnecting/reconnecting
 *   does not clear `needs_reconsent`.
 * - Disconnecting removes the durable ledger entry and aborts any in-flight reads for that `(package, account)`.
 */
import type { Grant } from "@we-the-rebel-alliance/plugin-contract/access"
import type { CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import { consentHash } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { refusal, RegisterError, type MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import type { OptionGrantSpec } from "./grants.ts"
import type { CallHost } from "./host/broker.ts"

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
  readonly consentHash: string
  readonly status: "active" | "needs_reconsent"
  readonly createdAt: string
  readonly updatedAt: string
}

/** Live ready account state derived from a plugin's status answer, with the owner's lasting id when reported. */
export interface ReadyAccountState {
  readonly ownerId?: string
}

/** Per-`(consumer, package)` consent baseline preserved across disconnects so `needs_reconsent` cannot be wiped. */
export interface ConsentStateRecord {
  readonly consumer: AutoGrantConsumer
  readonly package: string
  /** Missing when a paused/corrupt record has no verified baseline (always fails closed as `needs_reconsent`). */
  readonly approvedConsentHash?: string
  readonly reconsentConsentHash?: string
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

/**
 * Extract account aliases reporting `state === "ready"` from a plugin's status answer, along with each
 * account's lasting `owner.id` when present. Conflicting duplicate entries for the same alias (conflicting
 * states or conflicting non-empty `owner.id` values), forbidden prototype keys, or malformed `owner.id`
 * values fail closed by omitting the alias.
 */
export function readyAccountStatesFromStatus(status: unknown): ReadonlyMap<string, ReadyAccountState> {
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
  if (!plain(status)) return new Map()
  const accounts = status.accounts
  if (!Array.isArray(accounts)) return new Map()
  for (const entry of accounts) {
    if (!plain(entry)) continue
    if (typeof entry.alias !== "string") continue
    const alias = entry.alias.trim()
    if (alias === "" || FORBIDDEN_KEYS.has(alias)) continue
    const state = typeof entry.state === "string" ? entry.state : "unknown"
    let bucket = byAlias.get(alias)
    if (bucket === undefined) {
      bucket = { states: new Set(), ownerIds: new Set(), sawOwnerId: false, sawMissingOwnerId: false, invalidOwner: false }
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
  const ready = new Map<string, ReadyAccountState>()
  for (const [alias, bucket] of byAlias) {
    if (bucket.states.size !== 1 || !bucket.states.has("ready")) continue
    if (bucket.invalidOwner || bucket.ownerIds.size > 1 || (bucket.sawOwnerId && bucket.sawMissingOwnerId)) continue
    const ownerId = bucket.ownerIds.size === 1 ? [...bucket.ownerIds][0] : undefined
    ready.set(alias, ownerId === undefined ? {} : { ownerId })
  }
  return ready
}

/**
 * Extract account aliases reporting `state === "ready"` from a plugin's status answer.
 * Conflicting duplicate entries for the same alias fail closed (the alias is omitted).
 */
export function readyAccountsFromStatus(status: unknown): ReadonlySet<string> {
  return new Set(readyAccountStatesFromStatus(status).keys())
}

function entryKey(consumer: string, packageName: string, source: string, account: string): string {
  return `${consumer}\u0000${packageName}\u0000${source}\u0000${account}`
}

function consentKey(consumer: string, packageName: string): string {
  return `${consumer}\u0000${packageName}`
}

function accountKey(packageName: string, account: string): string {
  return `${packageName}\u0000${account}`
}

const isConsumer = (value: unknown): value is AutoGrantConsumer =>
  typeof value === "string" && ALLOWED_AUTO_CONSUMER_SET.has(value)
const isNonEmptyText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && !FORBIDDEN_KEYS.has(value.trim())
const isSha256 = (value: unknown): value is string => typeof value === "string" && SHA256_RE.test(value)
const isIsoStamp = (value: unknown): value is string => {
  if (typeof value !== "string" || !ISO_RE.test(value)) return false
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) return false
  const canonical = new Date(ms).toISOString()
  return value === canonical || `${value.slice(0, -1)}.000Z` === canonical
}

function parseStoredEntry(item: unknown): AutoGrantEntry | undefined {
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
    !isSha256(item.consentHash) ||
    !isIsoStamp(item.createdAt) ||
    !isIsoStamp(item.updatedAt)
  ) {
    return undefined
  }
  let ownerId: string | undefined
  if (Object.hasOwn(item, "ownerId") && item.ownerId !== undefined) {
    if (typeof item.ownerId !== "string") return undefined
    if (item.ownerId.length === 0 || item.ownerId !== item.ownerId.trim() || FORBIDDEN_KEYS.has(item.ownerId)) {
      return undefined
    }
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
    consentHash: item.consentHash,
    status: item.status,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }
}

function parseStoredConsent(item: unknown): ConsentStateRecord | undefined {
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

function parseStoredState(
  raw: unknown,
  stamp: string,
): {
  readonly entries: AutoGrantEntry[]
  readonly consentState: ConsentStateRecord[]
  readonly corrupt: boolean
} {
  if (raw === undefined || raw === null) {
    return { entries: [], consentState: [], corrupt: false }
  }
  if (!plain(raw) || (raw.version !== 1 && raw.version !== 2) || !Array.isArray(raw.entries)) {
    return { entries: [], consentState: [], corrupt: true }
  }
  let corrupt = false
  const entries: AutoGrantEntry[] = []
  const seenEntries = new Set<string>()
  const duplicateEntries = new Set<string>()
  const duplicateEntryOwners = new Map<string, { consumer: AutoGrantConsumer; package: string; hash: string }>()
  for (const item of raw.entries) {
    const parsed = parseStoredEntry(item)
    if (parsed === undefined) {
      corrupt = true
      continue
    }
    const key = entryKey(parsed.consumer, parsed.package, parsed.source, parsed.account)
    if (seenEntries.has(key)) {
      duplicateEntries.add(key)
      duplicateEntryOwners.set(consentKey(parsed.consumer, parsed.package), {
        consumer: parsed.consumer,
        package: parsed.package,
        hash: parsed.consentHash,
      })
      continue
    }
    seenEntries.add(key)
    entries.push(parsed)
  }
  const cleanEntries =
    duplicateEntries.size === 0
      ? entries
      : entries.filter((entry) => !duplicateEntries.has(entryKey(entry.consumer, entry.package, entry.source, entry.account)))

  const byConsentKey = new Map<string, ConsentStateRecord>()
  const duplicateConsentKeys = new Map<
    string,
    { consumer: AutoGrantConsumer; package: string; reconsentHash?: string; fallbackHash?: string }
  >()
  if (raw.version === 2) {
    if (!Array.isArray(raw.consentState)) {
      corrupt = true
    } else {
      for (const item of raw.consentState) {
        const parsed = parseStoredConsent(item)
        if (parsed === undefined) {
          corrupt = true
          continue
        }
        const key = consentKey(parsed.consumer, parsed.package)
        if (byConsentKey.has(key) || duplicateConsentKeys.has(key)) {
          const prev = byConsentKey.get(key)
          const prevDup = duplicateConsentKeys.get(key)
          byConsentKey.delete(key)
          const reconsentHash = parsed.reconsentConsentHash ?? prev?.reconsentConsentHash ?? prevDup?.reconsentHash
          const fallbackHash = parsed.approvedConsentHash ?? prev?.approvedConsentHash ?? prevDup?.fallbackHash
          duplicateConsentKeys.set(key, {
            consumer: parsed.consumer,
            package: parsed.package,
            ...(reconsentHash !== undefined ? { reconsentHash } : {}),
            ...(fallbackHash !== undefined ? { fallbackHash } : {}),
          })
          continue
        }
        byConsentKey.set(key, parsed)
      }
    }
  }
  // Fail closed on duplicate consentState or duplicate entry records: keep a paused tombstone with no approved baseline.
  for (const [key, dup] of duplicateConsentKeys) {
    const hash = dup.reconsentHash ?? dup.fallbackHash
    byConsentKey.set(key, {
      consumer: dup.consumer,
      package: dup.package,
      ...(hash !== undefined ? { reconsentConsentHash: hash } : {}),
      updatedAt: stamp,
    })
  }
  for (const [key, dup] of duplicateEntryOwners) {
    const existingDup = byConsentKey.get(key)
    byConsentKey.set(key, {
      consumer: dup.consumer,
      package: dup.package,
      reconsentConsentHash: existingDup?.reconsentConsentHash ?? dup.hash,
      updatedAt: stamp,
    })
  }

  // Migrate v1 rows (or entries lacking a consentState baseline) without ever treating a paused entry as approved.
  for (const entry of cleanEntries) {
    const key = consentKey(entry.consumer, entry.package)
    const existing = byConsentKey.get(key)
    if (entry.status === "needs_reconsent") {
      if (existing === undefined) {
        byConsentKey.set(key, {
          consumer: entry.consumer,
          package: entry.package,
          reconsentConsentHash: entry.consentHash,
          updatedAt: entry.updatedAt,
        })
      } else if (existing.reconsentConsentHash === undefined) {
        byConsentKey.set(key, {
          ...existing,
          reconsentConsentHash: entry.consentHash,
          updatedAt: entry.updatedAt,
        })
      }
      continue
    }
    if (existing === undefined) {
      byConsentKey.set(key, {
        consumer: entry.consumer,
        package: entry.package,
        approvedConsentHash: entry.consentHash,
        updatedAt: entry.updatedAt,
      })
    }
  }

  return { entries: cleanEntries, consentState: [...byConsentKey.values()], corrupt }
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
  /** Reconcile one installed plugin against its currently ready account aliases and optional live owner ids. */
  reconcileTarget(
    target: CatalogPlugin,
    readyAccounts: ReadonlySet<string>,
    readyAccountOwners?: ReadonlyMap<string, ReadyAccountState>,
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
    readonly ownerId?: string
    readonly callSignal: AbortSignal
  }): Promise<AutoGrantCheckout>
  /** Snapshot of durable ledger entries (metadata only; never content or credentials). */
  list(): readonly AutoGrantEntry[]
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
  const consentState = new Map<string, ConsentStateRecord>()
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
      version: 2,
      entries: [...entries.values()],
      consentState: [...consentState.values()],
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
    const key = accountKey(packageName, account)
    const set = activeReads.get(key)
    if (set === undefined) return
    for (const controller of set) {
      controller.abort(new Error("account disconnected"))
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
        for (const record of parsed.consentState) {
          consentState.set(consentKey(record.consumer, record.package), record)
        }
        for (const entry of parsed.entries) {
          entries.set(entryKey(entry.consumer, entry.package, entry.source, entry.account), entry)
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
    const readSources = new Map<string, "events" | "snapshot">()
    for (const source of target.manifest.sources) {
      if (source.kind === "events" || source.kind === "snapshot") {
        readSources.set(source.id, source.kind)
      }
    }
    const currentConsent = consentHash(target.manifest)
    const stamp = new Date(now()).toISOString()
    let changed = false
    const accountsToAbort = new Set<string>()
    const consumersNeedingReconsent = new Set<AutoGrantConsumer>()

    // Evaluate per-(consumer, package) consent baselines before creating or updating any source entries.
    // A corrupt ledger, missing approved baseline, or any recorded reconsentConsentHash always fails closed.
    if (options.config.enabled && readyAccounts.size > 0) {
      for (const consumer of options.config.consumers) {
        if (!allowedAutoConsumerFor(options.config, consumer)) continue
        const cKey = consentKey(consumer, packageName)
        const baseline = consentState.get(cKey)
        if (corruptLedger) {
          consumersNeedingReconsent.add(consumer)
          continue
        }
        if (baseline === undefined) {
          consentState.set(cKey, {
            consumer,
            package: packageName,
            approvedConsentHash: currentConsent,
            updatedAt: stamp,
          })
          changed = true
          continue
        }
        if (baseline.reconsentConsentHash !== undefined || baseline.approvedConsentHash === undefined) {
          consumersNeedingReconsent.add(consumer)
          if (baseline.reconsentConsentHash !== currentConsent) {
            consentState.set(cKey, {
              ...baseline,
              reconsentConsentHash: currentConsent,
              updatedAt: stamp,
            })
            changed = true
          }
          continue
        }
        if (baseline.approvedConsentHash !== currentConsent) {
          consumersNeedingReconsent.add(consumer)
          consentState.set(cKey, {
            consumer,
            package: packageName,
            approvedConsentHash: baseline.approvedConsentHash,
            reconsentConsentHash: currentConsent,
            updatedAt: stamp,
          })
          changed = true
        }
      }
    }

    for (const [key, entry] of [...entries.entries()]) {
      if (entry.package !== packageName) continue
      const sourceKind = readSources.get(entry.source)
      const stillAllowed = allowedAutoConsumerFor(options.config, entry.consumer)
      const explicit = isExplicitlyGoverned(entry.consumer, entry.source)
      if (!readyAccounts.has(entry.account) || sourceKind === undefined || !stillAllowed || explicit) {
        entries.delete(key)
        accountsToAbort.add(entry.account)
        changed = true
        continue
      }
      // When live owner metadata is provided, treat the owner's lasting id as the account key:
      // if a previously pinned owner changed or disappeared, revoke the old entry, abort in-flight
      // reads, and let the loop below issue a fresh entry (while keeping plugin consentState intact).
      const hasLiveOwners = readyAccountOwners !== undefined
      const liveOwnerId = liveOwnerFor(readyAccountOwners, entry.account)
      if (hasLiveOwners && entry.ownerId !== undefined && liveOwnerId !== entry.ownerId) {
        entries.delete(key)
        accountsToAbort.add(entry.account)
        changed = true
        continue
      }
      const ownerToPin = hasLiveOwners && entry.ownerId === undefined ? liveOwnerId : undefined
      const shouldPinOwner = ownerToPin !== undefined
      if (consumersNeedingReconsent.has(entry.consumer)) {
        if (
          entry.status !== "needs_reconsent" ||
          entry.consentHash !== currentConsent ||
          entry.manifestHash !== target.hash ||
          shouldPinOwner
        ) {
          entries.set(key, {
            ...entry,
            ...(ownerToPin !== undefined ? { ownerId: ownerToPin } : {}),
            status: "needs_reconsent",
            manifestHash: target.hash,
            consentHash: currentConsent,
            updatedAt: stamp,
          })
          changed = true
          if (entry.status !== "needs_reconsent" || entry.consentHash !== currentConsent || entry.manifestHash !== target.hash) {
            accountsToAbort.add(entry.account)
          }
        }
        continue
      }
      if (entry.manifestHash !== target.hash || entry.status !== "active" || shouldPinOwner) {
        // Display-only upgrade (consentHash unchanged and no pending reconsent), or first owner pin.
        entries.set(key, {
          ...entry,
          ...(ownerToPin !== undefined ? { ownerId: ownerToPin } : {}),
          status: "active",
          manifestHash: target.hash,
          consentHash: currentConsent,
          updatedAt: stamp,
        })
        changed = true
      }
    }

    for (const account of accountsToAbort) {
      abortAccount(packageName, account)
    }

    if (options.config.enabled) {
      for (const account of readyAccounts) {
        const ownerId = liveOwnerFor(readyAccountOwners, account)
        for (const consumer of options.config.consumers) {
          if (!allowedAutoConsumerFor(options.config, consumer)) continue
          const desiredStatus = consumersNeedingReconsent.has(consumer) ? "needs_reconsent" : "active"
          for (const [source, kind] of readSources) {
            if (isExplicitlyGoverned(consumer, source)) continue
            const key = entryKey(consumer, packageName, source, account)
            if (entries.has(key)) continue
            entries.set(key, {
              consumer,
              package: packageName,
              pluginName,
              source,
              kind,
              account,
              ...(ownerId !== undefined ? { ownerId } : {}),
              manifestHash: target.hash,
              consentHash: currentConsent,
              status: desiredStatus,
              createdAt: stamp,
              updatedAt: stamp,
            })
            changed = true
          }
        }
      }
    }

    if (changed) bumpPackageEpoch(packageName)
    if (!corruptLedger && (changed || persistDirty)) await persist()
  }

  const reconcileTarget = async (
    target: CatalogPlugin,
    readyAccounts: ReadonlySet<string>,
    readyAccountOwners?: ReadonlyMap<string, ReadyAccountState>,
  ): Promise<void> => runExclusive(() => reconcileTargetLocked(target, readyAccounts, readyAccountOwners))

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
          readonly readyAccounts: ReadonlySet<string>
          readonly readyAccountOwners: ReadonlyMap<string, ReadyAccountState>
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
          const readyAccountOwners = readyAccountStatesFromStatus(status)
          results[index] = {
            status: "fulfilled",
            value: { plugin, readyAccounts: new Set(readyAccountOwners.keys()), readyAccountOwners },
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
        await reconcileTargetLocked(result.value.plugin, result.value.readyAccounts, result.value.readyAccountOwners).catch((error) => {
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
          mergedOwners.set(input.account, { ownerId: directOwnerId })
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
            "stored automatic grant state is invalid; confirm access again to resume reading",
            "Review the plugin manifest and re-confirm access, or add an explicit options.grants entry.",
          ),
        )
      }
      const cKey = consentKey(input.consumer, input.target.package)
      const baseline = consentState.get(cKey)
      const currentConsent = consentHash(input.target.manifest)
      if (
        baseline !== undefined &&
        (baseline.reconsentConsentHash !== undefined ||
          baseline.approvedConsentHash === undefined ||
          baseline.approvedConsentHash !== currentConsent)
      ) {
        throw new RegisterError(
          refusal(
            "PERMISSION_DENIED",
            `${input.target.package} now reads more than before; confirm the updated manifest to resume ${input.consumer} reading ${input.source}`,
            "Review the updated plugin manifest and re-confirm access to resume.",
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
        throw new RegisterError(
          refusal(
            "PERMISSION_DENIED",
            `${input.target.package} now reads more than before; confirm the updated manifest to resume ${input.consumer} reading ${input.source}`,
            "Review the updated plugin manifest and re-confirm access to resume.",
          ),
        )
      }
      const controller = new AbortController()
      const aKey = accountKey(input.target.package, input.account)
      let bucket = activeReads.get(aKey)
      if (bucket === undefined) {
        bucket = new Set()
        activeReads.set(aKey, bucket)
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
          const current = activeReads.get(aKey)
          if (current === undefined) return
          current.delete(controller)
          if (current.size === 0) activeReads.delete(aKey)
        },
      }
    })

  return {
    config: options.config,
    load,
    reconcileTarget,
    reconcileAll,
    checkout,
    list: () => [...entries.values()],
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
