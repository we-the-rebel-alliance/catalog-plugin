/** The two wire requests and the relayed status, checked strictly. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { checkStatus, isBrokerRequest, parseActCommit, parseActPreview } from "../../src/requests.ts"

const HASH = `sha256:${"a".repeat(64)}`

const read = {
  package: "@we-the-rebel-alliance/example-plugin",
  version: "0.0.0",
  manifestHash: HASH,
  consumer: "notes",
  source: "example.messages",
  account: "work",
  grantId: "grn_notes",
  selection: { kind: "whole" },
  cacheKey: `sha256:${"b".repeat(64)}`,
  limit: 10,
}

const base = {
  package: "@we-the-rebel-alliance/example-plugin",
  version: "0.0.0",
  manifestHash: HASH,
  consumer: "notes",
  action: "example.send",
}

test("a broker request needs the v2 identity fields and no key outside the request", () => {
  assert.equal(isBrokerRequest(read), true)
  assert.equal(isBrokerRequest({ ...read, consumer: undefined }), false)
  assert.equal(isBrokerRequest({ ...read, consumer: "" }), false)
  assert.equal(isBrokerRequest({ ...read, account: undefined }), false)
  assert.equal(isBrokerRequest({ ...read, grantId: undefined }), false)
  assert.equal(isBrokerRequest({ ...read, grantId: "" }), false)
  assert.equal(isBrokerRequest({ ...read, selection: undefined }), false)
  assert.equal(isBrokerRequest({ ...read, selection: { kind: "restricted", values: {} } }), false)
  assert.equal(isBrokerRequest({ ...read, selection: { kind: "restricted", values: { spaces: ["s1"] } } }), true)
  assert.equal(isBrokerRequest({ ...read, cacheKey: undefined }), false)
  assert.equal(isBrokerRequest({ ...read, cacheKey: "sha256:short" }), false)
  assert.equal(isBrokerRequest({ ...read, thumbnails: true }), true)
  assert.equal(isBrokerRequest({ ...read, thumbnails: false }), false)
  assert.equal(isBrokerRequest({ ...read, params: { window: "-1d" } }), true)
  assert.equal(isBrokerRequest({ ...read, params: [] }), false)
  assert.equal(isBrokerRequest({ ...read, manifestHash: "sha256:short" }), false)
  assert.equal(isBrokerRequest({ ...read, scope: { spaces: ["s1"] } }), false)
  assert.equal(isBrokerRequest({ ...read, me: "mailto:spoof@example.test" }), false)
  assert.equal(isBrokerRequest({ ...read, extra: 1 }), false)
  assert.equal(isBrokerRequest(null), false)
})

test("a preview request takes the action's input and refuses an unknown key", () => {
  const parsed = parseActPreview({ ...base, input: { text: "hello" } })
  assert.equal(parsed.ok, true)
  assert.ok(parsed.ok)
  assert.deepEqual(parsed.value.input, { text: "hello" })
  const extra = parseActPreview({ ...base, extra: true })
  assert.equal(extra.ok, false)
  const noConsumer = parseActPreview({ ...base, consumer: "" })
  assert.equal(noConsumer.ok, false)
  const badHash = parseActPreview({ ...base, manifestHash: "sha256:x" })
  assert.equal(badHash.ok, false)
})

test("a commit request takes the plan and the grant, never an input", () => {
  const commit = { ...base, planId: "plan-1", grant: "token" }
  const parsed = parseActCommit(commit)
  assert.equal(parsed.ok, true)
  assert.ok(parsed.ok)
  assert.equal(parsed.value.planId, "plan-1")
  assert.equal(parsed.value.grant, "token")
  // A missing grant is the contract's refusal when the commit is attempted, not a malformed request.
  const withoutGrant = parseActCommit({ ...base, planId: "plan-1" })
  assert.equal(withoutGrant.ok, true)
  assert.equal(parseActCommit({ ...commit, grant: "" }).ok, false)
  assert.equal(parseActCommit({ ...commit, input: { text: "x" } }).ok, false)
  assert.equal(parseActCommit({ ...base }).ok, false)
  assert.equal(parseActCommit({ ...commit, extra: 1 }).ok, false)
})

test("a status answer is relayed only when it keeps contract §11's shape", () => {
  const status = {
    name: "harbour",
    version: "0.0.0",
    host: { version: "2.6.7", range: "2.6.7", tested: [] },
    state: "ready",
    accounts: [{ alias: "work", state: "ready" }],
    unguardedAgents: [],
    nextStep: null,
  }
  assert.equal(checkStatus(status).ok, true)
  const withDisabled = (disabledSources: unknown) =>
    checkStatus({ ...status, accounts: [{ alias: "work", state: "ready", disabledSources }] }, [{ id: "harbour.notes" }])
  assert.equal(withDisabled(["harbour.notes"]).ok, true)
  for (const bad of [false, null, [], [null], [""], [" a"], ["harbour.notes", "harbour.notes"], ["x".repeat(321)], ["notes"]]) {
    assert.equal(withDisabled(bad).ok, false)
  }
  assert.equal(checkStatus({ ...status, state: "fine" }).ok, false)
  assert.equal(checkStatus({ ...status, accounts: "work" }).ok, false)
  assert.equal(checkStatus({ ...status, host: { version: "2.6.7" } }).ok, false)
  assert.equal(checkStatus({ ...status, nextStep: 3 }).ok, false)
  assert.equal(checkStatus({ ...status, nextStep: undefined }).ok, false)
  assert.equal(checkStatus({ ...status, extra: "secret" }).ok, false)
  assert.equal(checkStatus({ ...status, accounts: [{ alias: "work", state: "ready", secret: "x" }] }).ok, false)
  assert.equal(checkStatus({ ...status, accounts: [{ alias: "work", state: "ready", shortfalls: [{ what: "scope", fix: "other" }] }] }).ok, false)
  assert.equal(checkStatus({ ...status, accounts: [{ alias: "work", state: "ready", credentials: [{ credentialID: "c1", active: true }, { credentialID: "c2", active: true }] }] }).ok, false)
  assert.equal(checkStatus("ready").ok, false)
})
