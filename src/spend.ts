/**
 * Spending bounds, ceilings and measured usage for brokered target actions.
 *
 * A target action declares its combined `effects` in its installed manifest. When those effects include `spend`, the
 * catalogue refuses to broker it unless the trusted host supplies a finite current ceiling and, for a commit, the
 * approved bound for that plan; the target's preview answers a positive structured USD bound within that ceiling; and
 * the trusted host measures that exact commit within the bound and ceiling. The catalogue has no provider and
 * never invents a price, ceiling or usage. Absent, unconvertible, over-limit or changed evidence refuses before the paid
 * call, or is reported as uncertain without inviting a retry after dispatch.
 */
import { parseCostBoundMicros, parseMeasuredAmountMicros } from "@we-the-rebel-alliance/plugin-contract/execution"
import type { ActionItem } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { refusal, RegisterError } from "@we-the-rebel-alliance/plugin-contract/register"

/** A structured USD cost amount: whole USD micros, or a USD number convertible exactly to whole micros. */
export type SpendCostAmount = { readonly usd_micros: number } | { readonly usd: number }

/** Host-owned spending authority returned by the trusted host authority provider. */
export interface HostSpendAuthority {
  /** The current host ceiling for a paid action; parsed by the catalogue as a structured USD amount. */
  readonly ceiling: unknown
  /** The host-approved bound for the plan a commit carries; required for a paid commit. */
  readonly bound?: unknown
}

/** Validated host spending authority, normalised to exact USD micros. */
export interface ResolvedSpendAuthority {
  readonly ceilingUsdMicros: number
  readonly boundUsdMicros?: number
}

/** A spending refusal in the contract's form. */
interface SpendProblem {
  readonly code: "BUDGET_EXCEEDED" | "SCHEMA_VIOLATION"
  readonly what: string
  readonly next: string
}

/** A checked spending value, or a refusal. */
type SpendCheck<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problem: SpendProblem }

const EFFECTS = new Set(["local", "notify", "spend", "irreversible"])
const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** Exact whole USD micros for a non-negative finite USD number, or undefined when it cannot convert exactly. */
export function usdMicrosOf(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined
  if (value === 0) return 0
  const text = String(value)
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text)
  if (match === null) return undefined
  const whole = match[1] ?? ""
  const fraction = match[2] ?? ""
  const exponent = match[3] === undefined ? 0 : Number(match[3])
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 30) return undefined
  const digits = BigInt(`${whole}${fraction}`)
  const scale = exponent - fraction.length + 6
  let micros: bigint
  if (scale >= 0) {
    if (scale > 30) return undefined
    micros = digits * 10n ** BigInt(scale)
  } else {
    if (-scale > 30) return undefined
    const divisor = 10n ** BigInt(-scale)
    if (digits % divisor !== 0n) return undefined
    micros = digits / divisor
  }
  if (micros > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
  return Number(micros)
}

/** Parse a structured USD cost amount, which must state exactly one of usd_micros or usd. */
export function parseCostAmount(
  value: unknown,
  where: string,
): { readonly ok: true; readonly micros: number } | { readonly ok: false; readonly problem: string } {
  if (!plain(value)) return { ok: false, problem: `${where} must be a cost amount object` }
  const keys = Object.keys(value)
  if (keys.length !== 1) return { ok: false, problem: `${where} must state exactly one of usd_micros or usd` }
  const key = keys[0]
  if (key === "usd_micros") {
    const micros = value.usd_micros
    if (typeof micros !== "number" || !Number.isSafeInteger(micros) || micros < 0) {
      return { ok: false, problem: `${where}.usd_micros must be a non-negative safe integer` }
    }
    return { ok: true, micros }
  }
  if (key === "usd") {
    const micros = usdMicrosOf(value.usd)
    if (micros === undefined) return { ok: false, problem: `${where}.usd must convert exactly to whole non-negative USD micros` }
    return { ok: true, micros }
  }
  return { ok: false, problem: `${where}.${String(key)} is not a cost amount field` }
}

