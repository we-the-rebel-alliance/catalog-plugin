/**
 * Per-source cost facts extracted from a plugin manifest and compared across updates.
 *
 * Connecting an account grants consent for all read sources of a plugin. Non-cost manifest changes (category,
 * options, descriptions, actions, or newly added sources) never pause a connected source. Only a cost increase pauses
 * the affected source: free becoming paid, a higher or newly uncertain unit price, a new billed unit, or a daily
 * limit being raised, loosened, unit-changed, or removed. Lower prices, moving to free, and adding or lowering a
 * daily limit continue without pausing.
 */
import { usdMicrosOf } from "./spend.ts"

export type SourceCostClass = "free" | "metered" | "billed"

export interface SourceCostUnit {
  readonly per: string
  readonly usdMicros: number
}

export type SourceDailyLimit =
  | { readonly kind: "default"; readonly limit: number; readonly unit: string }
  | { readonly kind: "required"; readonly unit: string }

/** Canonical cost facts stored per source instead of a hash over the whole manifest. */
export interface SourceCostFacts {
  readonly class: SourceCostClass
  /** Sorted by `per` when declared; omitted for `free` or unpriced `metered` sources. */
  readonly units?: readonly SourceCostUnit[]
  /** Present when the source declares a per-account, per-UTC-day limit beside `cost`. */
  readonly dailyLimit?: SourceDailyLimit
}

/** One cost increase that pauses a single source until a new connection. */
export interface CostIncrease {
  readonly code:
    | "free_to_paid"
    | "price_unknown"
    | "price_changed"
    | "new_unit_price"
    | "price_increased"
    | "limit_removed"
    | "limit_unit_changed"
    | "limit_loosened"
    | "limit_increased"
  readonly short: string
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])
const PRICE_PER_RE = /^[a-z][a-z0-9-]{0,31}$/

const plain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isValidUnitName = (value: unknown): value is string =>
  typeof value === "string" && PRICE_PER_RE.test(value) && !FORBIDDEN_KEYS.has(value)

function parseDailyLimit(raw: unknown): { readonly valid: true; readonly value: SourceDailyLimit | undefined } | { readonly valid: false } {
  if (raw === undefined) return { valid: true, value: undefined }
  if (!plain(raw)) return { valid: false }
  if (!isValidUnitName(raw.unit)) return { valid: false }
  if (raw.required === true) {
    return { valid: true, value: { kind: "required", unit: raw.unit } }
  }
  if (typeof raw.limit === "number" && Number.isSafeInteger(raw.limit) && raw.limit > 0) {
    return { valid: true, value: { kind: "default", limit: raw.limit, unit: raw.unit } }
  }
  return { valid: false }
}

/**
 * Extract canonical cost facts from a manifest source entry.
 * Fails closed to `{ class: "metered" }` (paid, unknown unit price) if `cost` is malformed.
 */
export function sourceCostFactsOf(source: { readonly cost?: unknown; readonly dailyLimit?: unknown }): SourceCostFacts {
  const rawLimit = parseDailyLimit(source.dailyLimit)
  const dailyLimit = rawLimit.valid ? rawLimit.value : undefined
  const rawCost = source.cost
  if (!plain(rawCost)) {
    return { class: "metered", ...(dailyLimit !== undefined ? { dailyLimit } : {}) }
  }
  const cls = rawCost.class
  if (cls === "free") {
    return { class: "free", ...(dailyLimit !== undefined ? { dailyLimit } : {}) }
  }
  if (cls !== "metered" && cls !== "billed") {
    return { class: "metered", ...(dailyLimit !== undefined ? { dailyLimit } : {}) }
  }
  let units: SourceCostUnit[] | undefined
  if (rawCost.units !== undefined) {
    if (Array.isArray(rawCost.units) && rawCost.units.length > 0) {
      const seen = new Set<string>()
      const parsed: SourceCostUnit[] = []
      let ok = true
      for (const item of rawCost.units) {
        if (!plain(item) || !isValidUnitName(item.per) || seen.has(item.per)) {
          ok = false
          break
        }
        const micros = usdMicrosOf(item.usd)
        if (micros === undefined || micros <= 0) {
          ok = false
          break
        }
        seen.add(item.per)
        parsed.push({ per: item.per, usdMicros: micros })
      }
      if (ok) {
        parsed.sort((a, b) => (a.per < b.per ? -1 : a.per > b.per ? 1 : 0))
        units = parsed
      }
    }
  }
  if (cls === "billed" && units === undefined) {
    return { class: "metered", ...(dailyLimit !== undefined ? { dailyLimit } : {}) }
  }
  return {
    class: cls,
    ...(units !== undefined ? { units } : {}),
    ...(dailyLimit !== undefined ? { dailyLimit } : {}),
  }
}

