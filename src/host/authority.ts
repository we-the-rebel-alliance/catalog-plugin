/**
 * The catalogue's private trusted-host authority capability.
 *
 * A trusted host loader installs one provider on the plugin context before setup. The provider is called afresh for
 * every actual invocation and must return the verified host principal, the current grant records, the authenticated
 * destination and (for events) a durable cursor store from the host's own state. Nothing here reads authority from
 * plugin options, permission rules, manifest metadata, request JSON or `call.principal`.
 *
 * The capability lives only in this module copy's private WeakMap. It is never placed in options, a context property,
 * a public symbol or an environment variable. On a stock OpenCode host, where no trusted loader hook is available, the
 * provider is absent and the handlers use the person's `options.grants`.
 */
import type { HostPrincipal } from "@we-the-rebel-alliance/plugin-contract/credentials"
import type { Price } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { ReadAuthenticatedUsage, ReadCostAuthority, ReadCursorRecord, ReadPolicyCheckpoint, ReadPolicyDestination } from "@we-the-rebel-alliance/plugin-contract/read-policy"
import type { HostSpendAuthority } from "../spend.ts"

/** The actual invocation metadata the trusted host resolver receives; caller JSON identity is never included. */
export interface HostInvocation {
  readonly sessionID: string
  readonly agent: string
  readonly messageID: string
  readonly callID: string
  readonly door: string
  readonly traceparent: string
  readonly tracestate?: string
  readonly check?: ReadPolicyCheckpoint
  /** Correlation only. The consumer supplies this id and cannot attest to usage. */
  readonly brokerInvocationId?: string
  /** The target policy's own paid dispatch, and its session once opened. */
  readonly invocationId?: string
  readonly targetSessionID?: string
  /** Present when the host must supply a measurement for that exact dispatch. */
  readonly usageInvocationId?: string
  /** Requested snapshot values for the host to compare with its own grants. These are untrusted data. */
  readonly requestedParams?: Readonly<Record<string, unknown>>
  readonly consumer: string
  readonly package: string
  readonly source?: string
  readonly action?: string
  readonly account?: string
  /** Lasting provider owner id for `account`, when known from live status. */
  readonly ownerId?: string
  /** Present on an action call: preview writes nothing; commit dispatches the confirmed plan. */
  readonly phase?: "preview" | "commit"
  /** Present on an action commit: the target plan the host approved. */
  readonly planId?: string
}

/** The trusted scope of one opaque events cursor in the host's cursor store. */
export interface HostCursorKey {
  readonly cursor: string
  readonly principal: string
  readonly tenant: string
  readonly consumer: string
  readonly package: string
  readonly source: string
  readonly account: string
  /** Lasting provider owner id for `account`, when known from live status. */
  readonly ownerId?: string
  readonly grantId: string
}

/** A host-owned durable cursor store; the catalogue keeps no cursor state of its own in process memory. */
export interface HostCursorStore {
  get(key: HostCursorKey): Promise<ReadCursorRecord | undefined> | ReadCursorRecord | undefined
  set(key: HostCursorKey, record: ReadCursorRecord): Promise<void> | void
}

/** One fresh host authority answer for an invocation. */
export interface HostAuthorityGrant {
  /** The host-authenticated principal; grants are bound to its derived principal and tenant. */
  readonly principal: HostPrincipal
  /** Current grant records from the host's trusted authority store, validated by the catalogue. */
  readonly grants: readonly unknown[]
  /** The host-authenticated destination and its audience authority. */
  readonly destination: ReadPolicyDestination
  /** Optional host feed partition parameters; included consistently in evidence, binding and cache hashes. */
  readonly feedParameters?: Readonly<Record<string, unknown>>
  /** Optional host-verified capabilities for authority-bound params. */
  readonly authorities?: readonly string[]
  /** Independently approved exact parameter values, in addition to the required capabilities. */
  readonly authorisedParams?: Readonly<Record<string, unknown>>
  /** Current source owner and spending evidence, checked by the contract at each read checkpoint. */
  readonly readOwnerId?: string
  readonly readCost?: ReadCostAuthority
  readonly readUsage?: ReadAuthenticatedUsage
  readonly readUnitPrices?: { readonly invocationId: string; readonly units: readonly Price[] }
  /** Durable cursor storage for events pagination; required for events reads. */
  readonly cursors?: HostCursorStore
  /** Host-owned spending ceiling and, on a paid commit, the approved bound for the plan. */
  readonly spend?: HostSpendAuthority | undefined
  /** Private ledger lookup for this invocation. Resolve after the target call, including an uncertain response. */
  readonly measureAction?: () => unknown
}

