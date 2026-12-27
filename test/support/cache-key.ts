/** Test helper computing the cache partition key the catalogue's read plan derives for a broker request. */
import type { BrokerRequest, CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import type { HostPrincipal } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { findSource } from "@we-the-rebel-alliance/plugin-contract/manifest"
import {
  beginReadPolicy,
  compileReadPolicySource,
  resolveSelection,
  type ReadPolicyDestination,
} from "@we-the-rebel-alliance/plugin-contract/read-policy"
import { checkReadGrant, selectionFor, type GrantSpec } from "../../src/grants.ts"
import type { HostCursorStore, HostInvocation } from "../../src/host/authority.ts"
import { catalogReadPolicy, verifiedCaller, type HostAuthoritySource } from "../../src/host/policy.ts"

const TRACEPARENT = "00-00000000000000000000000000000001-0000000000000001-01"

export async function cacheKeyFor(options: {
  readonly target: CatalogPlugin
  readonly grants: readonly GrantSpec[]
  readonly request: BrokerRequest
  readonly principal: HostPrincipal | null
  readonly now: number
  readonly timeZone?: string
  readonly me?: string
  readonly destination?: ReadPolicyDestination
  readonly feedParameters?: Readonly<Record<string, unknown>>
  readonly authorities?: readonly string[]
  readonly cursors?: HostCursorStore
}): Promise<string> {
  const caller = verifiedCaller(options.principal ?? undefined)
  if (caller === undefined) throw new Error("the test cache key needs a verified caller")
  const source = findSource(options.target.manifest, options.request.source)
  if (source === undefined) throw new Error("the test cache key needs a declared source")
  const compiled = compileReadPolicySource(source)
  if (!compiled.ok) throw new Error(compiled.failure.message)
  const grant = checkReadGrant(
    options.grants,
    {
      consumer: options.request.consumer,
      principal: caller.principal,
      tenant: caller.tenant,
      source: options.request.source,
      account: options.request.account,
      manifestHash: options.target.hash,
      grantId: options.request.grantId,
    },
    options.now,
  )
  const resolved = resolveSelection(compiled.value.scope, selectionFor(grant), options.request.selection)
  if (!resolved.ok) throw new Error(resolved.failure.message)
  const feed: Record<string, unknown> = {
    ...(options.request.since === undefined ? {} : { since: options.request.since }),
    ...(options.request.limit === undefined ? {} : { limit: options.request.limit }),
    ...(options.request.thumbnails === undefined ? {} : { thumbnails: options.request.thumbnails }),
    ...(options.request.cursor === undefined ? {} : { cursor: options.request.cursor }),
    ...(options.request.pick === undefined ? {} : { pick: [...options.request.pick] }),
  }
  const authoritySource: HostAuthoritySource = () => ({
    principal: options.principal as HostPrincipal,
    grants: options.grants,
    destination: options.destination ?? { id: "personal", kind: "personal", authorized: true },
    ...(options.feedParameters === undefined ? {} : { feedParameters: options.feedParameters }),
    ...(options.authorities === undefined ? {} : { authorities: options.authorities }),
    ...(options.cursors === undefined ? {} : { cursors: options.cursors }),
  })
  const invocation: HostInvocation = {
    sessionID: "ses_test",
    agent: "build",
    messageID: "msg_test",
    callID: "call_test",
    door: "rpc",
    traceparent: TRACEPARENT,
    consumer: options.request.consumer,
    package: options.request.package,
    source: options.request.source,
    account: options.request.account,
  }
  const hostPolicy = catalogReadPolicy({
    target: options.target,
    authority: authoritySource,
    invocation,
    clock: () => options.now,
  })
  const me = options.me ?? caller.me
  const begun = await beginReadPolicy({
    source: compiled.value,
    authority: hostPolicy.authority,
    plugin: options.target.manifest.plugin.name,
    package: options.target.package,
    version: options.target.version,
    manifestHash: options.target.hash,
    consumer: options.request.consumer,
    account: options.request.account,
    grantId: options.request.grantId,
    selection: options.request.selection,
    ...(options.request.params === undefined ? {} : { params: options.request.params }),
    context: { now: options.now, timeZone: options.timeZone ?? "UTC", ...(me === undefined ? {} : { me }) },
    feed,
  })
  if (!begun.ok) throw new Error(begun.failure.message)
  return begun.value.cacheKey
}
