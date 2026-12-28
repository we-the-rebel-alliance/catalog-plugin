/**
 * Per-read timeout option parsing and abort-aware timeout racing for `broker_read`.
 *
 * The default is five minutes (`300_000` ms). A target plugin or status RPC that ignores `AbortSignal` is still cut
 * off cleanly after the timeout with `UNAVAILABLE`, without unhandled rejections or blocking on a hung
 * `session.close()`. Deadlines use the monotonic `performance.now()` clock so wall-clock jumps cannot skew them.
 */
import { SourceError } from "@we-the-rebel-alliance/plugin-contract/events"

/** Default per-read timeout for `broker_read` (five minutes). */
export const DEFAULT_BROKER_READ_TIMEOUT_MS = 300_000

/** Maximum delay accepted by `setTimeout` without signed 32-bit integer overflow. */
export const MAX_BROKER_READ_TIMEOUT_MS = 2_147_483_647

/** Maximum time to wait for a normal ephemeral `session.close()` before returning without blocking. */
export const DEFAULT_CLOSE_TIMEOUT_MS = 1_000

/** Shared monotonic deadline for one `broker_read` call across its status, session and target RPC steps. */
export interface ReadTimeoutBudget {
  readonly timeoutMs: number
  readonly deadlineMs: number
}

/** Options controlling one timed step inside `broker_read`. */
export interface RaceWithTimeoutOptions<T> {
  readonly deadlineMs?: number
  readonly callerSignal?: AbortSignal
  readonly onTimeout?: () => void
  readonly onAbort?: () => void
  readonly onLateResolve?: (value: T) => void
}

function brokerReadTimeoutOptionError(problem: string): Error {
  return new Error(
    `OPTIONS_INVALID: options.brokerReadTimeoutMs ${problem}. Next step: fix the plugin's brokerReadTimeoutMs option.`,
  )
}

/** Parse and validate `options.brokerReadTimeoutMs`, defaulting to `DEFAULT_BROKER_READ_TIMEOUT_MS` (300_000 ms). */
export function parseBrokerReadTimeoutOption(options: Readonly<Record<string, unknown>>): number {
  if (!Object.hasOwn(options, "brokerReadTimeoutMs") || options.brokerReadTimeoutMs === undefined) {
    return DEFAULT_BROKER_READ_TIMEOUT_MS
  }
  const raw = options.brokerReadTimeoutMs
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_BROKER_READ_TIMEOUT_MS) {
    throw brokerReadTimeoutOptionError(`must be an integer between 1 and ${MAX_BROKER_READ_TIMEOUT_MS}`)
  }
  return raw
}

/** Build a contract `UNAVAILABLE` error naming the target and configured timeout duration. */
export function readTimeoutError(label: string, timeoutMs: number): SourceError {
  return new SourceError({
    code: "UNAVAILABLE",
    what: `${label} timed out after ${timeoutMs} ms`,
    next: "Try again later; if it keeps timing out, check the plugin's status.",
  })
}

/** Build a contract `UNAVAILABLE` error reported when a caller cancels a read before timeout. */
export function readAbortedError(label: string): SourceError {
  return new SourceError({
    code: "UNAVAILABLE",
    what: `${label} was aborted`,
    next: "Retry the read if it is still needed.",
  })
}

/** Create a per-read timeout budget anchored to the monotonic clock (`performance.now()`). */
export function createReadBudget(timeoutMs: number): ReadTimeoutBudget {
  return { timeoutMs, deadlineMs: performance.now() + timeoutMs }
}

/** Combine optional abort signals without dropping any active cancellation source. */
export function combineSignals(...signals: ReadonlyArray<AbortSignal | undefined>): AbortSignal | undefined {
  const present = signals.filter((signal): signal is AbortSignal => signal !== undefined)
  if (present.length === 0) return undefined
  if (present.length === 1) return present[0]
  return AbortSignal.any(present)
}

/** Start closing an ephemeral session without awaiting completion or leaking an unhandled rejection. */
export function fireAndForgetClose(session: { close(): Promise<void> }): void {
  try {
    void Promise.resolve(session.close()).catch(() => undefined)
  } catch {
    // Ignore synchronous close failures on a timed-out or aborted session.
  }
}