/** Validate and normalise the trusted host's spending authority; absent means paid actions cannot be brokered. */
export function parseHostSpendAuthority(
  raw: unknown,
): { readonly ok: true; readonly value: ResolvedSpendAuthority } | { readonly ok: false; readonly problem: string } {
  if (!plain(raw)) return { ok: false, problem: "spend must be an object with ceiling and optional bound" }
  for (const key of Object.keys(raw)) {
    if (key !== "ceiling" && key !== "bound") return { ok: false, problem: `spend.${key} is not a spending authority field` }
  }
  if (!Object.hasOwn(raw, "ceiling")) return { ok: false, problem: "spend.ceiling is required when spend is present" }
  const ceiling = parseCostAmount(raw.ceiling, "spend.ceiling")
  if (!ceiling.ok) return ceiling
  let boundMicros: number | undefined
  if (raw.bound !== undefined) {
    const bound = parseCostAmount(raw.bound, "spend.bound")
    if (!bound.ok) return bound
    if (bound.micros <= 0) return { ok: false, problem: "spend.bound must be positive" }
    boundMicros = bound.micros
  }
  return {
    ok: true,
    value: {
      ceilingUsdMicros: ceiling.micros,
      ...(boundMicros === undefined ? {} : { boundUsdMicros: boundMicros }),
    },
  }
}

/** The target action's combined effects, checked before any grant lookup or target status. True when it spends. */
export function actionSpending(action: ActionItem): boolean {
  const effects = action.effects as unknown
  if (!Array.isArray(effects) || effects.length === 0 || effects.some((effect) => typeof effect !== "string" || !EFFECTS.has(effect))) {
    throw new RegisterError(
      refusal(
        "SCHEMA_VIOLATION",
        `${action.id} has no valid combined effects declaration`,
        "Fix the target plugin's action declaration before previewing or committing it.",
      ),
    )
  }
  if (new Set(effects).size !== effects.length) {
    throw new RegisterError(
      refusal("SCHEMA_VIOLATION", `${action.id} repeats an action effect`, "Fix the target plugin's action declaration before previewing or committing it."),
    )
  }
  if (effects.includes("local") && effects.length !== 1) {
    throw new RegisterError(
      refusal("SCHEMA_VIOLATION", `${action.id} combines local with another effect`, "Fix the target plugin's action declaration so local is exclusive."),
    )
  }
  return effects.includes("spend")
}

/** Refuse a spend action before any target status, session or plan without enforceable host authority. */
export function requireSpendAuthority(spend: ResolvedSpendAuthority | undefined, phase: "preview" | "commit", actionId: string): ResolvedSpendAuthority {
  if (spend === undefined) {
    throw new RegisterError(
      refusal(
        "BUDGET_EXCEEDED",
        `${actionId} declares effects spend and the trusted host supplies no finite spending ceiling`,
        "Have the trusted host provide a finite spend ceiling in its authority provider before previewing or committing a paid action; do not execute it without a host-enforced ceiling.",
      ),
    )
  }
  if (spend.ceilingUsdMicros <= 0) {
    throw new RegisterError(
      refusal(
        "BUDGET_EXCEEDED",
        `${actionId} declares effects spend and the host spending ceiling is zero`,
        "Raise the host ceiling for this paid action, or do not preview or commit it.",
      ),
    )
  }
  if (phase === "commit") {
    if (spend.boundUsdMicros === undefined) {
      throw new RegisterError(
        refusal(
          "BUDGET_EXCEEDED",
          `${actionId} declares effects spend and the host supplies no approved cost bound for this plan`,
          "Have the host bind a positive finite bound for the confirmed plan before dispatching a paid commit.",
        ),
      )
    }
    if (spend.boundUsdMicros > spend.ceilingUsdMicros) {
      throw new RegisterError(
        refusal(
          "BUDGET_EXCEEDED",
          `the host-approved bound ${spend.boundUsdMicros} micros exceeds the current host ceiling ${spend.ceilingUsdMicros} micros`,
          "Lower the approved bound, raise the current ceiling or do not commit this paid action.",
        ),
      )
    }
  }
  return spend
}

/** True when two host spending authorities state the same ceiling and bound. */
export function sameSpendAuthority(left: ResolvedSpendAuthority | undefined, right: ResolvedSpendAuthority | undefined): boolean {
  return left?.ceilingUsdMicros === right?.ceilingUsdMicros && left?.boundUsdMicros === right?.boundUsdMicros
}

