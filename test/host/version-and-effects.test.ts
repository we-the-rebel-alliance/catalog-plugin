/**
 * Installed reader compatibility, broker version checks and counted effects on the built catalogue.
 *
 * The target is the synthetic Slate plugin, a compatible installed package whose manifest carries the dynamic account
 * profile declaration and one optional-account action with a counted synthetic write log. These tests prove:
 *
 * - the catalogue discovers the package by its actual name, version, account aliases and action id;
 * - a different requested version refuses at `broker_act` and `broker_act_commit`, and changing the installed version
 *   between a preview and its commit refuses before the target commit method runs;
 * - on matching versions, a declined permission ask, an approved commit and a replayed grant cause zero, one and no
 *   additional target effects.
 */
import assert from "node:assert/strict"
import { generateKeyPairSync, randomUUID } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { signGrant } from "@we-the-rebel-alliance/plugin-contract/grant"
import { HOST_PRINCIPAL_ID, HOST_TENANT_ID, PACKAGES, startHost, type Harness } from "./harness.ts"

const KID = "host_slate_lane"
const CONSUMER = "slate-test"
const keys = generateKeyPairSync("ed25519")
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString()

interface ListedPlugin {
  readonly package: string
  readonly version: string
  readonly hash: string
  readonly manifest: {
    readonly accounts?: { readonly dynamicProfile?: unknown }
    readonly actions: readonly { readonly id: string }[]
  }
  readonly status: { readonly ok: boolean; readonly status?: { readonly state?: string; readonly accounts?: readonly { readonly alias: string; readonly state: string }[] } }
}

/** The Slate listing entry, from the catalogue's own answer. */
async function slateOf(harness: Harness): Promise<ListedPlugin> {
  const listing = await harness.call("list", {})
  assert.equal(listing.ok, true, listing.ok ? "" : listing.message)
  assert.ok(listing.ok)
  const plugin = (listing.output as { readonly plugins: readonly ListedPlugin[] }).plugins.find(
    (entry) => entry.package === PACKAGES.slate,
  )
  assert.ok(plugin !== undefined, "Slate is installed")
  return plugin
}

/** The counted synthetic provider state through Slate's own read method. */
async function counts(harness: Harness): Promise<{ readonly plans: number; readonly commits: number; readonly writes: readonly string[] }> {
  const answer = await harness.callPlugin("slate", "read_count", {})
  assert.equal(answer.ok, true, answer.ok ? "" : answer.message)
  assert.ok(answer.ok)
  return answer.output as { readonly plans: number; readonly commits: number; readonly writes: readonly string[] }
}

/** A target grant signed the way an app's host signs one, after the person confirmed. */
function grantFor(input: { readonly planId: string; readonly manifest: string; readonly jti?: string }): string {
  const now = Math.floor(Date.now() / 1000)
  return signGrant({
    key: privateKey,
    kid: KID,
    audience: PACKAGES.slate,
    consumer: CONSUMER,
    capability: "slate.save_note",
    account: "work",
    scope: {},
    act: "slate.note",
    input: { planId: input.planId },
    manifest: input.manifest,
    iat: now,
    exp: now + 60,
    jti: input.jti ?? randomUUID(),
    cfm: true,
  })
}

function slateGrants(hash: string) {
  return [
    {
      consumer: CONSUMER,
      principal: HOST_PRINCIPAL_ID,
      tenant: HOST_TENANT_ID,
      action: "slate.note",
      account: "work",
      manifestHash: hash,
    },
  ]
}

