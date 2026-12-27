/**
 * Plain OpenCode 2.6.7 host tests for `options.grants` without a host authority provider.
 */
import assert from "node:assert/strict"
import { generateKeyPairSync, randomUUID } from "node:crypto"
import { test } from "node:test"
import { signGrant } from "@we-the-rebel-alliance/plugin-contract/grant"
import type { InstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { PACKAGES, startHost, type Harness } from "./harness.ts"

const KID = "plain_opencode_grants"
const keys = generateKeyPairSync("ed25519")
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString()

async function listed(harness: Harness, pkg: string) {
  const listing = await harness.call("list", {})
  assert.equal(listing.ok, true, listing.ok ? "" : listing.message)
  assert.ok(listing.ok)
  const plugin = (
    listing.output as {
      readonly plugins: readonly {
        readonly package: string
        readonly version: string
        readonly hash: string
        readonly manifest: InstalledManifest["manifest"]
      }[]
    }
  ).plugins.find((entry) => entry.package === pkg)
  assert.ok(plugin !== undefined, `${pkg} is listed`)
  return plugin
}

test("plain OpenCode reads harbour.notes and previews/commits brass.note through options.grants", async () => {
  // Discover installed hashes first, then boot a plain host with no host authority installed.
  const discovery = await startHost({ grant: { kid: KID, publicKey }, installAuthority: false })
  let harbour: Awaited<ReturnType<typeof listed>>
  let brass: Awaited<ReturnType<typeof listed>>
  try {
    harbour = await listed(discovery, PACKAGES.harbour)
    brass = await listed(discovery, PACKAGES.brass)
  } finally {
    await discovery.close()
  }

  const harness = await startHost({
    grant: { kid: KID, publicKey },
    installAuthority: false,
    catalogOptions: {
      grants: [
        {
          consumer: "decisions",
          source: "harbour.notes",
          account: "work",
          scope: { spaces: ["space-research"] },
          manifestHash: harbour.hash,
        },
        {
          consumer: "test-app",
          action: "brass.note",
          account: "default",
          manifestHash: brass.hash,
        },
      ],
    },
  })
  try {
    // Allowed base read works.
    const okRead = await harness.call("broker_read", {
      request: {
        package: PACKAGES.harbour,
        version: harbour.version,
        manifestHash: harbour.hash,
        consumer: "decisions",
        source: "harbour.notes",
        account: "work",
        limit: 10,
      },
    })
    assert.equal(okRead.ok, true, okRead.ok ? "" : okRead.message)
    assert.ok(okRead.ok)
    const body = okRead.output as { readonly offered: boolean; readonly ok: boolean; readonly value?: { readonly events?: readonly unknown[] } }
    assert.equal(body.offered, true)
    assert.equal(body.ok, true)
    assert.ok(Array.isArray(body.value?.events))

    // Wrong consumer, wrong account and widened scope are refused.
    for (const [label, request] of [
      ["other consumer", { package: PACKAGES.harbour, version: harbour.version, manifestHash: harbour.hash, consumer: "other-app", source: "harbour.notes", account: "work", limit: 10 }],
      ["other account", { package: PACKAGES.harbour, version: harbour.version, manifestHash: harbour.hash, consumer: "decisions", source: "harbour.notes", account: "personal", limit: 10 }],
      ["widened scope", { package: PACKAGES.harbour, version: harbour.version, manifestHash: harbour.hash, consumer: "decisions", source: "harbour.notes", account: "work", scope: { spaces: ["space-operations"] }, limit: 10 }],
    ] as const) {
      const denied = await harness.call("broker_read", { request })
      assert.equal(denied.ok, true, `${label}: BrokerAnswer envelope`)
      assert.ok(denied.ok)
      const answer = denied.output as { readonly offered: boolean; readonly ok: boolean; readonly code?: string }
      assert.deepEqual([answer.offered, answer.ok, answer.code], [true, false, "PERMISSION_DENIED"], label)
    }

    // Preview works with options.grants and commit works after asking the person.
    const preview = await harness.call("broker_act", {
      request: {
        package: PACKAGES.brass,
        version: brass.version,
        manifestHash: brass.hash,
        consumer: "test-app",
        action: "brass.note",
        input: { text: "Plain OpenCode note" },
      },
    })
    assert.equal(preview.ok, true, preview.ok ? "" : preview.message)
    assert.ok(preview.ok)
    const planId = (preview.output as { readonly preview: { readonly planId: string } }).preview.planId
    assert.ok(planId.length > 0)

    const now = Math.floor(Date.now() / 1000)
    const grant = signGrant({
      key: privateKey,
      kid: KID,
      audience: PACKAGES.brass,
      consumer: "test-app",
      capability: "brass.save_note",
      account: "default",
      scope: {},
      act: "brass.note",
      input: { planId },
      manifest: brass.hash,
      iat: now,
      exp: now + 60,
      jti: randomUUID(),
      cfm: true,
    })

    const commit = await harness.call(
      "broker_act_commit",
      {
        request: {
          package: PACKAGES.brass,
          version: brass.version,
          manifestHash: brass.hash,
          consumer: "test-app",
          action: "brass.note",
          planId,
          grant,
        },
      },
      { answerAsk: true },
    )
    assert.equal(commit.ok, true, commit.ok ? "" : commit.message)
  } finally {
    await harness.close()
  }
})
