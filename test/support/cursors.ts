/** Test host-supplied durable cursor store. The catalogue itself keeps no process cursor map. */
import type { ReadCursorRecord } from "@we-the-rebel-alliance/plugin-contract/read-policy"
import type { HostCursorKey, HostCursorStore } from "../../src/host/authority.ts"

export interface MemoryCursorStore extends HostCursorStore {
  readonly records: Map<string, ReadCursorRecord>
  keyOf(key: HostCursorKey): string
}

function keyOf(key: HostCursorKey): string {
  return JSON.stringify({
    cursor: key.cursor,
    principal: key.principal,
    tenant: key.tenant,
    consumer: key.consumer,
    package: key.package,
    source: key.source,
    account: key.account,
    grantId: key.grantId,
  })
}

export function memoryCursorStore(): MemoryCursorStore {
  const records = new Map<string, ReadCursorRecord>()
  return {
    records,
    keyOf,
    get(key) {
      return records.get(keyOf(key))
    },
    set(key, record) {
      records.set(keyOf(key), record)
    },
  }
}
