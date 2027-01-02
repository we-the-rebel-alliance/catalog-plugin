import type { ActHost } from "@we-the-rebel-alliance/plugin-contract/act"
import { refusal, RegisterError } from "@we-the-rebel-alliance/plugin-contract/register"
import { actGrant } from "../grants.ts"
import type { HostInvocation } from "../host/authority.ts"
import { resolveAuthority, type CallerIdentity } from "../host/policy.ts"
import { accountFor, type resolveTarget } from "../host/target.ts"
import { requireSpendAuthority, sameSpendAuthority, type ResolvedSpendAuthority } from "../spend.ts"
import type { HandlerRuntime } from "./index.ts"

/** Recheck the resolved alias and caller at the actual RPC boundary and again before releasing its answer. */
export async function managedAction(
  runtime: HandlerRuntime,
  host: ReturnType<HandlerRuntime["host"]>,
  target: Awaited<ReturnType<typeof resolveTarget>>,
  invocation: HostInvocation,
  caller: CallerIdentity,
  action: string,
  phase: "preview" | "commit",
  spend: ResolvedSpendAuthority | undefined,
  signal: AbortSignal,
) {
  const account = await accountFor(host, target, invocation.account)
  // Signal-bound status calls bypass the broker's per-package promise cache.
  const live = { status: () => host.status({ package: target.package, signal }) }
  async function check(checkpoint?: "dispatch" | "delivery", targetSessionID?: string) {
    if (checkpoint && (!targetSessionID?.trim() || await accountFor(live, target, invocation.account) !== account)) {
      throw new RegisterError(refusal("PERMISSION_DENIED", "the target session or account is no longer valid", "Review the target account."))
    }
    const current = await resolveAuthority(runtime.authority, {
      ...invocation, account,
      ...(checkpoint && targetSessionID ? { check: checkpoint, targetSessionID } : {}),
    })
    if (!current.ok) throw new RegisterError(refusal(current.code as Parameters<typeof refusal>[0], current.what, current.next))
    const verified = current.value.caller
    if (verified.principal !== caller.principal || verified.tenant !== caller.tenant || verified.me !== caller.me) {
      throw new RegisterError(refusal("PERMISSION_DENIED", `the verified caller changed during the action ${phase}`, "Review the current verified caller identity."))
    }
    if (spend && (!sameSpendAuthority(spend, requireSpendAuthority(current.value.spend, phase, action)) ||
      (phase === "commit" && !current.value.measureAction))) {
      throw new RegisterError(refusal("PERMISSION_DENIED", `the host spending authority changed during the action ${phase}`, "Review the host spending bound and ceiling."))
    }
    const grant = actGrant(current.value.grants, {
      consumer: invocation.consumer, principal: caller.principal, tenant: caller.tenant, action, account, manifestHash: target.hash,
    }, runtime.clock())
    return { grant, measure: current.value.measureAction }
  }
  const { grant } = await check()
  let session: string | undefined
  let measure: (() => unknown) | undefined
  let denied: unknown
  const guarded: ActHost = {
    status: (request) => host.status(request),
    openSession: (request) => host.openSession(request),
    async call(request) {
      try {
        const fresh = await check("dispatch", request.sessionID)
        if (spend && phase === "commit") measure = fresh.measure
      } catch (error) {
        // fencedCall normalizes exceptions; preserve the host refusal before any write.
        denied = error
        throw error
      }
      session = request.sessionID
      return host.call(request)
    },
  }
  return {
    grant, host: guarded,
    get dispatched() { return session !== undefined },
    get measure() { return measure },
    async deliver() {
      if (denied) throw denied
      if (session !== undefined) await check("delivery", session)
    },
  }
}
