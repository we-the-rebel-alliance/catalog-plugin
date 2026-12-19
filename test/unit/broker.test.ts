/** Broker host session-parenting check: ephemeral fenced sessions inherit caller ownership via parentID. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { DENY_ALL } from "@we-the-rebel-alliance/plugin-contract/access"
import { callHost } from "../../src/host/broker.ts"

test("callHost openSession passes caller sessionID as parentID while preserving fenced permissions", async () => {
  const created: Array<Record<string, unknown>> = []
  const removed: Array<Record<string, unknown>> = []
  const fakeContext = {
    session: {
      create: async (input: Record<string, unknown>) => {
        created.push(input)
        return { id: "ses_ephemeral_1" }
      },
      remove: async (input: Record<string, unknown>) => {
        removed.push(input)
      },
    },
    plugin: { list: async () => ({ data: [] }) },
    rpc: () => ({}),
  } as never

  const host = callHost(fakeContext, {
    agent: "build",
    sessionID: "ses_caller_99",
    traceparent: "00-00000000000000000000000000000001-0000000000000001-01",
  })
  const rules = [DENY_ALL, { action: "demo.status", resource: "*", effect: "allow" as const }]
  const opened = await host.openSession({ rules, title: "fenced" })
  assert.equal(opened.sessionID, "ses_ephemeral_1")
  assert.equal(created.length, 1)
  assert.equal(created[0]?.agent, "build")
  assert.equal(created[0]?.parentID, "ses_caller_99")
  assert.deepEqual(created[0]?.permissions, rules)
  await opened.close()
  assert.deepEqual(removed, [{ sessionID: "ses_ephemeral_1" }])
})