test("the built catalogue discovers a dynamic-account package and brokers its action for the selected account", async () => {
  const harness = await startHost({
    grant: { kid: KID, publicKey },
    grants: ({ slate }) => slateGrants(slate.hash),
  })
  try {
    const slate = await slateOf(harness)
    assert.equal(slate.version, "1.2.3")
    assert.equal(slate.status.ok, true)
    assert.equal(slate.status.status?.state, "ready")
    const dynamicProfile = slate.manifest.accounts?.dynamicProfile as { readonly properties?: { readonly mode?: { readonly enum?: readonly string[] } } } | undefined
    assert.deepEqual(dynamicProfile?.properties?.mode?.enum, ["interactive", "broker"])
    assert.deepEqual(
      slate.status.status?.accounts?.map((account) => [account.alias, account.state]),
      [
        ["work", "ready"],
        ["personal", "ready"],
      ],
    )
    assert.ok(slate.manifest.actions.some((action) => action.id === "slate.note"))
    const base = {
      package: PACKAGES.slate,
      version: slate.version,
      manifestHash: slate.hash,
      consumer: CONSUMER,
      action: "slate.note",
    }

    const preview = await harness.call("broker_act", {
      request: { ...base, account: "work", input: { text: "Hello Slate" } },
    })
    assert.equal(preview.ok, true, preview.ok ? "" : preview.message)
    assert.ok(preview.ok)
    const body = preview.output as {
      readonly phase: string
      readonly preview: {
        readonly planId: string
        readonly method: string
        readonly account?: string
        readonly output: { readonly text: string; readonly account: string }
      }
    }
    assert.equal(body.phase, "preview")
    assert.equal(body.preview.method, "save_note")
    assert.deepEqual(body.preview.output, { text: "Hello Slate", account: "work" })
    assert.deepEqual(await counts(harness), { plans: 1, commits: 0, writes: [] })

    const committed = await harness.call(
      "broker_act_commit",
      { request: { ...base, account: "work", planId: body.preview.planId, grant: grantFor({ planId: body.preview.planId, manifest: slate.hash }) } },
      { answerAsk: true },
    )
    assert.equal(committed.ok, true, committed.ok ? "" : committed.message)
    assert.ok(committed.ok)
    const result = committed.output as { readonly result: { readonly output: { readonly text: string; readonly account: string } } }
    assert.deepEqual(result.result.output, { text: "Hello Slate", account: "work" })
    assert.deepEqual(await counts(harness), { plans: 1, commits: 1, writes: ["work:Hello Slate"] })
  } finally {
    await harness.close()
  }
})

test("a different version at broker_act and a changed installed version before broker_act_commit both refuse before target dispatch", async () => {
  const harness = await startHost({
    grant: { kid: KID, publicKey },
    grants: ({ slate }) => slateGrants(slate.hash),
  })
  try {
    const slate = await slateOf(harness)
    assert.equal(slate.version, "1.2.3")
    const base = {
      package: PACKAGES.slate,
      version: slate.version,
      manifestHash: slate.hash,
      consumer: CONSUMER,
      action: "slate.note",
      account: "work",
    }

    const wrongPreview = await harness.call("broker_act", {
      request: { ...base, version: "9.9.9", input: { text: "wrong preview version" } },
    })
    assert.equal(wrongPreview.ok, false)
    assert.ok(!wrongPreview.ok)
    assert.equal(wrongPreview.code, "PERMISSION_DENIED", wrongPreview.message)
    assert.match(wrongPreview.message, /installed at 1\.2\.3, not 9\.9\.9/)
    assert.deepEqual(await counts(harness), { plans: 0, commits: 0, writes: [] })

    const preview = await harness.call("broker_act", {
      request: { ...base, input: { text: "stale commit version" } },
    })
    assert.equal(preview.ok, true, preview.ok ? "" : preview.message)
    assert.ok(preview.ok)
    const planId = (preview.output as { readonly preview: { readonly planId: string } }).preview.planId
    assert.deepEqual(await counts(harness), { plans: 1, commits: 0, writes: [] })

    const wrongCommit = await harness.call(
      "broker_act_commit",
      { request: { ...base, version: "9.9.9", planId, grant: grantFor({ planId, manifest: slate.hash }) } },
      { answerAsk: true },
    )
    assert.equal(wrongCommit.ok, false)
    assert.ok(!wrongCommit.ok)
    assert.equal(wrongCommit.code, "PERMISSION_DENIED", wrongCommit.message)
    assert.match(wrongCommit.message, /installed at 1\.2\.3, not 9\.9\.9/)
    assert.deepEqual(await counts(harness), { plans: 1, commits: 0, writes: [] })

    const packagePath = join(harness.cache, "opencode", "npm", `${PACKAGES.slate}@latest`, "1", "node_modules", PACKAGES.slate, "package.json")
    const original = readFileSync(packagePath, "utf8")
    try {
      const pkg = JSON.parse(original) as { version: string }
      pkg.version = "1.2.4"
      writeFileSync(packagePath, JSON.stringify(pkg, null, 2))
      const stale = await harness.call(
        "broker_act_commit",
        { request: { ...base, planId, grant: grantFor({ planId, manifest: slate.hash }) } },
        { answerAsk: true },
      )
      assert.equal(stale.ok, false, "a commit after the installed version changed is refused")
      assert.ok(!stale.ok)
      assert.ok(stale.code === "UNAVAILABLE" || stale.code === "PERMISSION_DENIED", stale.code)
      assert.match(stale.message, /not installed|installed at|manifest|read the installed/i)
    } finally {
      writeFileSync(packagePath, original)
    }
    assert.deepEqual(await counts(harness), { plans: 1, commits: 0, writes: [] })
  } finally {
    await harness.close()
  }
})

