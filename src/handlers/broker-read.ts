/**
 * `broker_read`: one read of a named plugin's source, for a consumer.
 *
 * The request is the contract's v2 `BrokerRequest` (contract §14). The catalogue first asks the private trusted host
 * authority resolver for this actual invocation; without it, or when it is malformed or refuses, the read fails
 * closed. The provider supplies the verified principal, current grants, authenticated destination and durable cursor
 * store. No authority is taken from plugin options, permission rules, manifest metadata, request JSON or call.principal.
 *
 * Every authority, selection and snapshot-parameter check runs before any target status or session. Declared `$me`
 * conditions are resolved through typed source declarations: non-`$me` params are validated before any status lookup,
 * and a target status owner is used only when it affirmatively reports `verified: true`.
 *
 * The supplied cache partition key must equal the plan's key. Events cursors use the contract's stored cursor record
 * and `verifyCursorCommit`, bind their expiry to the grant authority, and persist only in the trusted host cursor
 * store; missing or unbound state refuses with an explicit restart. A caller's cursor is never restamped.
 *
 * Every refusal is a contract `BrokerAnswer` with `offered: true, ok: false`, including target and account refusals.
 */
import { sessionRules } from "@we-the-rebel-alliance/plugin-contract/access"
import { canonicalJson, consentHash } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { isOutputName } from "@we-the-rebel-alliance/plugin-contract/outputs"
import { resolveParams, resolveSince } from "@we-the-rebel-alliance/plugin-contract/params"
import { pickProblemsForOutput } from "@we-the-rebel-alliance/plugin-contract/pick"
import { acceptAnswer, read, statusAliases, type ReadHost, type ReadRequest } from "@we-the-rebel-alliance/plugin-contract/read"
import {
  beginReadPolicy,
  checkCursorRecord,
  compileReadPolicySource,
  createCursorRecord,
  resolveReadPolicyParams,
  resolveSelection,
  verifyCursorCommit,
  type ReadCursorRecord,
  type ReadPolicyAttachment,
  type ReadPolicyPlan,
  type ReadPolicySource,
} from "@we-the-rebel-alliance/plugin-contract/read-policy"
import { refusal, RegisterError, type MethodCall, type MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { failureAnswer, errorAnswer } from "../failure.ts"
import {
  accountStatesFromStatus,
  allowedAutoConsumerFor,
  allowedWorkerActionsFor,
  assertAutoGrantCaller,
  FORBIDDEN_KEYS,
  hasExplicitReadGrant,
  type AutoGrantCheckout,
} from "../auto-grants.ts"
import {
  checkReadGrant,
  grantIdFor,
  optionReadGrant,
  precheckOptionReadGrant,
  revisionFor,
  selectionFor,
  type GrantSpec,
  type OptionScope,
} from "../grants.ts"
import { invocationFrom, type HostCursorKey } from "../host/authority.ts"
import type { CallHost } from "../host/broker.ts"
import { accountFor, declaredSource, resolveTarget } from "../host/target.ts"
import { catalogReadPolicy, resolveAuthority, type CallerIdentity } from "../host/policy.ts"
import { isBrokerRequest, isLegacyBrokerRequest, type LegacyBrokerRequest, validDisabledSources } from "../requests.ts"
import {
  closeSessionBounded,
  createReadBudget,
  DEFAULT_BROKER_READ_TIMEOUT_MS,
  fireAndForgetClose,
  raceWithReadTimeout,
  type ReadTimeoutBudget,
} from "../timeout.ts"
import { OBJECT, REQUEST } from "./shared.ts"
import type { HandlerRuntime } from "./index.ts"

/** Wrap a target's `status` RPC with the per-read timeout budget and abort signal. */
function withTimedStatus(
  host: CallHost,
  target: { readonly package: string; readonly manifest: { readonly sources: readonly { readonly id: string }[] } },
  sourceId: string,
  account: string | undefined,
  budget: ReadTimeoutBudget,
  getCallerSignal: () => AbortSignal | undefined,
  onAbandoned: () => void,
): { status(request: { readonly package: string }): Promise<unknown> } {
  return {
    status: async (request) => {
      const callerSignal = getCallerSignal()
      const answer = await raceWithReadTimeout(
        (signal) => host.status({ package: request.package, signal }),
        budget.timeoutMs,
        `${target.package} (${sourceId}) status`,
        {
          deadlineMs: budget.deadlineMs,
          ...(callerSignal === undefined ? {} : { callerSignal }),
          onTimeout: onAbandoned,
          onAbort: onAbandoned,
        },
      )
      // Check each status used to fence a read. Never remove an alias to
      // resolve an ambiguous request, or let a grant override a disabled feed.
      if (plain(answer) && Array.isArray(answer.accounts)) {
        for (const entry of answer.accounts) {
          if (!plain(entry) || (account !== undefined && account !== entry.alias) || entry.disabledSources === undefined) continue
          if (!validDisabledSources(entry.disabledSources, target.manifest.sources)) {
            throw new RegisterError(refusal("SCHEMA_VIOLATION", "invalid disabled sources in account status", "Check the plugin status."))
          }
          if (entry.disabledSources.includes(sourceId)) {
            throw new RegisterError(refusal("SOURCE_DISABLED", `${sourceId} is disabled for this account`, "Check the account source settings."))
          }
        }
      }
      return answer
    },
  }
}

const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** Top-level `$me` values and the param object, using the contract's whole-value marker condition. */
function topLevelMeParams(params: unknown): { readonly ok: true; readonly names: readonly string[]; readonly values: Record<string, unknown> } | { readonly ok: false } {
  if (params === undefined) return { ok: true, names: [], values: {} }
  if (!plain(params)) return { ok: false }
  return { ok: true, names: Object.keys(params).filter((name) => params[name] === "$me"), values: params }
}

/** A typed source copy without the `$me` params already checked by their declarations, for pre-status validation. */
function withoutMeParams(source: ReadPolicySource, names: readonly string[]): ReadPolicySource {
  if (names.length === 0 || source.params === undefined) return source
  return {
    ...source,
    params: Object.fromEntries(Object.entries(source.params).filter(([name]) => !names.includes(name))),
  }
}

/** An affirmative provider-verified owner id for the account from the target's status, when one exists. */
async function verifiedOwner(
  host: { status(request: { readonly package: string }): Promise<unknown> },
  target: { readonly package: string },
  account: string,
): Promise<string | undefined> {
  const targetAlias = account.trim()
  if (targetAlias === "" || FORBIDDEN_KEYS.has(targetAlias)) return undefined
  const answer = await host.status({ package: target.package })
  if (!plain(answer) || !Array.isArray(answer.accounts)) return undefined
  let matched: string | undefined
  let seen = 0
  for (const entry of answer.accounts) {
    if (!plain(entry) || typeof entry.alias !== "string") continue
    if (entry.alias.trim() !== targetAlias) continue
    seen += 1
    if (seen > 1) return undefined
    const owner = entry.owner
    if (!plain(owner) || owner.verified !== true) return undefined
    if (typeof owner.id !== "string") return undefined
    const id = owner.id.trim()
    if (id === "" || FORBIDDEN_KEYS.has(id)) return undefined
    matched = id
  }
  return matched
}

function refused(code: Parameters<typeof refusal>[0], what: string, next: string) {
  return { offered: true as const, ok: false as const, ...errorAnswer(new RegisterError(refusal(code, what, next))) }
}

type ReturnedOwnerResult =
  | { readonly state: "absent" }
  | { readonly state: "valid"; readonly id: string }
  | { readonly state: "invalid" }

function returnedOwnerId(value: unknown): ReturnedOwnerResult {
  if (!plain(value) || !Object.hasOwn(value, "owner") || value.owner === undefined) {
    return { state: "absent" }
  }
  const owner = value.owner
  if (!plain(owner)) return { state: "invalid" }
  if (!Object.hasOwn(owner, "id") || owner.id === undefined) return { state: "invalid" }
  const raw = owner.id
  if (typeof raw !== "string") return { state: "invalid" }
  const trimmed = raw.trim()
  if (trimmed.length === 0 || FORBIDDEN_KEYS.has(trimmed)) return { state: "invalid" }
  return { state: "valid", id: trimmed }
}

function cursorKey(
  caller: CallerIdentity,
  request: {
    readonly consumer: string
    readonly package: string
    readonly source: string
    readonly account: string
    readonly grantId: string
    readonly ownerId?: string
  },
  cursor: string,
): HostCursorKey {
  return {
    cursor,
    principal: caller.principal,
    tenant: caller.tenant,
    consumer: request.consumer,
    package: request.package,
    source: request.source,
    account: request.account,
    ...(request.ownerId === undefined ? {} : { ownerId: request.ownerId }),
    grantId: request.grantId,
  }
}

/** Execute a read configured through `options.grants` or automatic connection-derived grants on plain OpenCode. */
async function readWithOptionGrants(runtime: HandlerRuntime, request: LegacyBrokerRequest, call: MethodCall) {
  const host = runtime.host(call)
  const target = await resolveTarget(host, request)
  const source = declaredSource(target, request.source)
  const budget = createReadBudget(runtime.brokerReadTimeoutMs ?? DEFAULT_BROKER_READ_TIMEOUT_MS)
  let abandoned = false
  let autoCheckout: AutoGrantCheckout | undefined
  const getCallerSignal = (): AbortSignal | undefined => autoCheckout?.signal ?? call.signal
  const timedHost = withTimedStatus(host, target, source.id, request.account, budget, getCallerSignal, () => {
    abandoned = true
  })
  const grants = runtime.grants ?? []
  const explicit = hasExplicitReadGrant(grants, request.consumer, request.source)
  let account: string
  let grant: ReturnType<typeof optionReadGrant>["grant"]
  let effectiveScope: OptionScope | undefined
  if (explicit || runtime.autoGrants === undefined || !runtime.autoGrants.config.enabled) {
    // Refuse a missing, wrong-manifest, disabled or expired grant before touching status or a session.
    precheckOptionReadGrant(grants, { consumer: request.consumer, source: request.source, manifestHash: target.hash }, runtime.clock())
    account = await accountFor(timedHost, target, request.account)
    const resolved = optionReadGrant(
      grants,
      {
        consumer: request.consumer,
        source: request.source,
        account,
        manifestHash: target.hash,
        ...(request.scope === undefined ? {} : { scope: request.scope }),
      },
      runtime.clock(),
      source.scope,
    )
    grant = resolved.grant
    effectiveScope = resolved.effectiveScope
  } else {
    if (!allowedAutoConsumerFor(runtime.autoGrants.config, request.consumer)) {
      throw new RegisterError(
        refusal(
          "PERMISSION_DENIED",
          `no automatic grant for ${request.consumer} on ${request.source}`,
          "Connect the account or add an explicit options.grants entry.",
        ),
      )
    }
    await assertAutoGrantCaller(
      call,
      runtime.sessionGet,
      request.consumer,
      allowedWorkerActionsFor(target.manifest.plugin.name, source.method),
    )
    account = await accountFor(timedHost, target, request.account)
    const liveStatus = await timedHost.status({ package: target.package })
    const parsed = accountStatesFromStatus(liveStatus)
    let readyAccountOwners = parsed.readyAccountOwners
    if (host.connectionId !== undefined && parsed.readyAccounts.has(account)) {
      const connectionIdFn = host.connectionId
      const connectionId = await raceWithReadTimeout(
        () =>
          connectionIdFn({
            pluginName: target.manifest.plugin.name,
            account,
            aliases: [account],
          }),
        budget.timeoutMs,
        `${target.package} (${source.id}) connection`,
        {
          deadlineMs: budget.deadlineMs,
          ...(call.signal === undefined ? {} : { callerSignal: call.signal }),
        },
      ).catch(() => undefined)
      if (connectionId !== undefined) {
        const enriched = new Map(parsed.readyAccountOwners)
        const prev = enriched.get(account)
        enriched.set(account, { ...(prev ?? {}), connectionId })
        readyAccountOwners = enriched
      }
    }
    autoCheckout = await runtime.autoGrants.checkout({
      consumer: request.consumer,
      target,
      source: request.source,
      account,
      readyAccounts: parsed.readyAccounts,
      readyAccountOwners,
      callSignal: call.signal,
    })
    grant = autoCheckout.grant
    effectiveScope = request.scope !== undefined && Object.keys(request.scope).length > 0 ? request.scope : undefined
  }
  try {
    const context = { now: runtime.clock(), timeZone: runtime.timeZone }
    const compiled = effectiveScope === undefined ? undefined : compileReadPolicySource(source)
    if (compiled && !compiled.ok) return { offered: true, ok: false, ...failureAnswer(compiled.failure) }
    if (effectiveScope !== undefined && compiled) {
      const scope = compiled.value.scope
      // A stock caller can select individual optional filters. Validate every selected key and its actual type.
      const filters = effectiveScope
      const selected = scope && { ...scope, keys: scope.keys.filter(({ key }) => Object.hasOwn(filters, key)) }
      const checked = resolveSelection(selected, { kind: "restricted", values: effectiveScope }, undefined)
      if (!checked.ok) return { offered: true, ok: false, ...failureAnswer(checked.failure) }
      if (checked.value.kind === "restricted") effectiveScope = checked.value.values as OptionScope
    }
    let resolvedSince: string | undefined
    let resolvedParams: Record<string, unknown> = {}
    if (source.kind === "events") {
      if (request.params !== undefined || request.pick !== undefined) {
        return refused("SCHEMA_VIOLATION", "params and pick are for a snapshot source", "Pass cursor, since, limit and thumbnails to an events source.")
      }
      if (request.thumbnails === true && source.thumbnails !== true) {
        return refused("SCHEMA_VIOLATION", `${source.id} does not declare thumbnails`, "Ask for thumbnails only from a source that declares them.")
      }
      if (request.since !== undefined) {
        const since = resolveSince(request.since, context)
        if (!since.ok) return refused("SCHEMA_VIOLATION", since.problems.join("; "), "Pass since as a relative time such as -7d, or an ISO date-time.")
        resolvedSince = since.value
      }
    } else {
      if (request.cursor !== undefined || request.since !== undefined || request.limit !== undefined || request.thumbnails !== undefined) {
        return refused("SCHEMA_VIOLATION", "cursor, since, limit and thumbnails are for an events source", "Pass params and pick to a snapshot source.")
      }
      if (request.pick !== undefined && (isOutputName(source.output) || source.outputSchema !== undefined)) {
        const problems = pickProblemsForOutput(source.output, request.pick, source.outputSchema)
        if (problems.length > 0) return refused("SCHEMA_VIOLATION", problems.join("; "), "Pick only paths of the source's output schema.")
      }
      if (source.params !== undefined || request.params !== undefined) {
        const params = resolveParams(source.params, request.params, context)
        if (!params.ok) return refused("SCHEMA_VIOLATION", params.problems.join("; "), "Pass only the params the source declares.")
        resolvedParams = params.value
        const bound = Object.entries(compiled?.value.params ?? {}).filter(([, param]) => param.binding.kind === "scope")
        if (bound.length > 0 && effectiveScope !== undefined && compiled) {
          const values = Object.fromEntries(bound.filter(([key]) => Object.hasOwn(resolvedParams, key)).map(([key]) => [key, resolvedParams[key]]))
          const checked = resolveReadPolicyParams({ ...compiled.value, params: Object.fromEntries(bound) }, { kind: "restricted", values: effectiveScope }, values, context)
          if (!checked.ok) return { offered: true, ok: false, ...failureAnswer(checked.failure) }
        }
      }
    }
    const fixed = structuredClone((source.input ?? {}) as Record<string, unknown>)
    const reserved = new Set([
      ...Object.keys(fixed),
      ...(target.manifest.accounts === undefined ? [] : ["account"]),
      ...(effectiveScope === undefined ? [] : ["scope"]),
    ])
    const methodInput: Record<string, unknown> = {
      ...fixed,
      ...(target.manifest.accounts === undefined ? {} : { account }),
      ...(effectiveScope === undefined ? {} : { scope: structuredClone(effectiveScope) }),
    }
    if (source.kind === "events") {
      for (const [key, value] of [
        ["since", resolvedSince],
        ["cursor", request.cursor],
        ["limit", request.limit],
        ["thumbnails", request.thumbnails],
      ] as const) {
        if (value === undefined) continue
        if (reserved.has(key)) return refused("SCHEMA_VIOLATION", `${key} collides with the source's fixed input`, "Remove the conflicting field from the request.")
        methodInput[key] = value
      }
    } else {
      for (const [key, value] of Object.entries(resolvedParams)) {
        if (reserved.has(key)) return refused("SCHEMA_VIOLATION", `params.${key} collides with the source's fixed input`, "Rename the parameter in the source declaration.")
        methodInput[key] = value
      }
    }
    const callerSignal = getCallerSignal()
    const autoAbortRefusal = () => {
      if (call.signal?.aborted === true || autoCheckout?.signal.aborted !== true) return undefined
      const reasonText =
        autoCheckout.signal.reason instanceof Error
          ? autoCheckout.signal.reason.message
          : typeof autoCheckout.signal.reason === "string"
            ? autoCheckout.signal.reason
            : ""
      const code =
        reasonText === "account status unavailable" || reasonText === "source paused" ? "PERMISSION_DENIED" : "ACCOUNT_MISMATCH"
      const message =
        reasonText === "source paused"
          ? `${target.package} (${source.id}) paused while reading`
          : `${target.package} account ${account} changed while reading`
      const next =
        reasonText === "source paused"
          ? `Reconnect ${target.manifest.plugin.name} (${account}) to resume.`
          : "Re-read the source afresh for the current signed-in owner."
      return refused(code, message, next)
    }
    const aliases = await statusAliases(timedHost, target)
    if (!aliases.ok) {
      const autoRefusal = autoAbortRefusal()
      if (autoRefusal !== undefined) return autoRefusal
      return { offered: true as const, ok: false as const, ...failureAnswer(aliases.failure) }
    }
    const rules = sessionRules(source, grant, aliases.value)
    if (!rules.ok) return refused("PERMISSION_DENIED", rules.problems.join("; "), "Fix the source's declaration or the grant.")
    let callTimedOut = false
    let session: Awaited<ReturnType<typeof host.openSession>>
    try {
      session = await raceWithReadTimeout(
        () => host.openSession({ rules: rules.value, title: `${request.consumer} reads ${source.id}`, metadata: { ephemeral: true } }),
        budget.timeoutMs,
        `${target.package} (${source.id}) session`,
        {
          deadlineMs: budget.deadlineMs,
          ...(callerSignal === undefined ? {} : { callerSignal }),
          onTimeout: () => {
            callTimedOut = true
            abandoned = true
          },
          onAbort: () => {
            abandoned = true
          },
          onLateResolve: (lateSession) => fireAndForgetClose(lateSession),
        },
      )
    } catch (error) {
      if (!callTimedOut) {
        const autoRefusal = autoAbortRefusal()
        if (autoRefusal !== undefined) return autoRefusal
      }
      throw error
    }
    let raw: unknown
    try {
      if (autoCheckout !== undefined) {
        const readListing = host.freshListing ?? host.listing
        const freshListing = await raceWithReadTimeout(
          () => readListing(),
          budget.timeoutMs,
          `${target.package} (${source.id}) listing`,
          {
            deadlineMs: budget.deadlineMs,
            ...(callerSignal === undefined ? {} : { callerSignal }),
            onTimeout: () => {
              callTimedOut = true
              abandoned = true
            },
            onAbort: () => {
              abandoned = true
            },
          },
        )
        const currentInstalled = freshListing.plugins.find((entry) => entry.package === target.package)
        if (currentInstalled === undefined || currentInstalled.hash !== target.hash) {
          return refused(
            "UNAVAILABLE",
            `${target.package} changed before the read started`,
            "Read catalog.list and retry the read with the current manifest.",
          )
        }
      }
      raw = await raceWithReadTimeout(
        (signal) =>
          host.call({
            package: target.package,
            method: source.method,
            sessionID: session.sessionID,
            input: methodInput,
            traceparent: call.traceparent,
            ...(call.tracestate === undefined ? {} : { tracestate: call.tracestate }),
            signal,
          }),
        budget.timeoutMs,
        `${target.package} (${source.id})`,
        {
          deadlineMs: budget.deadlineMs,
          ...(callerSignal === undefined ? {} : { callerSignal }),
          onTimeout: () => {
            callTimedOut = true
            abandoned = true
          },
          onAbort: () => {
            abandoned = true
          },
        },
      )
    } catch (error) {
      if (!callTimedOut) {
        const autoRefusal = autoAbortRefusal()
        if (autoRefusal !== undefined) return autoRefusal
      }
      throw error
    } finally {
      await closeSessionBounded(session, {
        deadlineMs: budget.deadlineMs,
        aborted: abandoned || callerSignal?.aborted === true,
      })
    }
    const autoRefusal = autoAbortRefusal()
    if (autoRefusal !== undefined) return autoRefusal
    if (autoCheckout?.ownerId !== undefined && runtime.autoGrants !== undefined) {
      const rawOwner = returnedOwnerId(raw)
      if (rawOwner.state === "invalid" || (rawOwner.state === "valid" && rawOwner.id !== autoCheckout.ownerId)) {
        await runtime.autoGrants.revokeAccount(target.package, account)
        return refused(
          "ACCOUNT_MISMATCH",
          rawOwner.state === "invalid"
            ? `${target.package} account ${account} answered with an invalid owner`
            : `${target.package} account ${account} answered for a different owner`,
          "Re-read the source afresh for the current signed-in owner.",
        )
      }
    }
    const accepted = acceptAnswer(source, account, raw, {
      ...(request.limit === undefined ? {} : { limit: request.limit }),
      ...(request.pick === undefined ? {} : { pick: request.pick }),
      ...(request.thumbnails === undefined ? {} : { thumbnails: request.thumbnails }),
    })
    if (!accepted.ok) return { offered: true as const, ok: false as const, ...failureAnswer(accepted.failure) }
    if (autoCheckout?.ownerId === undefined && returnedOwnerId(raw).state === "invalid") {
      return refused(
        "SCHEMA_VIOLATION",
        `${source.id}'s answer carries an invalid owner`,
        "Report it to the plugin's maintainers.",
      )
    }
    const value = accepted.kind === "events" ? accepted.page : accepted.snapshot
    return { offered: true as const, ok: true as const, value }
  } finally {
    autoCheckout?.release()
  }
}

/** `broker_read`: the target's page or snapshot, under the trusted host authority or `options.grants`. */
export function brokerReadHandler(runtime: HandlerRuntime): MethodHandler {
  return {
    description: "Read one plugin's source for a consumer under its grant. Input: { request } with consumer, package, version, manifestHash, source and optional account, scope, params, pick, since, cursor, limit, thumbnails; v2 adds grantId, selection, cacheKey. Returns offered BrokerAnswer.",
    input: REQUEST,
    output: OBJECT,
    async run(input, call) {
      let paidDispatch = false
      function failed(answer: ReturnType<typeof errorAnswer>) {
        if (!paidDispatch) return { offered: true as const, ok: false as const, ...answer }
        const next = "Reconcile the paid read, provider usage and cursor before another dispatch."
        return { offered: true as const, ok: false as const, code: answer.code, message: `${answer.code}: the paid read failed after dispatch. Next step: ${next}`, next }
      }
      try {
        const request = input.request
        const useAuthority = runtime.hasAuthority === undefined ? true : runtime.hasAuthority()
        if (!useAuthority && !isBrokerRequest(request)) {
          if (!isLegacyBrokerRequest(request)) {
            throw new RegisterError(
              refusal(
                "INPUT_INVALID",
                "request is not the broker request shape: consumer, package, version, manifestHash and source are required, and no key outside the request is allowed",
                "Pass only the request the method's schema describes.",
              ),
            )
          }
          return await readWithOptionGrants(runtime, request, call)
        }
        if (!isBrokerRequest(request)) {
          const problems = ["request is not the v2 broker request shape: consumer, package, version, manifestHash, source, account, grantId, selection and cacheKey are required, and no key outside the request is allowed"]
          throw new RegisterError(refusal("INPUT_INVALID", problems.join("; "), "Pass only the request the method's schema describes."))
        }
        const invocation = invocationFrom(call, {
          consumer: request.consumer,
          package: request.package,
          source: request.source,
          account: request.account,
        })
        const initial = await resolveAuthority(runtime.authority, invocation)
        if (!initial.ok) return refused(initial.code as Parameters<typeof refusal>[0], initial.what, initial.next)
        const authority = initial.value
        const caller = authority.caller
        const host = runtime.host(call)
        const target = await resolveTarget(host, request)
        const source = declaredSource(target, request.source)
        const budget = createReadBudget(runtime.brokerReadTimeoutMs ?? DEFAULT_BROKER_READ_TIMEOUT_MS)
        let abandoned = false
        const timedHost = withTimedStatus(host, target, source.id, request.account, budget, () => call.signal, () => {
          abandoned = true
        })
        const paid = source.cost.class !== "free"
        if (paid !== (request.invocationId !== undefined)) {
          return refused("SCHEMA_VIOLATION", "only a paid read needs an invocation id", "Use the request from the source reader.")
        }
        let targetSessionID: string | undefined
        let dispatchId: string | undefined
        const hostPolicy = catalogReadPolicy({
          target, authority: runtime.authority, clock: runtime.clock,
          invocation: request.invocationId === undefined ? invocation : { ...invocation, brokerInvocationId: request.invocationId },
          targetSession: () => targetSessionID,
        })
        const compiled = compileReadPolicySource(source)
        if (!compiled.ok) return { offered: true, ok: false, ...failureAnswer(compiled.failure) }

        // Refuse a stale/disabled/expired grant or foreign caller binding before any status or session.
        let grant: GrantSpec
        try {
          grant = checkReadGrant(
            authority.grants,
            {
              consumer: request.consumer,
              principal: caller.principal,
              tenant: caller.tenant,
              source: request.source,
              account: request.account,
              manifestHash: target.hash,
              grantId: request.grantId,
            },
            runtime.clock(),
          )
        } catch (error) {
          return { offered: true, ok: false, ...errorAnswer(error, "Ask the person to grant the installed manifest for this consumer.") }
        }
        const resolvedSelection = resolveSelection(compiled.value.scope, selectionFor(grant), request.selection)
        if (!resolvedSelection.ok) return { offered: true, ok: false, ...failureAnswer(resolvedSelection.failure) }

        const eventsSource = compiled.value.kind === "events"
        const cursorStore = authority.cursors
        if (eventsSource && cursorStore === undefined) {
          return refused(
            "UNAVAILABLE",
            "the trusted host cursor store is unavailable for this events read",
            "Install a durable host cursor store in the trusted host authority provider; restart from the beginning.",
          )
        }

        const contextNow = runtime.clock()
        const feed: Record<string, unknown> = {
          ...(request.since === undefined ? {} : { since: request.since }),
          ...(request.limit === undefined ? {} : { limit: request.limit }),
          ...(request.thumbnails === undefined ? {} : { thumbnails: request.thumbnails }),
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
          ...(request.pick === undefined ? {} : { pick: [...request.pick] }),
        }
        const preflight = (me: string | undefined) =>
          beginReadPolicy({
            source: compiled.value,
            authority: hostPolicy.authority,
            plugin: target.manifest.plugin.name,
            package: target.package,
            version: target.version,
            manifestHash: target.hash,
            consentHash: consentHash(target.manifest),
            consumer: request.consumer,
            account: request.account,
            grantId: request.grantId,
            selection: resolvedSelection.value,
            ...(request.params === undefined ? {} : { params: request.params }),
            context: { now: contextNow, timeZone: runtime.timeZone, ...(me === undefined ? {} : { me }) },
            feed,
          })

        let begun: Awaited<ReturnType<typeof beginReadPolicy>>
        let me = caller.me
        let pinnedOwnerId: string | undefined
        const meInfo = topLevelMeParams(request.params)
        const meNames = meInfo.ok ? meInfo.names : []
        const validMeRequest =
          meInfo.ok &&
          meNames.length > 0 &&
          meNames.every((name) => compiled.value.params !== undefined && compiled.value.params[name]?.me === true)
        if (me !== undefined || !validMeRequest) {
          begun = await preflight(me)
        } else {
          // Typed `$me` condition: validate every non-`$me` param against the declared source before any status lookup.
          const filteredValues = Object.fromEntries(Object.entries(meInfo.values).filter(([name]) => !meNames.includes(name)))
          const parameterGrant = await resolveAuthority(runtime.authority, { ...invocation, requestedParams: structuredClone(filteredValues) })
          if (!parameterGrant.ok) return refused(parameterGrant.code as Parameters<typeof refusal>[0], parameterGrant.what, parameterGrant.next)
          const nonMe = resolveReadPolicyParams(
            withoutMeParams(compiled.value, meNames),
            resolvedSelection.value,
            filteredValues,
            { now: contextNow, timeZone: runtime.timeZone },
            parameterGrant.value.authorities,
            parameterGrant.value.authorisedParams,
          )
          if (!nonMe.ok) return { offered: true, ok: false, ...failureAnswer(nonMe.failure) }
          const owner = await verifiedOwner(timedHost, target, request.account)
          if (owner === undefined) {
            return refused(
              "SCHEMA_VIOLATION",
              `${meNames.map((name) => `params.${name}`).join(", ")} ${meNames.length === 1 ? "is" : "are"} $me, and no affirmatively verified owner is available`,
              "Sign the target plugin in so status reports a verified owner, or pass a concrete value instead of $me.",
            )
          }
          me = owner
          pinnedOwnerId = owner
          begun = await preflight(owner)
        }
        if (!begun.ok) return { offered: true, ok: false, ...failureAnswer(begun.failure) }
        const plan: ReadPolicyPlan = begun.value
        if (request.sourceInput !== undefined && canonicalJson(request.sourceInput) !== canonicalJson(plan.sourceInput)) {
          return refused("PERMISSION_DENIED", "the request does not match the fixed source input", "Read the current installed manifest.")
        }
        if (plan.ownerId !== undefined) {
          if (pinnedOwnerId !== undefined && pinnedOwnerId !== plan.ownerId) {
            return refused("ACCOUNT_MISMATCH", "the verified owner differs from the read authority", "Check the account and its current owner.")
          }
          pinnedOwnerId = plan.ownerId
        }
        const cursorScope = pinnedOwnerId === undefined ? request : { ...request, ownerId: pinnedOwnerId }

        // The caller's supplied cache partition key must be the plan's key, never another binding or request.
        if (request.cacheKey !== plan.cacheKey) {
          return refused("PERMISSION_DENIED", "the supplied cache key belongs to another binding, request or viewer", "Read again within the current binding and request.")
        }

        // A cursor uses the trusted host's stored record; missing state refuses with an explicit restart.
        let priorRecord: ReadCursorRecord | undefined
        if (request.cursor !== undefined) {
          const store = cursorStore
          if (store === undefined) {
            return refused("UNAVAILABLE", "the trusted host cursor store is unavailable for this cursor", "Restart the source from the beginning; install a durable host cursor store.")
          }
          const key = cursorKey(caller, cursorScope, request.cursor)
          let stored: ReadCursorRecord | undefined
          try {
            stored = await store.get(key)
          } catch {
            return refused("UNAVAILABLE", "the trusted host cursor store could not be read", "Try again later, or restart the source from the beginning.")
          }
          if (stored === undefined) {
            return refused("CURSOR_INVALID", "the cursor has no stored binding state on this trusted host", "Restart the source from the beginning; never reuse an unbound or missing cursor.")
          }
          if (stored.cursor !== request.cursor) {
            return refused("CURSOR_INVALID", "the stored cursor record does not match the supplied cursor", "Restart the source from the beginning; reload the stored cursor record.")
          }
          const checked = checkCursorRecord(plan.cursorBinding, stored, runtime.clock())
          if (!checked.ok) return { offered: true, ok: false, ...failureAnswer(checked.failure) }
          priorRecord = checked.value
        }

        // Re-resolve current trusted authority before any status or session; a changed caller fails closed.
        const current = await resolveAuthority(runtime.authority, invocation)
        if (!current.ok) return refused(current.code as Parameters<typeof refusal>[0], current.what, current.next)
        if (
          current.value.caller.principal !== caller.principal ||
          current.value.caller.tenant !== caller.tenant ||
          current.value.caller.me !== caller.me
        ) {
          return refused("PERMISSION_DENIED", "the verified caller changed during the read", "Re-read under the current verified caller identity.")
        }
        let currentGrant: GrantSpec
        try {
          currentGrant = checkReadGrant(
            current.value.grants,
            {
              consumer: request.consumer,
              principal: caller.principal,
              tenant: caller.tenant,
              source: request.source,
              account: request.account,
              manifestHash: target.hash,
              grantId: request.grantId,
            },
            runtime.clock(),
          )
        } catch (error) {
          return { offered: true, ok: false, ...errorAnswer(error, "Read the current grant again; do not reuse a revoked or stale grant.") }
        }
        if (
          grantIdFor(currentGrant) !== grantIdFor(grant) ||
          revisionFor(currentGrant) !== revisionFor(grant) ||
          canonicalJson(selectionFor(currentGrant)) !== canonicalJson(selectionFor(grant)) ||
          (currentGrant.expiresAt ?? "") !== (grant.expiresAt ?? "")
        ) {
          return refused("PERMISSION_DENIED", "the active grant authority changed during the read", "Re-read under the current grant; a changed revision, selection or expiry requires fresh authority.")
        }

        const readPolicy: ReadPolicyAttachment = {
          grantId: grantIdFor(currentGrant),
          selection: plan.selection,
          ...(priorRecord === undefined ? {} : { cursor: priorRecord }),
        }

        // Validate the target account alias after the policy preflight; the target status is cached for the read.
        await accountFor(timedHost, target, request.account)
        let rawAnswer: unknown
        let hasRawAnswer = false
        const readHost: ReadHost = {
          // read() preflights again. Compare the whole partition before dispatch, including any change in
          // bounds, destination or owner. The host sees the target session on the final dispatch check.
          policy: {
            authority: {
              ...hostPolicy.authority,
              async resolve(query) {
                if (query.check === "dispatch" && query.cacheKey !== plan.cacheKey) {
                  return { ok: false, code: "PERMISSION_DENIED", what: "the target read no longer matches the original authority", next: "Obtain a fresh read plan." }
                }
                return hostPolicy.authority.resolve(query)
              },
            },
          },
          async openSession(sessionRequest) {
            const session = await raceWithReadTimeout(
              () => host.openSession({ ...sessionRequest, metadata: { ephemeral: true } }),
              budget.timeoutMs,
              `${target.package} (${source.id}) session`,
              {
                deadlineMs: budget.deadlineMs,
                callerSignal: call.signal,
                onTimeout: () => {
                  abandoned = true
                },
                onAbort: () => {
                  abandoned = true
                },
                onLateResolve: (lateSession) => fireAndForgetClose(lateSession),
              },
            )
            targetSessionID = session.sessionID
            return {
              sessionID: session.sessionID,
              async close() {
                await closeSessionBounded(session, {
                  deadlineMs: budget.deadlineMs,
                  aborted: abandoned || call.signal?.aborted === true,
                })
              },
            }
          },
          status: timedHost.status,
          async call(callRequest) {
            dispatchId = callRequest.invocationId
            if (paid && !dispatchId) throw new RegisterError(refusal("PERMISSION_DENIED", "missing paid read invocation", "Check the read policy."))
            paidDispatch = paid
            const callerSignal = callRequest.signal ?? call.signal
            const answer = await raceWithReadTimeout(
              (signal) => host.call({ ...callRequest, signal }),
              budget.timeoutMs,
              `${target.package} (${source.id})`,
              {
                deadlineMs: budget.deadlineMs,
                ...(callerSignal === undefined ? {} : { callerSignal }),
                onTimeout: () => {
                  abandoned = true
                },
                onAbort: () => {
                  abandoned = true
                },
              },
            )
            rawAnswer = answer
            hasRawAnswer = true
            return answer
          },
        }
        const context: { readonly now: number; readonly timeZone: string; readonly me?: string } = {
          now: contextNow,
          timeZone: runtime.timeZone,
          ...(me === undefined ? {} : { me }),
        }
        const readRequest: ReadRequest = {
          installed: target,
          source: request.source,
          grant: {
            consumer: currentGrant.consumer,
            source: request.source,
            account: currentGrant.account,
            manifestHash: target.hash,
            ...(currentGrant.disabled === true ? { disabled: true as const } : {}),
          },
          consumer: request.consumer,
          policy: readPolicy,
          ...(request.params === undefined ? {} : { params: request.params }),
          ...(request.pick === undefined ? {} : { pick: request.pick }),
          ...(request.since === undefined ? {} : { since: request.since }),
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
          ...(request.limit === undefined ? {} : { limit: request.limit }),
          ...(request.thumbnails === undefined ? {} : { thumbnails: request.thumbnails }),
          context,
          signal: call.signal,
        }
        const outcome = await read(readHost, readRequest)
        if (!outcome.ok) return failed(failureAnswer(outcome.failure))
        const rawOwner = returnedOwnerId(hasRawAnswer ? rawAnswer : undefined)
        if (pinnedOwnerId !== undefined) {
          if (rawOwner.state === "invalid" || (rawOwner.state === "valid" && rawOwner.id !== pinnedOwnerId)) {
            return failed(refused(
              "ACCOUNT_MISMATCH",
              rawOwner.state === "invalid"
                ? `${target.package} account ${request.account} answered with an invalid owner`
                : `${target.package} account ${request.account} answered for a different owner`,
              "Re-read the source afresh for the current signed-in owner.",
            ))
          }
        } else if (rawOwner.state === "invalid") {
          return failed(refused(
            "SCHEMA_VIOLATION",
            `${source.id}'s answer carries an invalid owner`,
            "Report it to the plugin's maintainers.",
          ))
        }
        if (outcome.kind === "events") {
          const nextCursor = outcome.page.cursor
          // Return the partial page, but issue no continuation past an item the source cannot retry on its own.
          const held = outcome.page.failed?.some((entry) => !plain(entry) || entry.kept !== true)
          if (!held && typeof nextCursor === "string" && nextCursor.length > 0) {
            // The outer preflight never dispatched. Only the id minted for the matching target read can
            // have authenticated usage. A caller-supplied correlation id is never a measurement key.
            const dispatched = dispatchId === undefined ? plan : { ...plan, invocationId: dispatchId }
            const next = createCursorRecord(dispatched, nextCursor, dispatched.expiresAt)
            if (!next.ok) return failed(failureAnswer(next.failure))
            const committed = await verifyCursorCommit({
              authority: hostPolicy.authority,
              plan: dispatched,
              prior: priorRecord ?? null,
              expectedPriorCursor: request.cursor ?? null,
              next: next.value,
            })
            if (!committed.ok) return failed(failureAnswer(committed.failure))
            const store = cursorStore
            if (store === undefined) {
              return failed(refused("UNAVAILABLE", "the trusted host cursor store is unavailable for the next cursor", "Restart the source from the beginning; install a durable host cursor store."))
            }
            try {
              await store.set(cursorKey(caller, cursorScope, nextCursor), committed.value)
            } catch {
              return failed(refused("UNAVAILABLE", "the trusted host cursor store could not save the next cursor", "Try again later, or restart the source from the beginning."))
            }
          }
          return { offered: true, ok: true, value: outcome.page }
        }
        return { offered: true, ok: true, value: outcome.snapshot }
      } catch (error) {
        return failed(errorAnswer(error))
      }
    },
  }
}