/** Strictly parse persisted `SourceCostFacts` from durable storage; returns `undefined` on any malformed shape. */
export function parseStoredCostFacts(raw: unknown): SourceCostFacts | undefined {
  if (!plain(raw)) return undefined
  if (raw.class !== "free" && raw.class !== "metered" && raw.class !== "billed") return undefined
  for (const key of Object.keys(raw)) {
    if (key !== "class" && key !== "units" && key !== "dailyLimit") return undefined
  }
  let units: SourceCostUnit[] | undefined
  if (Object.hasOwn(raw, "units") && raw.units !== undefined) {
    if (raw.class === "free") return undefined
    if (!Array.isArray(raw.units) || raw.units.length === 0) return undefined
    const seen = new Set<string>()
    const parsed: SourceCostUnit[] = []
    for (const item of raw.units) {
      if (!plain(item)) return undefined
      for (const k of Object.keys(item)) {
        if (k !== "per" && k !== "usdMicros") return undefined
      }
      if (!isValidUnitName(item.per) || seen.has(item.per)) return undefined
      if (typeof item.usdMicros !== "number" || !Number.isSafeInteger(item.usdMicros) || item.usdMicros <= 0) {
        return undefined
      }
      seen.add(item.per)
      parsed.push({ per: item.per, usdMicros: item.usdMicros })
    }
    parsed.sort((a, b) => (a.per < b.per ? -1 : a.per > b.per ? 1 : 0))
    units = parsed
  }
  if (raw.class === "billed" && units === undefined) return undefined
  let dailyLimit: SourceDailyLimit | undefined
  if (Object.hasOwn(raw, "dailyLimit") && raw.dailyLimit !== undefined) {
    if (!plain(raw.dailyLimit)) return undefined
    if (raw.dailyLimit.kind === "required") {
      for (const k of Object.keys(raw.dailyLimit)) {
        if (k !== "kind" && k !== "unit") return undefined
      }
      if (!isValidUnitName(raw.dailyLimit.unit)) return undefined
      dailyLimit = { kind: "required", unit: raw.dailyLimit.unit }
    } else if (raw.dailyLimit.kind === "default") {
      for (const k of Object.keys(raw.dailyLimit)) {
        if (k !== "kind" && k !== "limit" && k !== "unit") return undefined
      }
      if (!isValidUnitName(raw.dailyLimit.unit)) return undefined
      if (typeof raw.dailyLimit.limit !== "number" || !Number.isSafeInteger(raw.dailyLimit.limit) || raw.dailyLimit.limit <= 0) {
        return undefined
      }
      dailyLimit = { kind: "default", limit: raw.dailyLimit.limit, unit: raw.dailyLimit.unit }
    } else {
      return undefined
    }
  }
  return {
    class: raw.class,
    ...(units !== undefined ? { units } : {}),
    ...(dailyLimit !== undefined ? { dailyLimit } : {}),
  }
}

/** Exact equality between two canonical `SourceCostFacts` values. */
export function costFactsEqual(a: SourceCostFacts, b: SourceCostFacts): boolean {
  if (a.class !== b.class) return false
  const aUnits = a.units
  const bUnits = b.units
  if ((aUnits === undefined) !== (bUnits === undefined)) return false
  if (aUnits !== undefined && bUnits !== undefined) {
    if (aUnits.length !== bUnits.length) return false
    for (let i = 0; i < aUnits.length; i += 1) {
      const a = aUnits[i]
      const b = bUnits[i]
      if (a === undefined || b === undefined || a.per !== b.per || a.usdMicros !== b.usdMicros) return false
    }
  }
  const aLimit = a.dailyLimit
  const bLimit = b.dailyLimit
  if ((aLimit === undefined) !== (bLimit === undefined)) return false
  if (aLimit !== undefined && bLimit !== undefined) {
    if (aLimit.kind !== bLimit.kind || aLimit.unit !== bLimit.unit) return false
    if (aLimit.kind === "default" && bLimit.kind === "default" && aLimit.limit !== bLimit.limit) return false
  }
  return true
}

/**
 * Compare previously approved cost facts against updated manifest cost facts.
 * Returns a concise reason when the update increases or loosens cost; `undefined` when it is free, unchanged,
 * cheaper, or adds/tightens a daily limit.
 */
export function costIncreaseBetween(prev: SourceCostFacts, next: SourceCostFacts): CostIncrease | undefined {
  if (next.class === "free") return undefined
  if (prev.class === "free") return { code: "free_to_paid", short: "free to paid" }

  if (prev.units !== undefined && next.units === undefined) {
    return { code: "price_unknown", short: "price unknown" }
  }
  if (prev.units === undefined && next.units !== undefined) {
    return { code: "price_changed", short: "price changed" }
  }
  if (prev.units !== undefined && next.units !== undefined) {
    const prevByUnit = new Map<string, number>()
    for (const unit of prev.units) prevByUnit.set(unit.per, unit.usdMicros)
    for (const unit of next.units) {
      const prior = prevByUnit.get(unit.per)
      if (prior === undefined) {
        return { code: "new_unit_price", short: `new price unit (${unit.per})` }
      }
      if (unit.usdMicros > prior) {
        return { code: "price_increased", short: `price per ${unit.per} increased` }
      }
    }
  }

  if (prev.dailyLimit !== undefined && next.dailyLimit === undefined) {
    return { code: "limit_removed", short: "daily limit removed" }
  }
  if (prev.dailyLimit !== undefined && next.dailyLimit !== undefined) {
    if (prev.dailyLimit.kind === "required" && next.dailyLimit.kind === "default") {
      return { code: "limit_loosened", short: "daily limit loosened" }
    }
    if (prev.dailyLimit.unit !== next.dailyLimit.unit) {
      return { code: "limit_unit_changed", short: "daily limit unit changed" }
    }
    if (
      prev.dailyLimit.kind === "default" &&
      next.dailyLimit.kind === "default" &&
      next.dailyLimit.limit > prev.dailyLimit.limit
    ) {
      return { code: "limit_increased", short: `daily limit raised (${prev.dailyLimit.limit} to ${next.dailyLimit.limit})` }
    }
  }

  return undefined
}