/** Check a spend action's preview cost is a positive structured USD bound within the host ceiling. */
export function checkPreviewBound(cost: unknown, ceilingUsdMicros: number, actionId: string): SpendCheck<number> {
  if (cost === undefined) {
    return {
      ok: false,
      problem: {
        code: "BUDGET_EXCEEDED",
        what: `${actionId} declares effects spend but its preview supplied no structured USD cost bound`,
        next: "Do not commit it; have the target plugin return a positive cost bound as { usd_micros } or exact { usd } in preview.cost.",
      },
    }
  }
  const parsed = parseCostBoundMicros(cost)
  if (!parsed.ok) {
    return {
      ok: false,
      problem: {
        code: "BUDGET_EXCEEDED",
        what: `${actionId} declares effects spend but its preview cost is not an enforceable bound: ${parsed.what}`,
        next: "Do not commit it; have the target plugin return a positive cost bound as { usd_micros } or exact { usd } in preview.cost.",
      },
    }
  }
  if (parsed.micros <= 0) {
    return {
      ok: false,
      problem: {
        code: "BUDGET_EXCEEDED",
        what: `${actionId} declares effects spend but its preview cost bound is zero`,
        next: "Do not commit it; have the target plugin return a positive finite bound rather than a zero placeholder.",
      },
    }
  }
  if (parsed.micros > ceilingUsdMicros) {
    return {
      ok: false,
      problem: {
        code: "BUDGET_EXCEEDED",
        what: `the preview cost bound ${parsed.micros} micros exceeds the current host ceiling ${ceilingUsdMicros} micros`,
        next: "Do not commit it; lower the cost, raise the host ceiling or choose another action.",
      },
    }
  }
  return { ok: true, value: parsed.micros }
}

/** A target may report a bound or usage. Only the host ledger supplies a measurement. */
export function checkCommitBound(cost: unknown, boundUsdMicros: number, ceilingUsdMicros: number, actionId: string): SpendCheck<number> {
  const bound = parseCostBoundMicros(cost)
  const parsed = bound.ok ? bound : parseMeasuredAmountMicros(cost)
  if (!parsed.ok) {
    return {
      ok: false,
      problem: {
        code: "SCHEMA_VIOLATION",
        what: `${actionId} has an invalid USD cost report: ${parsed.what}`,
        next: "Do not retry automatically; reconcile the target's measured usage with the provider before starting a new paid action commit.",
      },
    }
  }
  return checkLimits(parsed.micros, boundUsdMicros, ceilingUsdMicros)
}

function checkLimits(micros: number, boundUsdMicros: number, ceilingUsdMicros: number): SpendCheck<number> {
  if (micros > boundUsdMicros) {
    return {
      ok: false,
      problem: {
        code: "BUDGET_EXCEEDED",
        what: `the amount ${micros} micros exceeds the authorised bound ${boundUsdMicros} micros`,
        next: "Do not retry automatically; reconcile the target's measured usage or raise the authorised bound before starting a new paid action commit.",
      },
    }
  }
  if (micros > ceilingUsdMicros) {
    return {
      ok: false,
      problem: {
        code: "BUDGET_EXCEEDED",
        what: `the amount ${micros} micros exceeds the current host ceiling ${ceilingUsdMicros} micros`,
        next: "Do not retry automatically; reconcile the target's measured usage or raise the current ceiling before starting a new paid action commit.",
      },
    }
  }
  return { ok: true, value: micros }
}

/** A host resolution is scoped to the verified caller, account and action. Check its proof against both identifiers. */
export async function settleAction(
  measure: () => unknown,
  callID: string,
  planId: string,
  actionId: string,
  bound: number,
  ceiling: number,
): Promise<void> {
  let proof: unknown
  try {
    proof = structuredClone(await measure())
  } catch {
    proof = undefined
  }
  if (!plain(proof) || Object.keys(proof).length !== 3 || proof.callID !== callID || proof.planId !== planId ||
    !Object.hasOwn(proof, "usd_micros") || typeof proof.usd_micros !== "number" || !Number.isSafeInteger(proof.usd_micros) || proof.usd_micros < 0) {
    refuseSpend({
      code: "SCHEMA_VIOLATION",
      what: `${actionId} has no trusted measurement for this call and plan`,
      next: "Do not retry automatically; reconcile the target's measured usage with the provider.",
    })
  }
  const checked = checkLimits(proof.usd_micros, bound, ceiling)
  if (!checked.ok) refuseSpend(checked.problem)
}

/** Throw a validated spending refusal in the contract's form. */
export function refuseSpend(problem: SpendProblem): never {
  throw new RegisterError(refusal(problem.code, problem.what, problem.next))
}
