/**
 * The catalogue's trusted server-side read policy attachment.
 *
 * Every checkpoint calls the private trusted host authority provider for the actual invocation. The provider supplies
 * the verified host principal, current grants, authenticated destination, feed parameters, host capabilities and
 * durable cursor store; no field of a broker request, plugin option, permission rule or manifest metadata is taken as
 * authority. A missing provider, an unavailable resolver or a malformed answer refuses closed.
 */
import { createHash } from "node:crypto"
import type { CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import type { HostPrincipal } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { canonicalJson, consentHash } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type {
  ReadAuthorityBinding,
  ReadAuthorityQuery,
  ReadAuthorityResult,
  ReadPolicyDestination,
  ReadPolicyHost,
} from "@we-the-rebel-alliance/plugin-contract/read-policy"
import { RegisterError } from "@we-the-rebel-alliance/plugin-contract/register"
import { checkReadGrant, grantIdFor, parseGrants, revisionFor, selectionFor, type GrantSpec } from "../grants.ts"
import { parseHostSpendAuthority, type ResolvedSpendAuthority } from "../spend.ts"
import type { HostAuthorityGrant, HostCursorStore, HostInvocation } from "./authority.ts"

/** The caller identity the trusted host asserted for this actual invocation. */
export interface CallerIdentity {
  readonly principal: string
  readonly tenant: string
  /** The verified person's id, used only for a declared snapshot `$me` parameter. */
  readonly me?: string
}

const ACTOR_KINDS = new Set(["person", "agent", "service", "operator"])

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

/**
 * Derive a verified caller strictly from the trusted host principal, never from request JSON and never from a
 * synthetic default. A call must carry a structurally valid actor, an owner account/org or project/org tenant, and
 * (for `$me`) a person principal or on-behalf-of asker.
 */
export function verifiedCaller(principal: HostPrincipal | undefined): CallerIdentity | undefined {
  if (!isPlainRecord(principal)) return undefined
  const actor = principal.actor
  if (!isPlainRecord(actor) || typeof actor.kind !== "string" || !ACTOR_KINDS.has(actor.kind)) return undefined
  const actorId = nonEmptyText(actor.id)
  if (actorId === undefined) return undefined
  let person: string | undefined
  if (principal.onBehalfOf !== undefined && principal.onBehalfOf !== null) {
    if (!isPlainRecord(principal.onBehalfOf) || principal.onBehalfOf.kind !== "person") return undefined
    person = nonEmptyText(principal.onBehalfOf.id)
    if (person === undefined) return undefined
  } else if (actor.kind === "person") {
    person = actorId
  }
  let tenant: string | undefined
  if (principal.owner !== undefined && principal.owner !== null) {
    if (!isPlainRecord(principal.owner) || (principal.owner.kind !== "account" && principal.owner.kind !== "org")) return undefined
    tenant = nonEmptyText(principal.owner.id)
    if (tenant === undefined) return undefined
  } else {
    tenant = nonEmptyText(principal.project) ?? nonEmptyText(principal.org)
  }
  if (tenant === undefined) return undefined
  return {
    principal: person ?? actorId,
    tenant,
    ...(person === undefined ? {} : { me: person }),
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** A stable package binding hash for the installed target and manifest. */
function packageHashOf(target: CatalogPlugin): string {
  const digest = createHash("sha256")
    .update(canonicalJson({ package: target.package, version: target.version, manifestHash: target.hash }), "utf8")
    .digest("hex")
  return `sha256:${digest}`
}

/** The trusted host resolver source passed to one catalog invocation. */
export type HostAuthoritySource = (request: HostInvocation) => HostAuthorityGrant | undefined | Promise<HostAuthorityGrant | undefined>

/** One validated authority answer from the trusted host resolver. */
interface ResolvedAuthority extends Pick<HostAuthorityGrant, "readCost" | "readUsage" | "readOwnerId" | "readUnitPrices" | "measureAction" | "authorisedParams"> {
  readonly caller: CallerIdentity
  readonly grants: readonly GrantSpec[]
  readonly destination: ReadPolicyDestination
  readonly feedParameters: Readonly<Record<string, unknown>>
  readonly authorities: readonly string[]
  readonly cursors?: HostCursorStore
  readonly spend?: ResolvedSpendAuthority
}

type AuthorityResolution =
  | { readonly ok: true; readonly value: ResolvedAuthority }
  | { readonly ok: false; readonly code: string; readonly what: string; readonly next: string }

const MISSING_AUTHORITY_NEXT =
  "Install the private trusted host catalog authority registration in the trusted loader before setup, or use options.grants on plain OpenCode."

function invalidAuthority(what: string): AuthorityResolution {
  return {
    ok: false,
    code: "PERMISSION_DENIED",
    what: `the trusted host authority resolver returned an invalid answer: ${what}`,
    next: "Fix the trusted host authority provider for this invocation.",
  }
}

/** Resolve and validate the current trusted host authority for one actual invocation. */
export async function resolveAuthority(source: HostAuthoritySource | undefined, invocation: HostInvocation): Promise<AuthorityResolution> {
  if (typeof source !== "function") {
    return { ok: false, code: "PERMISSION_DENIED", what: "the trusted host authority resolver is unavailable for this invocation", next: MISSING_AUTHORITY_NEXT }
  }
  let raw: HostAuthorityGrant | undefined
  try {
    raw = await source(invocation)
  } catch (error) {
    if (error instanceof RegisterError) {
      return { ok: false, code: error.refusal.code, what: error.refusal.what, next: error.refusal.next }
    }
    return { ok: false, code: "UNAVAILABLE", what: "the trusted host authority resolver failed", next: "Check the trusted host authority integration and try again." }
  }
  if (raw === undefined) {
    return { ok: false, code: "PERMISSION_DENIED", what: "the trusted host authority resolver refused this invocation", next: MISSING_AUTHORITY_NEXT }
  }
  if (!isPlainRecord(raw)) return invalidAuthority("it is not an object")
  const caller = verifiedCaller(raw.principal as HostPrincipal | undefined)
  if (caller === undefined) return invalidAuthority("it has no verified host principal and tenant")
  if (!Array.isArray(raw.grants)) return invalidAuthority("it has no grants list")
  let grants: readonly GrantSpec[]
  try {
    grants = parseGrants(raw.grants)
  } catch {
    return invalidAuthority("its grant records are malformed")
  }
  const destination = raw.destination
  if (!isPlainRecord(destination) || typeof destination.id !== "string" || destination.id.trim() === "") {
    return invalidAuthority("it has no authenticated destination")
  }
  const destinationKind = destination.kind
  if (destinationKind !== "personal" && destinationKind !== "shared" && destinationKind !== "unknown") {
    return invalidAuthority("its destination kind is not personal, shared or unknown")
  }
  if (typeof destination.authorized !== "boolean") return invalidAuthority("its destination has no authorization")
  let audiences: readonly string[] | undefined
  if (destination.audiences !== undefined) {
    if (!Array.isArray(destination.audiences) || destination.audiences.some((entry) => typeof entry !== "string" || entry.length === 0)) {
      return invalidAuthority("its destination audiences are not a list of non-empty strings")
    }
    audiences = [...(destination.audiences as string[])]
  }
  const normalizedDestination: ReadPolicyDestination = {
    id: destination.id,
    kind: destinationKind,
    authorized: destination.authorized,
    ...(audiences === undefined ? {} : { audiences }),
  }
  let feedParameters: Record<string, unknown> = {}
  if (raw.feedParameters !== undefined) {
    if (!isPlainRecord(raw.feedParameters)) return invalidAuthority("its feedParameters is not an object")
    try {
      const text = canonicalJson(raw.feedParameters)
      const parsed = JSON.parse(text) as unknown
      if (!isPlainRecord(parsed)) return invalidAuthority("its feedParameters is not a JSON object")
      feedParameters = parsed
    } catch {
      return invalidAuthority("its feedParameters is not JSON")
    }
  }
  let authorities: readonly string[] = []
  if (raw.authorities !== undefined) {
    if (!Array.isArray(raw.authorities) || raw.authorities.some((entry) => typeof entry !== "string" || entry.length === 0)) {
      return invalidAuthority("its authorities are not a list of non-empty strings")
    }
    authorities = [...(raw.authorities as string[])]
  }
  let cursors: HostCursorStore | undefined
  if (raw.authorisedParams !== undefined && !isPlainRecord(raw.authorisedParams)) {
    return invalidAuthority("its approved parameters must be keyed by name")
  }
  if (raw.cursors !== undefined) {
    if (!isPlainRecord(raw.cursors) || typeof raw.cursors.get !== "function" || typeof raw.cursors.set !== "function") {
      return invalidAuthority("its cursor store has no get and set methods")
    }
    cursors = raw.cursors as unknown as HostCursorStore
  }
  let spend: ResolvedSpendAuthority | undefined
  if (raw.spend !== undefined) {
    const parsed = parseHostSpendAuthority(raw.spend)
    if (!parsed.ok) return invalidAuthority(`its spending authority is malformed: ${parsed.problem}`)
    spend = parsed.value
  }
  return {
    ok: true,
    value: {
      caller,
      grants,
      destination: normalizedDestination,
      feedParameters,
      authorities,
      ...(cursors === undefined ? {} : { cursors }),
      ...(spend === undefined ? {} : { spend }),
      ...(typeof raw.measureAction === "function" ? { measureAction: raw.measureAction.bind(raw) } : {}),
      ...(raw.authorisedParams === undefined ? {} : { authorisedParams: structuredClone(raw.authorisedParams) }),
      ...(raw.readCost === undefined ? {} : { readCost: raw.readCost }),
      ...(raw.readUsage === undefined ? {} : { readUsage: raw.readUsage }),
      ...(raw.readOwnerId === undefined ? {} : { readOwnerId: raw.readOwnerId }),
      ...(raw.readUnitPrices === undefined ? {} : { readUnitPrices: raw.readUnitPrices }),
    },
  }
}

/**
 * The catalogue's authority for one installed target. It delegates every authority checkpoint to the private host
 * provider for the actual invocation; the returned evidence includes the host destination, feedParameters and
 * authorities, and the binding id hashes every authority field consistently.
 */
export function catalogReadPolicy(options: {
  readonly target: CatalogPlugin
  readonly authority: HostAuthoritySource
  readonly invocation: HostInvocation
  readonly targetSession?: () => string | undefined
  readonly clock: () => number
}): ReadPolicyHost {
  const { target, authority: hostAuthority, invocation, clock } = options
  const packageHash = packageHashOf(target)
  const consent = consentHash(target.manifest)
  const quotes = new Map<string, NonNullable<HostAuthorityGrant["readUnitPrices"]>>()
  const authority = {
    now: (): Date => new Date(clock()),
    unitPrices(id: string) {
      const quote = quotes.get(id)
      quotes.delete(id)
      return quote
    },
    async resolve(query: ReadAuthorityQuery): Promise<ReadAuthorityResult> {
      if (
        query.plugin !== target.manifest.plugin.name ||
        query.package !== target.package ||
        query.version !== target.version ||
        query.manifestHash !== target.hash
      ) {
        return { ok: false, code: "PERMISSION_DENIED", what: "the read authority is for another installed package", next: "Re-read the installed manifest." }
      }
      const session = options.targetSession?.()
      const resolved = await resolveAuthority(hostAuthority, {
        ...invocation,
        check: query.check,
        ...(query.invocationId === undefined ? {} : { invocationId: query.invocationId }),
        ...(query.usageInvocationId === undefined ? {} : { usageInvocationId: query.usageInvocationId }),
        ...(query.params === undefined ? {} : { requestedParams: structuredClone(query.params) }),
        ...(session === undefined ? {} : { targetSessionID: session }),
      })
      if (!resolved.ok) return resolved
      const { caller, grants, destination, feedParameters, authorities } = resolved.value
      if (query.destinationId !== undefined && query.destinationId !== destination.id) {
        return { ok: false, code: "PERMISSION_DENIED", what: "the read authority is for another destination", next: "Read in the authorised destination." }
      }
      let grant: GrantSpec
      try {
        grant = checkReadGrant(
          grants,
          {
            consumer: query.consumer,
            principal: caller.principal,
            tenant: caller.tenant,
            source: query.source,
            account: query.account,
            manifestHash: query.manifestHash,
            grantId: query.grantId,
          },
          clock(),
        )
      } catch (error) {
        if (error instanceof RegisterError) {
          return { ok: false, code: error.refusal.code, what: error.refusal.what, next: error.refusal.next }
        }
        return { ok: false, code: "UNAVAILABLE", what: "the host grant authority could not be read", next: "Check the trusted host authority provider." }
      }
      const activeGrantId = grantIdFor(grant)
      const revision = revisionFor(grant)
      const selection = selectionFor(grant)
      let bindingDigest: string
      try {
        bindingDigest = createHash("sha256")
          .update(
            canonicalJson({
              principal: caller.principal,
              tenant: caller.tenant,
              consumer: query.consumer,
              plugin: target.manifest.plugin.name,
              package: target.package,
              version: target.version,
              source: query.source,
              account: query.account,
              manifestHash: target.hash,
              consentHash: consent,
              packageHash,
              grantId: activeGrantId,
              grantRevision: revision,
              selection,
              destination,
              feedParameters,
              authorities,
            }),
            "utf8",
          )
          .digest("hex")
      } catch {
        return { ok: false, code: "UNAVAILABLE", what: "the host authority binding could not be hashed", next: "Check the trusted host authority provider." }
      }
      const evidence: ReadAuthorityBinding = {
        principal: caller.principal,
        consumer: query.consumer,
        tenant: caller.tenant,
        destination,
        bindingId: `bnd_${bindingDigest}`,
        plugin: target.manifest.plugin.name,
        package: target.package,
        version: target.version,
        source: query.source,
        account: query.account,
        manifestHash: target.hash,
        consentHash: consent,
        packageHash,
        grantId: activeGrantId,
        grantRevision: revision,
        selection,
        feedParameters,
        authorities,
        ...(resolved.value.readOwnerId === undefined ? {} : { ownerId: resolved.value.readOwnerId }),
        ...(resolved.value.authorisedParams === undefined ? {} : { authorisedParams: resolved.value.authorisedParams }),
        ...(resolved.value.readCost === undefined ? {} : { cost: resolved.value.readCost }),
        ...(query.usageInvocationId === undefined || resolved.value.readUsage === undefined ? {} : { usage: resolved.value.readUsage }),
        ...(grant.expiresAt === undefined ? {} : { expiresAt: grant.expiresAt }),
      }
      const id = query.usageInvocationId
      if (id !== undefined) {
        quotes.delete(id)
        const prices = resolved.value.readUnitPrices
        if (prices?.invocationId === id && evidence.usage?.invocationId === id) {
          const quote = structuredClone(prices)
          quotes.set(id, quote)
          // Settlement consumes the quote synchronously after resolution. Discard unused
          // quotes (including on older contracts without unitPrices) on the next turn.
          setImmediate(() => {
            if (quotes.get(id) === quote) quotes.delete(id)
          }).unref()
        }
      }
      return { ok: true, evidence }
    },
  }
  return { authority }
}
