/**
 * `broker_act`: the preview of a named plugin's action, for a consumer.
 *
 * The preview runs through the contract's `act` module: the action is declared by the target, the private trusted host
 * authority provider supplies the verified caller and current grants for the actual invocation, and the grant names
 * the target action, account and installed manifest hash; the call runs in a session fenced to the preview method and
 * its operations. The request can never supply or widen the grant. The target's preview writes nothing. Its answer
 * carries the plan id the person's confirmation will bind: the catalog returns it untouched, because the target's
 * `register` minted it and holds the plan.
 *
 * A target action whose installed manifest `effects` include `spend` needs the trusted host spending ceiling before any
 * target status, session or plan, and a positive structured USD preview bound within that ceiling; missing, malformed,
 * zero or over-limit evidence refuses. Free actions keep their ordinary path.
 */
import { act } from "@we-the-rebel-alliance/plugin-contract/act"
import { SourceError } from "@we-the-rebel-alliance/plugin-contract/events"
import { refusal, RegisterError, type MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { refuseFailure } from "../failure.ts"
import { actGrant, optionActGrant, precheckActGrant, precheckOptionActGrant } from "../grants.ts"
import { invocationFrom } from "../host/authority.ts"
import { resolveAuthority } from "../host/policy.ts"
import { accountFor, declaredAction, resolveTarget } from "../host/target.ts"
import { parseActPreview } from "../requests.ts"
import { actionSpending, checkPreviewBound, refuseSpend, requireSpendAuthority, sameSpendAuthority } from "../spend.ts"
import { OBJECT, REQUEST, refuseInput } from "./shared.ts"
import type { HandlerRuntime } from "./index.ts"

/** `broker_act`: the target's preview, with the plan id its commit will spend. */
export function brokerActHandler(runtime: HandlerRuntime): MethodHandler {
  return {
    description: "Use to preview one installed plugin's action for a consumer without writing. Input: { request } with consumer, package, version, manifestHash, action and optional account or input. Returns preview with planId and method; not for commit or Decisions.",
    input: REQUEST,
    output: OBJECT,
    async run(input, call) {
      const parsed = parseActPreview(input.request)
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
          phase: "preview",
          ...(request.input === undefined ? {} : { input: request.input }),
          signal: call.signal,
        })
        if (!outcome.ok) refuseFailure(outcome.failure)
        if (outcome.phase !== "preview") {
          throw new SourceError({ code: "UNAVAILABLE", what: "the preview answered a commit", next: "Try again; if it keeps failing, report it to the plugin's maintainers." })
        }
        const preview = outcome.preview
        return {
          phase: "preview",
          preview: {
            planId: preview.planId,
            method: preview.method,
            output: preview.output,
            ...(preview.reaches === undefined ? {} : { reaches: preview.reaches }),
            ...(preview.changes === undefined ? {} : { changes: preview.changes }),
            ...(preview.cost === undefined ? {} : { cost: preview.cost }),
            ...(preview.account === undefined ? {} : { account: preview.account }),
            trust: preview.trust,
          },
        }
      }
      const invocation = invocationFrom(call, {
        consumer: request.consumer,
        package: request.package,
        action: request.action,
        phase: "preview",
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
      // Refuse a missing, stale, expired, disabled or foreign-caller grant before touching status or a session.
      precheckActGrant(
        authority.grants,
        { consumer: request.consumer, principal: caller.principal, tenant: caller.tenant, action: request.action, manifestHash: target.hash },
        runtime.clock(),
      )
      // A paid target action needs the host ceiling before status, session, plan or preview; absent refuses closed.
      const initialSpend = spending ? requireSpendAuthority(authority.spend, "preview", request.action) : undefined
      const account = await accountFor(host, target, request.account)
      const current = await resolveAuthority(runtime.authority, invocation)
      if (!current.ok) throw new RegisterError(refusal(current.code as Parameters<typeof refusal>[0], current.what, current.next))
      if (
        current.value.caller.principal !== caller.principal ||
        current.value.caller.tenant !== caller.tenant ||
        current.value.caller.me !== caller.me
      ) {
        throw new RegisterError(
          refusal("PERMISSION_DENIED", "the verified caller changed during the action preview", "Preview the action again under the current verified caller identity."),
        )
      }
      let currentSpend: ReturnType<typeof requireSpendAuthority> | undefined
      if (spending) {
        currentSpend = requireSpendAuthority(current.value.spend, "preview", request.action)
        if (!sameSpendAuthority(initialSpend, currentSpend)) {
          throw new RegisterError(
            refusal("PERMISSION_DENIED", "the host spending authority changed during the action preview", "Preview the action again under the current host spending ceiling."),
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
      // The catalogue owns the stricter spending bound and its refusal codes; keep the contract's preview from
      // shadowing that approved metering with its own cost shape before this handler checks the bound.
      const actTarget = spending
        ? {
            ...target,
            manifest: {
              ...target.manifest,
              actions: target.manifest.actions.map((entry) => {
                if (entry.id !== action.id) return entry
                const effects = entry.effects.filter((effect) => effect !== "spend")
                return { ...entry, effects: (effects.length > 0 ? effects : ["notify"]) as typeof entry.effects }
              }),
            },
          }
        : target
      const outcome = await act(host, {
        installed: actTarget,
        action: request.action,
        grant,
        consumer: request.consumer,
        phase: "preview",
        ...(request.input === undefined ? {} : { input: request.input }),
        signal: call.signal,
      })
      if (!outcome.ok) refuseFailure(outcome.failure)
      if (outcome.phase !== "preview") {
        throw new SourceError({ code: "UNAVAILABLE", what: "the preview answered a commit", next: "Try again; if it keeps failing, report it to the plugin's maintainers." })
      }
      const preview = outcome.preview
      if (spending) {
        const bound = checkPreviewBound(preview.cost, currentSpend?.ceilingUsdMicros ?? 0, request.action)
        if (!bound.ok) refuseSpend(bound.problem)
      }
      return {
        phase: "preview",
        preview: {
          planId: preview.planId,
          method: preview.method,
          output: preview.output,
          ...(preview.reaches === undefined ? {} : { reaches: preview.reaches }),
          ...(preview.changes === undefined ? {} : { changes: preview.changes }),
          ...(preview.cost === undefined ? {} : { cost: preview.cost }),
          ...(preview.account === undefined ? {} : { account: preview.account }),
          trust: preview.trust,
        },
      }
    },
  }
}
