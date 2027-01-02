/**
 * `broker_act_commit`: the commit of a named plugin's action, for a consumer.
 *
 * The commit runs through the contract's `act` module. It takes the plan id the target's preview answered and the
 * host-signed grant for that plan; the target's `register` verifies the grant and spends the plan, and the catalog never
 * verifies a grant, never widens the grant's account or scope, and never holds either beyond this call. The grant travels
 * in the target's RPC envelope as `{ sessionID, input: { planId }, grant, consumer }`.
 *
 * The method itself is class `write`: under allow-by-default permissions it runs at `access: all`, asks first at
 * `ask-changes`, and is off at `access: read-only` whatever grant it carries. User OpenCode rules and `effect: deny`
 * always apply. A host with its own authority signs the target grant for the person's confirmation.
 *
 * No catalog `changed` follows the write. The bus names a capability as `<name>.<segment>` with lowercase letters,
 * digits and hyphens, while this method's id is `broker_act_commit`; `catalog.list` is the only declared, bus-legal
 * capability, and the installed set it lists did not change. The target's own `register` emits the `changed` for the
 * source the commit changed, and that is the nudge an app follows.
 *
 * A target action whose installed manifest `effects` include `spend` needs the trusted host's approved bound for this
 * plan and current ceiling before any target status, session or dispatch, and independent host measurement of that
 * call within both. Missing, malformed or over-limit accounting after dispatch refuses as uncertain without
 * inviting a retry. Free actions keep their ordinary path.
 */