/** The trusted host resolver called per actual invocation. */
export interface HostAuthorityProvider {
  authorize(request: HostInvocation): HostAuthorityGrant | undefined | Promise<HostAuthorityGrant | undefined>
}

/** The trusted loader's bundle-local installation handle. */
export interface HostAuthorityRegistration {
  /** Bind the resolver to one host-owned plugin context before `setup`. */
  install(context: object): void
}

const installedProviders = new WeakMap<object, HostAuthorityProvider>()

const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * Create a private host authority registration for a trusted host loader. Each loaded copy of this module owns its
 * own WeakMap; the loader must call this factory in the same copy the plugin bundle uses, before setup.
 */
export function createHostAuthorityRegistration(provider: HostAuthorityProvider): HostAuthorityRegistration {
  if (!plain(provider) || typeof provider.authorize !== "function") {
    throw new Error(
      "OPTIONS_INVALID: createHostAuthorityRegistration needs a host-controlled provider with an authorize function. Next step: pass the trusted host authority provider from the host loader.",
    )
  }
  const checked: HostAuthorityProvider = Object.freeze({ authorize: provider.authorize.bind(provider) })
  return {
    install(context) {
      if (typeof context !== "object" || context === null) {
        throw new Error(
          "OPTIONS_INVALID: createHostAuthorityRegistration(...).install(context) needs the plugin context object. Next step: call it from the trusted loader on each plugin context before setup.",
        )
      }
      const existing = installedProviders.get(context)
      if (existing !== undefined && existing !== checked) {
        throw new Error(
          "OPTIONS_INVALID: this plugin context already has a different trusted host authority provider. Next step: install one provider per plugin instance.",
        )
      }
      if (existing === undefined) installedProviders.set(context, checked)
    },
  }
}

/** The private host authority provider installed for a plugin context, if any. */
export function hostAuthorityOf(context: object): HostAuthorityProvider | undefined {
  if (typeof context !== "object" || context === null) return undefined
  return installedProviders.get(context)
}

/** The invocation metadata a handler passes to the trusted host resolver. */
export function invocationFrom(
  call: {
    readonly sessionID: string
    readonly agent: string
    readonly messageID: string
    readonly id: string
    readonly door: string
    readonly traceparent: string
    readonly tracestate?: string | undefined
  },
  route: {
    readonly consumer: string
    readonly package: string
    readonly source?: string
    readonly action?: string
    readonly account?: string
    readonly ownerId?: string
    readonly phase?: "preview" | "commit"
    readonly planId?: string
  },
  check?: ReadPolicyCheckpoint,
): HostInvocation {
  return {
    sessionID: call.sessionID,
    agent: call.agent,
    messageID: call.messageID,
    callID: call.id,
    door: call.door,
    traceparent: call.traceparent,
    ...(call.tracestate === undefined ? {} : { tracestate: call.tracestate }),
    ...(check === undefined ? {} : { check }),
    consumer: route.consumer,
    package: route.package,
    ...(route.source === undefined ? {} : { source: route.source }),
    ...(route.action === undefined ? {} : { action: route.action }),
    ...(route.account === undefined ? {} : { account: route.account }),
    ...(route.ownerId === undefined ? {} : { ownerId: route.ownerId }),
    ...(route.phase === undefined ? {} : { phase: route.phase }),
    ...(route.planId === undefined ? {} : { planId: route.planId }),
  }
}
