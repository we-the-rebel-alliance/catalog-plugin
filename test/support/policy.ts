/** Test-only trusted server-side read policy host. It mirrors the contract's authority evidence from each query. */
import type {
  ReadAuthorityBinding,
  ReadAuthorityQuery,
  ReadAuthorityResult,
  ReadPolicyHost,
  ReadPolicySelection,
} from "@we-the-rebel-alliance/plugin-contract/read-policy"

export interface TestPolicyOptions {
  readonly now?: Date | number | (() => Date | number)
  readonly selection?: ReadPolicySelection
  readonly consentHash: string
  readonly authorities?: readonly string[]
  readonly principal?: string
  readonly tenant?: string
  readonly destinationId?: string
  readonly expiresAt?: string
  readonly resolve?: (query: ReadAuthorityQuery) => ReadAuthorityResult | undefined
}

export function testPolicyHost(options: TestPolicyOptions): {
  readonly hostPolicy: ReadPolicyHost
  readonly queries: ReadAuthorityQuery[]
  setNow(value: Date | number | (() => Date | number)): void
} {
  const queries: ReadAuthorityQuery[] = []
  let now: Date | number | (() => Date | number) = options.now ?? new Date("2026-12-22T12:00:00Z")
  const authority = {
    now() {
      const value = typeof now === "function" ? now() : now
      return value instanceof Date ? new Date(value.getTime()) : value
    },
    async resolve(query: ReadAuthorityQuery): Promise<ReadAuthorityResult> {
      queries.push(query)
      const custom = options.resolve?.(query)
      if (custom !== undefined) return custom
      const time = typeof now === "function" ? now() : now
      const millis = time instanceof Date ? time.getTime() : time
      const evidence: ReadAuthorityBinding = {
        principal: options.principal ?? "prn_synthetic_caller",
        consumer: query.consumer,
        tenant: options.tenant ?? "tenant-synthetic",
        destination: { id: options.destinationId ?? "personal", kind: "personal", authorized: true },
        bindingId: "bnd_synthetic",
        plugin: query.plugin,
        package: query.package,
        version: query.version,
        source: query.source,
        account: query.account,
        manifestHash: query.manifestHash,
        consentHash: query.consentHash ?? options.consentHash,
        packageHash: `sha256:${"c".repeat(64)}`,
        grantId: query.grantId,
        grantRevision: 1,
        selection: options.selection ?? { kind: "whole" },
        expiresAt: options.expiresAt ?? new Date(millis + 3_600_000).toISOString(),
        authorities: [...(options.authorities ?? [])],
      }
      return { ok: true, evidence }
    },
  }
  return {
    hostPolicy: { authority },
    queries,
    setNow(value: Date | number | (() => Date | number)) {
      now = value
    },
  }
}
