/**
 * The catalog's consent boundary, on the real OpenCode 2.6.7 host.
 *
 * A grant is supplied by the trusted host authority provider, not plugin options; a broker request only names a consumer. These tests prove
 * the lookup refuses an ungranted consumer, another consumer's grant, an account or scope outside the grant, a disabled
 * grant and an ungranted action, before the target's source or action runs.
 */
import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { test } from "node:test"
import type { BrokerRequest, CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import type { InstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { parseGrants } from "../../src/grants.ts"
import { cacheKeyFor } from "../support/cache-key.ts"
import { HOST_PRINCIPAL, HOST_PRINCIPAL_ID, HOST_TENANT_ID, startHost, PACKAGES, type Harness, type InstalledTargets } from "./harness.ts"

const keys = generateKeyPairSync("ed25519")
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString()
const CONSUMER = "test-app"
const configuredGrants = new WeakMap<Harness, readonly unknown[]>()

/** One read as `consumer`, and the contract code when it is refused. */
async function readAs(harness: Harness, consumer: string, account: string, selection: unknown = { kind: "whole" }): Promise<string | undefined> {
  const listing = await harness.call("list", {})
  assert.equal(listing.ok, true, listing.ok ? "" : listing.message)
  assert.ok(listing.ok)
  const plugins = (
    listing.output as {
      readonly plugins: readonly { readonly package: string; readonly version: string; readonly hash: string; readonly manifest: InstalledManifest["manifest"] }[]
    }
  ).plugins
  const harbour = plugins.find((plugin) => plugin.package === PACKAGES.harbour)
  assert.ok(harbour !== undefined, "Harbour is installed")
  let request: BrokerRequest = {
    package: PACKAGES.harbour,
    version: harbour.version,
    manifestHash: harbour.hash,
    consumer,
    source: "harbour.notes",
    account,
    grantId: "grn_work",
    selection: selection as BrokerRequest["selection"],
    cacheKey: `sha256:${"a".repeat(64)}`,
    limit: 10,
  }
  const configured = configuredGrants.get(harness)
  if (configured !== undefined) {
    const target: CatalogPlugin = {
      target: PACKAGES.harbour,
      package: PACKAGES.harbour,
      version: harbour.version,
      directory: "",
      manifest: harbour.manifest,
      hash: harbour.hash,
    }
    try {
      const grants = parseGrants(configured)
      request = {
        ...request,
        cacheKey: await cacheKeyFor({
          target,
          grants,
          request,
          principal: HOST_PRINCIPAL,
          now: Date.parse("2026-12-22T12:00:00.000Z"),
        }),
      }
    } catch {
      // Refusals before plan construction keep the placeholder key; they never reach the cache-key check.
    }
  }
  const answer = await harness.call("broker_read", { request })
  if (!answer.ok) return answer.code
  const body = answer.output as { readonly offered?: boolean; readonly ok?: boolean; readonly code?: string }
  assert.equal(body.offered, true, "a refused read is a BrokerAnswer")
  return body.ok === true ? undefined : body.code
}

/** One preview as `consumer`, and the contract code when it is refused. */
async function previewAs(harness: Harness, consumer: string): Promise<string | undefined> {
  const listing = await harness.call("list", {})
  assert.equal(listing.ok, true, listing.ok ? "" : listing.message)
  assert.ok(listing.ok)
  const plugins = (listing.output as { readonly plugins: readonly { readonly package: string; readonly version: string; readonly hash: string }[] }).plugins
  const brass = plugins.find((plugin) => plugin.package === PACKAGES.brass)
  assert.ok(brass !== undefined, "Brass is installed")
  const answer = await harness.call("broker_act", {
    request: { package: PACKAGES.brass, version: brass.version, manifestHash: brass.hash, consumer, action: "brass.note", input: { text: "No grant" } },
  })
  return answer.ok ? undefined : answer.code
}

/** Start a host with the grants a test names, and close it afterwards. */
async function withHost(grants: (installed: InstalledTargets) => readonly unknown[], run: (harness: Harness) => Promise<void>): Promise<void> {
  let resolved: readonly unknown[] = []
  const harness = await startHost({
    grant: { kid: "host_grants", publicKey },
    grants: (installed) => {
      resolved = [...grants(installed)]
      return resolved
    },
  })
  configuredGrants.set(harness, resolved)
  try {
    await run(harness)
  } finally {
    await harness.close()
  }
}

const WorkGrant = (installed: InstalledTargets, extra: Readonly<Record<string, unknown>> = {}) => ({
  consumer: CONSUMER,
  principal: HOST_PRINCIPAL_ID,
  tenant: HOST_TENANT_ID,
  source: "harbour.notes",
  account: "work",
  manifestHash: installed.harbour.hash,
  grantId: "grn_work",
  ...extra,
})

test("an ungranted consumer is refused before the fence opens", async () => {
  await withHost((installed) => [{ ...WorkGrant(installed), consumer: "someone-else" }], async (harness) => {
    assert.equal(await readAs(harness, CONSUMER, "work"), "PERMISSION_DENIED")
  })
})

test("another consumer's grant does not serve this consumer", async () => {
  await withHost((installed) => [{ ...WorkGrant(installed), consumer: "other-app" }], async (harness) => {
    assert.equal(await readAs(harness, CONSUMER, "work"), "PERMISSION_DENIED")
  })
})

test("a scope outside the grant is refused while the granted selection reads", async () => {
  await withHost(
    (installed) => [WorkGrant(installed, { selection: { kind: "restricted", values: { spaces: ["space-research"] } } })],
    async (harness) => {
      assert.equal(await readAs(harness, CONSUMER, "work", { kind: "restricted", values: { spaces: ["space-operations"] } }), "PERMISSION_DENIED")
      assert.equal(await readAs(harness, CONSUMER, "work", { kind: "restricted", values: { spaces: ["space-research"] } }), undefined)
    },
  )
})

test("an account outside the grant is refused", async () => {
  await withHost((installed) => [WorkGrant(installed)], async (harness) => {
    assert.equal(await readAs(harness, CONSUMER, "personal"), "PERMISSION_DENIED")
  })
})

test("a disabled grant is SOURCE_DISABLED", async () => {
  await withHost((installed) => [WorkGrant(installed, { disabled: true })], async (harness) => {
    assert.equal(await readAs(harness, CONSUMER, "work"), "SOURCE_DISABLED")
  })
})

test("an action without a grant is refused before the fence opens", async () => {
  await withHost((installed) => [WorkGrant(installed)], async (harness) => {
    assert.equal(await previewAs(harness, CONSUMER), "PERMISSION_DENIED")
  })
})