import { act } from "@we-the-rebel-alliance/plugin-contract/act"
import { SourceError } from "@we-the-rebel-alliance/plugin-contract/events"
import { refusal, RegisterError, type MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { refuseFailure } from "../failure.ts"
import { actGrant, optionActGrant, precheckActGrant, precheckOptionActGrant } from "../grants.ts"
import { invocationFrom } from "../host/authority.ts"
import { resolveAuthority } from "../host/policy.ts"
import { accountFor, declaredAction, resolveTarget } from "../host/target.ts"
import { parseActCommit } from "../requests.ts"
import { actionSpending, checkCommitBound, refuseSpend, requireSpendAuthority, sameSpendAuthority, settleAction } from "../spend.ts"
import { OBJECT, REQUEST, refuseInput } from "./shared.ts"
import type { HandlerRuntime } from "./index.ts"

/** `broker_act_commit`: the target's commit, under the person's consumer grant and the target's plan grant. */
export function brokerActCommitHandler(runtime: HandlerRuntime): MethodHandler {
  return {
    description: "Use to commit one previewed action of an installed plugin for a consumer under its grant. Input: { request } with consumer, package, version, manifestHash, action, planId, and optional account and host-signed grant; never input. Writes through the target; not for preview or Decisions.",
    input: REQUEST,
    output: OBJECT,
    async run(input, call) {
      const parsed = parseActCommit(input.request)
      if (!parsed.ok) refuseInput(parsed.problems)
      const request = parsed.value
      const useAuthority = runtime.hasAuthority === undefined ? true : runtime.hasAuthority()
      if (!useAuthority) {
        const host = runtime.host(call)
        const target = await resolveTarget(host, request)
        declaredAction(target, request.action)
        precheckOptionActGrant(runtime.grants ?? [], { consumer: request.consumer, action: request.action, manifestHash: target.hash }, runtime.clock())
        const account = await accountFor(host, target, request.account)
        const grant = optionActGrant(
          runtime.grants ?? [],
          { consumer: request.consumer, action: request.action, account, manifestHash: target.hash },
          runtime.clock(),
        )
        const outcome = await act(host, {
          installed: target,
          action: request.action,
          grant,
          consumer: request.consumer,
          phase: "commit",
          planId: request.planId,
          ...(request.grant === undefined ? {} : { grantToken: request.grant }),
          signal: call.signal,
        })
        if (!outcome.ok) refuseFailure(outcome.failure)
        if (outcome.phase !== "commit") {
          throw new SourceError({ code: "UNAVAILABLE", what: "the commit answered a preview", next: "Try again; if it keeps failing, report it to the plugin's maintainers." })
        }
        return { phase: "commit", result: outcome.result }
      }
      const invocation = invocationFrom(call, {
        consumer: request.consumer,
        package: request.package,
        action: request.action,
        phase: "commit",
        planId: request.planId,
        ...(request.account === undefined ? {} : { account: request.account }),
      })
      const initial = await resolveAuthority(runtime.authority, invocation)
      if (!initial.ok) throw new RegisterError(refusal(initial.code as Parameters<typeof refusal>[0], initial.what, initial.next))
      const authority = initial.value
      const caller = authority.caller
      const host = runtime.host(call)
      const target = await resolveTarget(host, request)
      const action = declaredAction(target, request.action)
      const spending = actionSpending(action)
      precheckActGrant(
        authority.grants,
        { consumer: request.consumer, principal: caller.principal, tenant: caller.tenant, action: request.action, manifestHash: target.hash },
        runtime.clock(),
      )
      const grantToken = request.grant
      if (grantToken === undefined) {
        // The managed broker requires a signed grant even when the target also supports local session permissions.
        throw new RegisterError(
          refusal(
            "PERMISSION_DENIED",
            `committing ${request.action} needs the planId its preview answered and a host-signed action grant`,
            "Preview the act, ask the person, then commit with the planId the preview answered and the host-signed action grant for this act.",
          ),
        )
      }
      // A paid commit needs the host-approved bound and current ceiling before status, session or dispatch.
      const initialSpend = spending ? requireSpendAuthority(authority.spend, "commit", request.action) : undefined
      if (spending && !authority.measureAction) {
        throw new RegisterError(refusal("BUDGET_EXCEEDED", "the host has no measurement for paid commits", "Connect the trusted host ledger before committing."))
      }
      const account = await accountFor(host, target, request.account)
      const current = await resolveAuthority(runtime.authority, { ...invocation, account })
      if (!current.ok) throw new RegisterError(refusal(current.code as Parameters<typeof refusal>[0], current.what, current.next))
      if (
        current.value.caller.principal !== caller.principal ||
        current.value.caller.tenant !== caller.tenant ||
        current.value.caller.me !== caller.me
      ) {
        throw new RegisterError(
          refusal("PERMISSION_DENIED", "the verified caller changed during the action commit", "Preview the action again under the current verified caller identity."),
        )
      }
      let currentSpend: ReturnType<typeof requireSpendAuthority> | undefined
      if (spending) {
        currentSpend = requireSpendAuthority(current.value.spend, "commit", request.action)
        if (!current.value.measureAction || !sameSpendAuthority(initialSpend, currentSpend)) {
          throw new RegisterError(
            refusal("PERMISSION_DENIED", "the host spending authority changed during the action commit", "Preview and confirm the action again under the current host spending bound and ceiling."),
          )
        }
      }
      // The person's grant is looked up by verified caller, consumer and account; the request can never supply one.
      const grant = actGrant(
        current.value.grants,
        {
          consumer: request.consumer,
          principal: caller.principal,
          tenant: caller.tenant,
          action: request.action,
          account,
          manifestHash: target.hash,
        },
        runtime.clock(),
      )
      const bound = currentSpend?.boundUsdMicros ?? 0
      const ceiling = currentSpend?.ceilingUsdMicros ?? 0
      const measure = current.value.measureAction
      let dispatched = false
      const targetHost: Parameters<typeof act>[0] = spending ? {
        ...host,
        call: (request) => {
          dispatched = true
          return host.call(request)
        },
      } : host
      let outcome: Awaited<ReturnType<typeof act>>
      try {
        outcome = await act(targetHost, {
          installed: target,
          action: request.action,
          grant,
          consumer: request.consumer,
          phase: "commit",
          planId: request.planId,
          // The target's own register verifies this token; the catalogue passes it through and keeps no copy.
          grantToken,
          signal: call.signal,
        })
      } finally {
        if (dispatched && measure) await settleAction(measure, call.id, request.planId, request.action, bound, ceiling)
      }
      if (dispatched && (!outcome.ok || outcome.phase !== "commit")) {
        throw new SourceError({
          code: outcome.ok ? "UNAVAILABLE" : outcome.failure.code,
          what: `the result of the paid commit for ${request.action} could not be verified`,
          next: "Do not retry automatically; reconcile the outcome and measured usage with the provider.",
        })
      }
      if (!outcome.ok) refuseFailure(outcome.failure)
      if (outcome.phase !== "commit") {
        throw new SourceError({ code: "UNAVAILABLE", what: "the commit answered a preview", next: "Try again; if it keeps failing, report it to the plugin's maintainers." })
      }
      // A reported cost is a bound. It can never stand in for a measurement from the host ledger.
      if (spending && outcome.result.cost !== undefined) {
        const checked = checkCommitBound(outcome.result.cost, bound, ceiling, request.action)
        if (!checked.ok) refuseSpend(checked.problem)
      }
      return { phase: "commit", result: outcome.result }
    },
  }
}