test("on matching versions a declined ask, an approved commit and a replayed grant cause zero, one and no additional effects", async () => {
  const harness = await startHost({
    grant: { kid: KID, publicKey },
    catalogOptions: { access: "ask-changes" },
    grants: ({ slate }) => slateGrants(slate.hash),
  })
  try {
    const slate = await slateOf(harness)
    assert.equal(slate.version, "1.2.3")
    const base = {
      package: PACKAGES.slate,
      version: slate.version,
      manifestHash: slate.hash,
      consumer: CONSUMER,
      action: "slate.note",
      account: "work",
    }
    const preview = async (text: string): Promise<string> => {
      const answer = await harness.call("broker_act", { request: { ...base, input: { text } } })
      assert.equal(answer.ok, true, answer.ok ? "" : answer.message)
      assert.ok(answer.ok)
      return (answer.output as { readonly preview: { readonly planId: string } }).preview.planId
    }

    // Decline: the person rejects the permission ask, so the target commit method never runs.
    const declinedPlan = await preview("declined")
    const declined = await harness.call(
      "broker_act_commit",
      { request: { ...base, planId: declinedPlan, grant: grantFor({ planId: declinedPlan, manifest: slate.hash }) } },
      { answerAsk: "reject" },
    )
    assert.equal(declined.ok, false, "a rejected permission ask refuses the commit")
    assert.deepEqual(await counts(harness), { plans: 1, commits: 0, writes: [] })

    // Approval: the person accepts once and the target records exactly one effect.
    const jti = randomUUID()
    const approvedPlan = await preview("approved")
    const approved = await harness.call(
      "broker_act_commit",
      { request: { ...base, planId: approvedPlan, grant: grantFor({ planId: approvedPlan, manifest: slate.hash, jti }) } },
      { answerAsk: "once" },
    )
    assert.equal(approved.ok, true, approved.ok ? "" : approved.message)
    assert.ok(approved.ok)
    assert.deepEqual(
      (approved.output as { readonly result: { readonly output: { readonly text: string; readonly account: string } } }).result.output,
      { text: "approved", account: "work" },
    )
    assert.deepEqual(await counts(harness), { plans: 2, commits: 1, writes: ["work:approved"] })

    // Replay: the same spent grant jti on a new plan is refused with no additional effect.
    const replayedPlan = await preview("replayed")
    const replayed = await harness.call(
      "broker_act_commit",
      { request: { ...base, planId: replayedPlan, grant: grantFor({ planId: replayedPlan, manifest: slate.hash, jti }) } },
      { answerAsk: "once" },
    )
    assert.equal(replayed.ok, false, "a replayed grant is refused")
    assert.ok(!replayed.ok)
    assert.equal(replayed.code, "GRANT_INVALID", replayed.message)
    assert.match(replayed.message, /already|replay|used|grant/i)
    assert.deepEqual(await counts(harness), { plans: 3, commits: 1, writes: ["work:approved"] })
  } finally {
    await harness.close()
  }
})
