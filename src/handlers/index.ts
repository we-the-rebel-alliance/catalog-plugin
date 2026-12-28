/**
 * The handler table: one entry per method the manifest declares, by the method's name.
 *
 * A handler says what one method looks like and does the work; `register` adds the doors, the account resolution, the
 * permission assertions and the answer checks. The catalog has no provider: its "provider" is OpenCode's own host, and
 * `src/host/` is the only place that touches sessions and the target plugins' RPC.
 */
import type { Manifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { HandlerTable, MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import type { AutoGrantLedger, CallerSessionReader } from "../auto-grants.ts"
import type { OptionGrantSpec } from "../grants.ts"
import type { CallHost } from "../host/broker.ts"
import type { HostAuthoritySource } from "../host/policy.ts"
import { brokerActCommitHandler } from "./broker-act-commit.ts"
import { brokerActHandler } from "./broker-act.ts"
import { brokerReadHandler } from "./broker-read.ts"
import { listHandler } from "./list.ts"
import { statusHandler } from "./status.ts"

/** The plugin state the handlers may read, built once in `setup`. */
export interface HandlerRuntime {
  /** The installed manifest, which `statusAnswer` states and which names the plugin. */
  readonly manifest: Manifest
  /** The package version, which `status` reports. */
  readonly version: string
  /** The OpenCode release the plugin runs on. */
  readonly hostVersion: string
  /** The clock a listing's `asOf` is stamped with; tests pass a fixed one. */
  readonly clock: () => number
  /** The host's time zone, in which a relative `since` is resolved. */
  readonly timeZone: string
  /** The consumer grants configured through `options.grants`, used when no host authority is installed. */
  readonly grants?: readonly OptionGrantSpec[]
  /** Per-read timeout in milliseconds for `broker_read` (defaults to `300_000`). */
  readonly brokerReadTimeoutMs?: number
  /** Automatic read-only grants ledger derived from connected accounts (used when no explicit grant applies). */
  readonly autoGrants?: AutoGrantLedger
  /** Read the calling session directly from the host to verify background-worker-only auto-grant callers. */
  readonly sessionGet?: CallerSessionReader
  /** True when a private trusted host authority provider is installed; defaults to true when omitted. */
  readonly hasAuthority?: () => boolean
  /**
   * The private trusted host-supplied authority resolver, called afresh for each actual invocation/checkpoint. It
   * supplies the verified principal, current grants, destination and cursor store; absent/malformed authority fails
   * closed. Nothing is read from plugin options, permission rules, metadata or caller JSON.
   */
  readonly authority: HostAuthoritySource
  /** The host a brokered call runs through, bound to the calling session's agent. */
  readonly host: (call: MethodCall) => CallHost
}

/** Every method's handler. */
export function handlersFor(runtime: HandlerRuntime): HandlerTable {
  return {
    status: statusHandler(runtime),
    list: listHandler(runtime),
    broker_read: brokerReadHandler(runtime),
    broker_act: brokerActHandler(runtime),
    broker_act_commit: brokerActCommitHandler(runtime),
  }
}
