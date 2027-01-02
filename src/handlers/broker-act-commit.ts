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
import { act, type ActHost, type ActRequest } from "@we-the-rebel-alliance/plugin-contract/act"
import { parseMeasuredAmountMicros } from "@we-the-rebel-alliance/plugin-contract/execution"
import { SourceError } from "@we-the-rebel-alliance/plugin-contract/events"
import { refusal, RegisterError, type MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { refuseFailure } from "../failure.ts"
import { optionActGrant, precheckActGrant, precheckOptionActGrant } from "../grants.ts"
import { invocationFrom } from "../host/authority.ts"
import { resolveAuthority } from "../host/policy.ts"
import { accountFor, declaredAction, resolveTarget } from "../host/target.ts"
import { parseActCommit } from "../requests.ts"
import { actionSpending, checkCommitBound, refuseSpend, requireSpendAuthority, settleAction } from "../spend.ts"
import { OBJECT, REQUEST, refuseInput } from "./shared.ts"
import { managedAction } from "./broker-act-authority.ts"
import type { HandlerRuntime } from "./index.ts"

/** The pinned act reader accepts unlabelled USD but rejects measured labels on commit.
 * Validate the report before passing the same amount through that reader and restore its
 * label on success. Never retry a dispatch or use a target amount as the ledger proof. */
async function commit(host: ActHost, request: ActRequest, spending: boolean) {
  if (!spending) return act(host, request)
  let report: unknown
  const outcome = await act({
    ...(host.status ? { status: host.status.bind(host) } : {}),
    openSession: (query) => host.openSession(query),
    async call(query) {
      const answer = await host.call(query)
      if (!answer || typeof answer !== "object" || Array.isArray(answer)) return answer
      const cost = Object.getOwnPropertyDescriptor(answer, "cost")?.value
      if (!cost || typeof cost !== "object" || !Object.hasOwn(cost, "kind")) return answer
      const parsed = parseMeasuredAmountMicros(cost)
      if (!parsed.ok) return answer
      report = structuredClone(cost)
      return { ...answer, cost: { usd_micros: parsed.micros } }
    },
  }, request)
  if (!outcome.ok || outcome.phase !== "commit" || report === undefined) return outcome
  return { ...outcome, result: { ...outcome.result, cost: report } }
}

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
        const action = declaredAction(target, request.action)
        precheckOptionActGrant(runtime.grants ?? [], { consumer: request.consumer, action: request.action, manifestHash: target.hash }, runtime.clock())
        const account = await accountFor(host, target, request.account)
        const grant = optionActGrant(
          runtime.grants ?? [],
          { consumer: request.consumer, action: request.action, account, manifestHash: target.hash },
          runtime.clock(),
        )
        const outcome = await commit(host, {
          installed: target,
          action: request.action,
          grant,
          consumer: request.consumer,
          phase: "commit",
          planId: request.planId,
          ...(request.grant === undefined ? {} : { grantToken: request.grant }),
          signal: call.signal,
        }, actionSpending(action))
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
      const guard = await managedAction(runtime, host, target, invocation, caller, request.action, "commit", initialSpend, call.signal)
      const bound = initialSpend?.boundUsdMicros ?? 0
      const ceiling = initialSpend?.ceilingUsdMicros ?? 0
      const uncertain = (code: string) => new SourceError({
        code,
        what: `the result of the commit for ${request.action} could not be verified`,
        next: "Do not retry automatically; reconcile the outcome and measured usage with the provider.",
      })
      let outcome: Awaited<ReturnType<typeof act>>
      try {
        outcome = await commit(guard.host, {
          installed: target,
          action: request.action,
          grant: guard.grant,
          consumer: request.consumer,
          phase: "commit",
          planId: request.planId,
          // The target's own register verifies this token; the catalogue passes it through and keeps no copy.
          grantToken,
          signal: call.signal,
        }, spending)
      } catch (error) {
        if (guard.dispatched) throw uncertain("UNAVAILABLE")
        throw error
      } finally {
        if (guard.measure) await settleAction(guard.measure, call.id, request.planId, request.action, bound, ceiling)
      }
      try {
        await guard.deliver()
      } catch (error) {
        if (guard.dispatched) throw uncertain(error instanceof RegisterError ? error.refusal.code : "PERMISSION_DENIED")
        throw error
      }
      if (!spending && !outcome.ok && outcome.failure.code === "GRANT_INVALID") refuseFailure(outcome.failure)
      if (guard.dispatched && (!outcome.ok || outcome.phase !== "commit")) {
        throw uncertain(outcome.ok ? "UNAVAILABLE" : outcome.failure.code)
      }
      if (!outcome.ok) refuseFailure(outcome.failure)
      if (outcome.phase !== "commit") {
        throw new SourceError({ code: "UNAVAILABLE", what: "the commit answered a preview", next: "Try again; if it keeps failing, report it to the plugin's maintainers." })
      }
      // A reported bound or usage can never stand in for a measurement from the host ledger.
      if (spending && outcome.result.cost !== undefined) {
        const checked = checkCommitBound(outcome.result.cost, bound, ceiling, request.action)
        if (!checked.ok) refuseSpend(checked.problem)
      }
      return { phase: "commit", result: outcome.result }
    },
  }
}
