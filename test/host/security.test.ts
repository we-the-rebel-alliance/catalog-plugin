/**
 * Host-level refusal and no-effect checks for the v2 beta catalogue.
 *
 * The target is the synthetic Brass plugin with its own grant verifier and write state. A revoked signing key, a forged
 * grant, a stale manifest and a spoofed acting principal are refused with zero writes; an account-free setup starts and
 * reports no sign-in step.
 */
import assert from "node:assert/strict"
import { generateKeyPairSync, randomUUID } from "node:crypto"
import { test } from "node:test"
import type { BrokerAnswer, BrokerRequest, CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import { sourceReader } from "@we-the-rebel-alliance/plugin-contract/catalog"
import { signGrant } from "@we-the-rebel-alliance/plugin-contract/grant"
import { consentHash, type InstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { ReadHost, ReadRequest } from "@we-the-rebel-alliance/plugin-contract/read"
import { parseGrants } from "../../src/grants.ts"
import { cacheKeyFor } from "../support/cache-key.ts"
import { testPolicyHost } from "../support/policy.ts"
import { HOST_PRINCIPAL_ID, HOST_TENANT_ID, PACKAGES, startHost, type Harness } from "./harness.ts"

const keys = generateKeyPairSync("ed25519")
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString()
const CONSUMER = "security-test"

/** The Brass listing facts, from the catalogue's own answer. */
async function brassOf(harness: Harness): Promise<{ readonly version: string; readonly hash: string }> {
  const listing = await harness.call("list", {})
  assert.equal(listing.ok, true, listing.ok ? "" : listing.message)
  assert.ok(listing.ok)
  const plugin = (listing.output as { readonly plugins: readonly { readonly package: string; readonly version: string; readonly hash: string }[] }).plugins.find(
    (entry) => entry.package === PACKAGES.brass,
  )
  assert.ok(plugin !== undefined, "Brass is installed")
  return plugin
}

function sign(input: { readonly planId: string; readonly manifest: string; readonly kid: string }): string {
  const now = Math.floor(Date.now() / 1000)
  return signGrant({
    key: privateKey,
    kid: input.kid,
    audience: PACKAGES.brass,
    consumer: CONSUMER,
    capability: "brass.save_note",
    account: "default",
    scope: {},
    act: "brass.note",
    input: { planId: input.planId },
    manifest: input.manifest,
    iat: now,
    exp: now + 60,
    jti: randomUUID(),
    cfm: true,
  })
}

test("a stock host without the private trusted host authority provider fails closed for reads and actions", async () => {
  const harness = await startHost({
    grant: { kid: "host_missing_authority", publicKey },
    installAuthority: false,
    grants: ({ harbour, brass }) => [
      {
        consumer: CONSUMER,
        principal: HOST_PRINCIPAL_ID,
        tenant: HOST_TENANT_ID,
        source: "harbour.notes",
        account: "work",
        manifestHash: harbour.hash,
        grantId: "grn_host_harbour",
      },
      {
        consumer: CONSUMER,
        principal: HOST_PRINCIPAL_ID,
        tenant: HOST_TENANT_ID,
        action: "brass.note",
        account: "default",
        manifestHash: brass.hash,
      },
    ],
  })
  try {
    const listing = await harness.call("list", {})
    assert.equal(listing.ok, true, listing.ok ? "" : listing.message)
    assert.ok(listing.ok)
    const harbour = (listing.output as { readonly plugins: readonly { readonly package: string; readonly version: string; readonly hash: string }[] }).plugins.find(
      (entry) => entry.package === PACKAGES.harbour,
    )
    assert.ok(harbour !== undefined)
    const read = await harness.call("broker_read", {
      request: {
        package: PACKAGES.harbour,
        version: harbour.version,
        manifestHash: harbour.hash,
        consumer: CONSUMER,
        source: "harbour.notes",
        account: "work",
        grantId: "grn_host_harbour",
        selection: { kind: "whole" },
        cacheKey: `sha256:${"a".repeat(64)}`,
        limit: 10,
      },
    })
    assert.equal(read.ok, true, "a broker refusal is a BrokerAnswer")
    assert.ok(read.ok)
    const denied = read.output as { readonly offered: boolean; readonly ok: boolean; readonly code?: string; readonly message?: string; readonly next?: string }
    assert.deepEqual([denied.offered, denied.ok, denied.code], [true, false, "PERMISSION_DENIED"])
    assert.match(denied.message ?? "", /trusted host authority/i)
    assert.match(denied.next ?? "", /trusted host|OpenCode host integration/i)
  } finally {
    await harness.close()
  }
})

test("revoked and forged grants are refused by the target with no write effect", async () => {
  const kid = "host_revoked"
  const harness = await startHost({
    grant: { kid, publicKey, revoked: [kid] },
    grants: ({ brass }) => [
      {
        consumer: CONSUMER,
        principal: HOST_PRINCIPAL_ID,
        tenant: HOST_TENANT_ID,
        action: "brass.note",
        account: "default",
        manifestHash: brass.hash,
      },
    ],
  })
  try {
    const brass = await brassOf(harness)
    const base = { package: PACKAGES.brass, version: brass.version, manifestHash: brass.hash, consumer: CONSUMER, action: "brass.note" }
    const before = await harness.callPlugin("brass", "read_note", {})
    assert.equal(before.ok, false, "Brass starts with no note")
    assert.equal(before.ok ? "" : before.code, "INPUT_INVALID")

    const preview = await harness.call("broker_act", { request: { ...base, input: { text: "Must not be written" } } })
    assert.equal(preview.ok, true, preview.ok ? "" : preview.message)
    assert.ok(preview.ok)
    const planId = (preview.output as { readonly preview: { readonly planId: string } }).preview.planId

    const revoked = await harness.call(
      "broker_act_commit",
      { request: { ...base, planId, grant: sign({ planId, manifest: brass.hash, kid }) } },
      { answerAsk: true },
    )
    assert.equal(revoked.ok, false, "the target refuses a grant signed by a revoked key")
    assert.ok(!revoked.ok)
    assert.equal(revoked.code, "GRANT_INVALID", revoked.message)
    assert.match(revoked.message, /revoked/i)

    const forged = await harness.call(
      "broker_act_commit",
      { request: { ...base, planId, grant: "forged-grant-fixture" } },
      { answerAsk: true },
    )
    assert.equal(forged.ok, false)
    assert.ok(!forged.ok)
    assert.equal(forged.code, "GRANT_INVALID", forged.message)
    assert.match(forged.message, /grant|malformed|signature|token/i)

    const stale = await harness.call(
      "broker_act_commit",
      { request: { ...base, manifestHash: `sha256:${"0".repeat(64)}`, planId, grant: sign({ planId, manifest: brass.hash, kid }) } },
      { answerAsk: true },
    )
    assert.equal(stale.ok, false, "a stale manifest is refused before any target call")
    assert.ok(!stale.ok)
    assert.equal(stale.code, "PERMISSION_DENIED", stale.message)
    assert.match(stale.message, /manifest|consented/i)

    const after = await harness.callPlugin("brass", "read_note", {})
    assert.equal(after.ok, false, "no denied commit wrote the note")
    assert.equal(after.ok ? "" : after.code, "INPUT_INVALID")
  } finally {
    await harness.close()
  }
})

test("an account-free setup starts with no sign-in step and a spoofed host principal does not widen a grant", async () => {
  const principal = {
    actor: { kind: "agent" as const, id: "agt_fake_actor" },
    onBehalfOf: { kind: "person" as const, id: "acct_someone_else" },
    owner: { kind: "account" as const, id: "acc_someone_else" },
  }
  const grantConfig = (harbourHash: string) => [
    {
      consumer: CONSUMER,
      principal: "acct_someone_else",
      tenant: "acc_someone_else",
      source: "harbour.notes",
      account: "work",
      manifestHash: harbourHash,
      grantId: "grn_host_harbour",
    },
  ]
  const harness = await startHost({
    grant: { kid: "host_principal", publicKey },
    principal,
    grants: ({ harbour }) => grantConfig(harbour.hash),
  })
  try {
    const status = await harness.call("status", {})
    assert.equal(status.ok, true, status.ok ? "" : status.message)
    assert.ok(status.ok)
    const body = status.output as {
      readonly state: string
      readonly accounts: readonly unknown[]
      readonly nextStep: string | null
      readonly host: { readonly range: string; readonly tested: readonly string[] }
    }
    assert.equal(body.state, "ready")
    assert.deepEqual(body.accounts, [])
    assert.equal(body.nextStep, null)
    assert.deepEqual(body.host, { version: "2.6.7", range: "2.6.7", tested: [], note: "OpenCode 2.6.7 is the supported target for catalog, and has not been recorded as tested yet." })

    const listing = await harness.call("list", {})
    assert.equal(listing.ok, true)
    assert.ok(listing.ok)
    const harbour = (listing.output as {
      readonly plugins: readonly {
        readonly package: string
        readonly version: string
        readonly hash: string
        readonly manifest: InstalledManifest["manifest"]
      }[]
    }).plugins.find((entry) => entry.package === PACKAGES.harbour)
    assert.ok(harbour !== undefined)
    const rawRequest = {
      package: PACKAGES.harbour,
      version: harbour.version,
      manifestHash: harbour.hash,
      consumer: CONSUMER,
      source: "harbour.notes",
      account: "work",
      grantId: "grn_host_harbour",
      selection: { kind: "whole" as const },
      cacheKey: `sha256:${"a".repeat(64)}`,
      limit: 10,
    }
    const target: CatalogPlugin = {
      target: PACKAGES.harbour,
      package: PACKAGES.harbour,
      version: harbour.version,
      directory: "",
      manifest: harbour.manifest,
      hash: harbour.hash,
    }
    const cacheKey = await cacheKeyFor({
      target,
      grants: parseGrants(grantConfig(harbour.hash)),
      request: rawRequest,
      principal,
      now: Date.parse("2026-12-22T12:00:00.000Z"),
    })
    const base = { ...rawRequest, cacheKey }
    const allowed = await harness.call("broker_read", { request: base })
    assert.equal(allowed.ok, true, allowed.ok ? "" : allowed.message)
    assert.ok(allowed.ok)
    const answer = allowed.output as { readonly offered: boolean; readonly ok: boolean }
    assert.equal(answer.offered, true)
    assert.equal(answer.ok, true)

    const otherViewer = await harness.call("broker_read", { request: { ...base, consumer: "someone-else" } })
    assert.equal(otherViewer.ok, true, "a broker refusal is a BrokerAnswer")
    assert.ok(otherViewer.ok)
    const denied = otherViewer.output as { readonly offered: boolean; readonly ok: boolean; readonly code?: string }
    assert.deepEqual([denied.offered, denied.ok, denied.code], [true, false, "PERMISSION_DENIED"])

    const spoofed = await harness.call("broker_read", { request: { ...base, consumer: CONSUMER, principal: { actor: { kind: "person", id: "acct_admin" } } } })
    assert.equal(spoofed.ok, true)
    assert.ok(spoofed.ok)
    const spoofedAnswer = spoofed.output as { readonly offered: boolean; readonly ok: boolean; readonly code?: string }
    assert.deepEqual([spoofedAnswer.offered, spoofedAnswer.ok, spoofedAnswer.code], [true, false, "INPUT_INVALID"])

    // The actual RPC broker denial passes through sourceReader without an embedded read behind it.
    const installed: InstalledManifest = { package: harbour.package, version: harbour.version, directory: "", manifest: harbour.manifest, hash: harbour.hash }
    const embedded = { sessions: 0, status: 0, calls: 0 }
    const embeddedPolicy = testPolicyHost({ consentHash: consentHash(harbour.manifest) })
    const embeddedHost: ReadHost = {
      policy: embeddedPolicy.hostPolicy,
      openSession: async () => {
        embedded.sessions += 1
        return { sessionID: "ses_embedded", close: async () => undefined }
      },
      status: async () => {
        embedded.status += 1
        return { accounts: [] }
      },
      call: async () => {
        embedded.calls += 1
        return {}
      },
    }
    const transport = async (request: BrokerRequest): Promise<BrokerAnswer> => {
      const answer = await harness.call("broker_read", { request })
      assert.equal(answer.ok, true, answer.ok ? "" : answer.message)
      assert.ok(answer.ok)
      return answer.output as BrokerAnswer
    }
    const reader = sourceReader({ host: embeddedHost, broker: transport })
    const localGrant = { consumer: "local-viewer", source: "harbour.notes", account: "work", manifestHash: harbour.hash }
    const outcome = await reader.read({
      installed,
      source: "harbour.notes",
      grant: localGrant,
      consumer: "local-viewer",
      policy: { grantId: "grn_local", selection: { kind: "whole" } },
      limit: 10,
      context: { now: Date.parse("2026-12-22T12:00:00.000Z"), timeZone: "UTC" },
    } as ReadRequest)
    assert.equal(outcome.ok, false)
    assert.equal(outcome.via, "broker")
    assert.equal(outcome.ok === false ? outcome.failure.code : "", "PERMISSION_DENIED")
    assert.deepEqual(embedded, { sessions: 0, status: 0, calls: 0 }, "a broker denial never falls through to an embedded read")
  } finally {
    await harness.close()
  }
})