/**
 * Close an ephemeral session cleanly without ever hanging indefinitely.
 *
 * When the call was already aborted or timed out, or no budget remains, starts `close()` without awaiting it.
 * Otherwise awaits `close()` for at most `min(maxCloseMs, remaining budget)` and swallows errors so neither a hung
 * nor a failing `close()` can mask a read outcome or block `autoCheckout.release()`.
 */
export async function closeSessionBounded(
  session: { close(): Promise<void> },
  options: {
    readonly deadlineMs?: number
    readonly aborted?: boolean
    readonly maxCloseMs?: number
  } = {},
): Promise<void> {
  if (options.aborted === true) {
    fireAndForgetClose(session)
    return
  }
  const cap = options.maxCloseMs ?? DEFAULT_CLOSE_TIMEOUT_MS
  const remainingMs = options.deadlineMs === undefined ? cap : Math.min(cap, options.deadlineMs - performance.now())
  if (remainingMs <= 0) {
    fireAndForgetClose(session)
    return
  }
  let closing: Promise<void>
  try {
    closing = Promise.resolve(session.close()).catch(() => undefined)
  } catch {
    return
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      closing,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(1, remainingMs))
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Race `run(signal)` against the timeout budget and any caller `AbortSignal`.
 *
 * If `callerSignal` is already aborted, returns immediately without invoking `run(signal)`. If `callerSignal` aborts
 * mid-flight, rejects immediately with a non-timeout abort error even when `run` ignores `AbortSignal`. On timeout,
 * `controller.abort(error)` runs so cooperative targets stop promptly, and `Promise.race` rejects with `UNAVAILABLE`
 * even if the target ignores `signal`. Timers and abort listeners are always cleaned up in `finally`, losing promises
 * suppress late rejections, and `onLateResolve` runs inside `try/catch`.
 */
export async function raceWithReadTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
  options: RaceWithTimeoutOptions<T> = {},
): Promise<T> {
  const callerSignal = options.callerSignal
  const abortError = readAbortedError(label)
  if (callerSignal?.aborted === true) {
    options.onAbort?.()
    throw abortError
  }
  const timeoutError = readTimeoutError(label, timeoutMs)
  const remainingMs = options.deadlineMs === undefined ? timeoutMs : options.deadlineMs - performance.now()
  if (remainingMs <= 0) {
    options.onTimeout?.()
    throw timeoutError
  }
  const controller = new AbortController()
  const signal = combineSignals(callerSignal, controller.signal) ?? controller.signal
  const work = run(signal)
  let raceWinner: "work" | "abort" | "timeout" | undefined
  const invokeLateResolve = (value: T): void => {
    try {
      options.onLateResolve?.(value)
    } catch {
      // Ignore errors from late-settlement cleanup callbacks.
    }
  }
  const workRacer = work.then(
    (value) => {
      if (raceWinner === undefined) {
        raceWinner = "work"
      } else if (raceWinner !== "work") {
        invokeLateResolve(value)
      }
      return value
    },
    (error) => {
      if (raceWinner === undefined) raceWinner = "work"
      throw error
    },
  )
  // Always observe late rejections so an abandoned promise never triggers an unhandled rejection.
  workRacer.catch(() => undefined)
  // Handle a caller signal that aborted synchronously while run(signal) was starting.
  const isAborted = (target: AbortSignal | undefined): boolean => target?.aborted === true
  if (isAborted(callerSignal)) {
    raceWinner = "abort"
    options.onAbort?.()
    throw abortError
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let onCallerAbort: (() => void) | undefined
  try {
    const racers: Promise<T>[] = [
      workRacer,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          if (raceWinner !== undefined) return
          raceWinner = "timeout"
          options.onTimeout?.()
          controller.abort(timeoutError)
          reject(timeoutError)
        }, Math.max(1, remainingMs))
        timer.unref?.()
      }),
    ]
    if (callerSignal !== undefined) {
      racers.push(
        new Promise<never>((_resolve, reject) => {
          onCallerAbort = () => {
            if (raceWinner !== undefined) return
            raceWinner = "abort"
            options.onAbort?.()
            reject(abortError)
          }
          callerSignal.addEventListener("abort", onCallerAbort, { once: true })
        }),
      )
    }
    return await Promise.race(racers)
  } catch (error) {
    if (raceWinner === "timeout") throw timeoutError
    if (raceWinner === "abort") throw abortError
    throw error
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (callerSignal !== undefined && onCallerAbort !== undefined) {
      callerSignal.removeEventListener("abort", onCallerAbort)
    }
  }
}
