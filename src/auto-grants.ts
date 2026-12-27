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
export const AUTO_GRANTS_RECONCILE_INTERVAL_MS = 30_000
export const AUTO_GRANTS_STATUS_TIMEOUT_MS = 10_000

const AUTO_GRANT_OPTION_KEYS = new Set(["enabled", "consumers"])
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])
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
  readonly manifestHash: string
  readonly consentHash: string
  readonly status: "active" | "needs_reconsent"
  readonly createdAt: string
  readonly updatedAt: string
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

/**
 * Extract account aliases reporting `state === "ready"` from a plugin's status answer.
 * Conflicting duplicate entries for the same alias fail closed (the alias is omitted).
 */
export function readyAccountsFromStatus(status: unknown): ReadonlySet<string> {
  const statesByAlias = new Map<string, Set<string>>()
  if (!plain(status)) return new Set()
  const accounts = status.accounts
  if (!Array.isArray(accounts)) return new Set()
  for (const entry of accounts) {
    if (!plain(entry)) continue
    if (typeof entry.alias !== "string" || entry.alias.trim() === "") continue
    const state = typeof entry.state === "string" ? entry.state : "unknown"
    let states = statesByAlias.get(entry.alias)
    if (states === undefined) {
      states = new Set()
      statesByAlias.set(entry.alias, states)
    }
    states.add(state)
  }
  const ready = new Set<string>()
  for (const [alias, states] of statesByAlias) {
    if (states.size === 1 && states.has("ready")) ready.add(alias)
  }
  return ready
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
  typeof value === "string" && value.trim().length > 0 && !FORBIDDEN_KEYS.has(value)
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
  return {
    consumer: item.consumer,
    package: item.package,
    pluginName: item.pluginName,
    source: item.source,
    kind: item.kind,
    account: item.account,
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
  const duplicateConsentKeys = new Map<string, { consumer: AutoGrantConsumer; package: string; hash?: string }>()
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
          byConsentKey.delete(key)
          const dupHash =
            parsed.reconsentConsentHash ?? prev?.reconsentConsentHash ?? parsed.approvedConsentHash ?? prev?.approvedConsentHash
          duplicateConsentKeys.set(key, {
            consumer: parsed.consumer,
            package: parsed.package,
            ...(dupHash !== undefined ? { hash: dupHash } : {}),
          })
          continue
        }
        byConsentKey.set(key, parsed)
      }
    }
  }
  // Fail closed on duplicate consentState or duplicate entry records: keep a paused tombstone with no approved baseline.
  for (const [key, dup] of duplicateConsentKeys) {
    byConsentKey.set(key, {
      consumer: dup.consumer,
      package: dup.package,
      ...(dup.hash !== undefined ? { reconsentConsentHash: dup.hash } : {}),
      updatedAt: stamp,
    })
  }
  for (const [key, dup] of duplicateEntryOwners) {
    byConsentKey.set(key, {
      consumer: dup.consumer,
      package: dup.package,
      reconsentConsentHash: dup.hash,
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
  readonly signal: AbortSignal
  release(): void
}

export interface AutoGrantLedger {
  readonly config: AutoGrantsConfig
  /** Load persisted entries from durable storage; safe to call concurrently and repeatedly. */
  load(): Promise<void>
  /** Reconcile one installed plugin against its currently ready account aliases. */
  reconcileTarget(target: CatalogPlugin, readyAccounts: ReadonlySet<string>): Promise<void>
  /** Reconcile every installed plugin and revoke entries for removed plugins or disconnected accounts. */
  reconcileAll(host: Pick<CallHost, "listing" | "status">): Promise<void>
  /** Verify an active auto-grant (reconciling live status first) and register an abort handle for the read. */
  checkout(input: {
    readonly consumer: AutoGrantConsumer
    readonly target: CatalogPlugin
    readonly source: string
    readonly account: string
    readonly readyAccounts: ReadonlySet<string>
    readonly callSignal: AbortSignal
  }): Promise<AutoGrantCheckout>
  /** Snapshot of durable ledger entries (metadata only; never content or credentials). */
  list(): readonly AutoGrantEntry[]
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
  let loaded = false
  let loadPromise: Promise<void> | undefined
  let corruptLedger = false
  let persistDirty = false
  let queue: Promise<void> = Promise.resolve()
  let persistChain: Promise<void> = Promise.resolve()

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
      } catch (error) {
        // Leave loaded = false so a transient storage.get failure fails closed and never overwrites stored state.
        throw error
      } finally {
        loadPromise = undefined
      }
    })()
    return loadPromise
  }

  const reconcileTargetLocked = async (target: CatalogPlugin, readyAccounts: ReadonlySet<string>): Promise<void> => {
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
      if (consumersNeedingReconsent.has(entry.consumer)) {
        if (entry.status !== "needs_reconsent" || entry.consentHash !== currentConsent || entry.manifestHash !== target.hash) {
          entries.set(key, {
            ...entry,
            status: "needs_reconsent",
            manifestHash: target.hash,
            consentHash: currentConsent,
            updatedAt: stamp,
          })
          changed = true
          accountsToAbort.add(entry.account)
        }
        continue
      }
      if (entry.manifestHash !== target.hash || entry.status !== "active") {
        // Display-only upgrade (consentHash unchanged and no pending reconsent).
        entries.set(key, {
          ...entry,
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

    if (!corruptLedger && (changed || persistDirty)) await persist()
  }

  const reconcileTarget = async (target: CatalogPlugin, readyAccounts: ReadonlySet<string>): Promise<void> =>
    runExclusive(() => reconcileTargetLocked(target, readyAccounts))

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
    await runExclusive(async () => {
      let changed = false
      for (const [key, entry] of [...entries.entries()]) {
        if (!installedPackages.has(entry.package)) {
          entries.delete(key)
          abortAccount(entry.package, entry.account)
          changed = true
        }
      }
      if (!corruptLedger && (changed || persistDirty)) {
        await persist().catch((error) => {
          options.onError?.(error)
        })
      }
    })

    const candidates = listing.plugins.filter((plugin) => {
      const hasReadSource = plugin.manifest.sources.some((source) => source.kind === "events" || source.kind === "snapshot")
      const hasStored = [...entries.values()].some((entry) => entry.package === plugin.package)
      return hasReadSource || hasStored
    })
    const results = await Promise.allSettled(
      candidates.map(async (plugin) => {
        const status = await withTimeout(host.status({ package: plugin.package }), statusTimeoutMs, `${plugin.package} status`)
        return { plugin, readyAccounts: readyAccountsFromStatus(status) }
      }),
    )
    await runExclusive(async () => {
      for (let index = 0; index < results.length; index += 1) {
        const result = results[index]
        const plugin = candidates[index]
        if (plugin === undefined || result === undefined) continue
        if (result.status === "rejected") {
          options.onError?.(result.reason)
          abortPackage(plugin.package)
          let deleted = false
          for (const [key, entry] of [...entries.entries()]) {
            if (entry.package === plugin.package) {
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
        await reconcileTargetLocked(result.value.plugin, result.value.readyAccounts).catch((error) => {
          options.onError?.(error)
        })
      }
    })
  }

  const checkout: AutoGrantLedger["checkout"] = async (input) =>
    runExclusive(async () => {
      await reconcileTargetLocked(input.target, input.readyAccounts)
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
    abortAccount,
    abortPackage,
    abortAll,
  }
}
