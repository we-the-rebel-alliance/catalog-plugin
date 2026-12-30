/**
 * The packed broker on the real OpenCode 2.6.7 host, over the real RPC door.
 *
 * `npm pack --ignore-scripts` produces the release tarball. The test extracts it into a disposable directory and loads
 * the packed `dist/index.js` as the catalogue, with the actual Slate package (whose manifest declares
 * `accounts.dynamicProfile`) installed in the host's cache. It proves the packed catalogue discovers Slate with its
 * version, account aliases and action ID, previews and commits the action for the selected alias, and that the older
 * strict reader run over the same actual host inventory still lists the other compatible installed packages while
 * visibly refusing Slate's dynamic account declaration.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { generateKeyPairSync, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { signGrant } from "@we-the-rebel-alliance/plugin-contract/grant"
import { listInstalledPlugins as listInstalledPluginsWithOlderReader } from "plugin-contract-older-reader/catalog"
import { HOST_PRINCIPAL_ID, HOST_TENANT_ID, PACKAGES, startHost, type Harness } from "./harness.ts"

const root = fileURLToPath(new URL("../..", import.meta.url))
const KID = "host_packed_lane"
const CONSUMER = "packed-test"
const keys = generateKeyPairSync("ed25519")
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString()

function grantFor(input: { readonly planId: string; readonly manifest: string }): string {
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
    jti: randomUUID(),
    cfm: true,
  })
}

async function counts(harness: Harness): Promise<{ readonly plans: number; readonly commits: number; readonly writes: readonly string[] }> {
  const answer = await harness.callPlugin("slate", "read_count", {})
  assert.equal(answer.ok, true, answer.ok ? "" : answer.message)
  assert.ok(answer.ok)
  return answer.output as { readonly plans: number; readonly commits: number; readonly writes: readonly string[] }
}

test("the packed broker lists Slate with dynamic accounts, dispatches its action, and the older reader visibly refuses it on the same installation", async () => {
  const work = mkdtempSync(join(tmpdir(), "catalog-packed-host-"))
  const prepared = join(work, "prepared")
  let harness: Harness | undefined
  try {
    mkdirSync(prepared, { recursive: true })
    const packed = execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", work], {
      cwd: root,
      encoding: "utf8",
    })
    const info = (JSON.parse(packed) as { readonly filename?: unknown; readonly files?: readonly { readonly path?: unknown }[] }[])[0]
    const filename = info?.filename
    assert.equal(typeof filename, "string", "npm pack names its tarball")
    assert.ok((info?.files ?? []).some((file) => file.path === "dist/index.js"), "the tarball carries the built bundle")
    execFileSync("tar", ["-xzf", join(work, filename as string), "-C", prepared])
    const packedIndex = join(prepared, "package", "dist", "index.js")
    assert.equal(existsSync(packedIndex), true, "the extracted tarball carries dist/index.js")
    assert.notEqual(packedIndex, join(root, "dist", "index.js"), "the host loads the extracted packed bundle, not checkout dist")
    // The tarball carries no node_modules; the host supplies its public @opencode/plugin runtime package.
    mkdirSync(join(prepared, "package", "node_modules"), { recursive: true })
    symlinkSync(join(root, "node_modules", "@opencode"), join(prepared, "package", "node_modules", "@opencode"), "dir")

    harness = await startHost({
      grant: { kid: KID, publicKey },
      catalogBundle: packedIndex,
      grants: ({ slate }) => [
        {
          consumer: CONSUMER,
          principal: HOST_PRINCIPAL_ID,
          tenant: HOST_TENANT_ID,
          action: "slate.note",
          account: "work",
          manifestHash: slate.hash,
        },
      ],
    })

    const listed = await harness.call("list", {})
    assert.equal(listed.ok, true, listed.ok ? "" : listed.message)
    assert.ok(listed.ok)
    const plugins = (listed.output as {
      readonly plugins: readonly {
        readonly package: string
        readonly version: string
        readonly hash: string
        readonly manifest: {
          readonly accounts?: { readonly dynamicProfile?: unknown }
          readonly actions: readonly { readonly id: string }[]
        }
        readonly status: { readonly ok: boolean; readonly status?: { readonly state?: string; readonly accounts?: readonly { readonly alias: string }[] } }
      }[]
      readonly problems: readonly unknown[]
    }).plugins
    assert.deepEqual((listed.output as { readonly problems: readonly unknown[] }).problems, [])
    const slate = plugins.find((plugin) => plugin.package === PACKAGES.slate)
    assert.ok(slate !== undefined, "the packed catalogue lists the installed dynamic-account package")
    assert.equal(slate.version, "1.2.3")
    assert.equal(slate.status.ok, true)
    assert.equal(slate.status.status?.state, "ready")
    assert.deepEqual(slate.manifest.accounts?.dynamicProfile, {
      type: "object",
      additionalProperties: false,
      properties: {
        mode: {
          type: "string",
          enum: ["interactive", "broker"],
          default: "interactive",
          description: "interactive signs in through OpenCode and holds the OAuth grant; broker fetches short-lived tokens from the host connector-token broker.",
        },
        access: {
          type: "string",
          enum: ["read", "write"],
          default: "read",
          description: "Access level for the added account, bounded by the first configured account.",
        },
        scopes: {
          type: "array",
          maxItems: 64,
          items: { type: "string", minLength: 1, maxLength: 256 },
          description: "Optional subset of scopes allowed on the first configured account.",
        },
      },
    })
    assert.ok(slate.manifest.actions.some((action) => action.id === "slate.note"), "the action ID is listed")
    assert.deepEqual(
      slate.status.status?.accounts?.map((account) => account.alias),
      ["work", "personal"],
      "both installed account aliases are listed",
    )

    const base = {
      package: PACKAGES.slate,
      version: slate.version,
      manifestHash: slate.hash,
      consumer: CONSUMER,
      action: "slate.note",
      account: "work",
    }
    const preview = await harness.call("broker_act", { request: { ...base, input: { text: "packed broker" } } })
    assert.equal(preview.ok, true, preview.ok ? "" : preview.message)
    assert.ok(preview.ok)
    const body = preview.output as {
      readonly phase: string
      readonly preview: { readonly planId: string; readonly method: string; readonly output: { readonly text: string; readonly account: string } }
    }
    assert.equal(body.phase, "preview")
    assert.equal(body.preview.method, "save_note")
    assert.deepEqual(body.preview.output, { text: "packed broker", account: "work" })
    const committed = await harness.call(
      "broker_act_commit",
      { request: { ...base, planId: body.preview.planId, grant: grantFor({ planId: body.preview.planId, manifest: slate.hash }) } },
      { answerAsk: true },
    )
    assert.equal(committed.ok, true, committed.ok ? "" : committed.message)
    assert.ok(committed.ok)
    assert.deepEqual(
      (committed.output as { readonly result: { readonly output: { readonly text: string; readonly account: string } } }).result.output,
      { text: "packed broker", account: "work" },
    )
    assert.deepEqual(await counts(harness), { plans: 1, commits: 1, writes: ["work:packed broker"] })

    // The same actual host inventory through the original older strict reader from the verified package.
    const olderVersion = (JSON.parse(readFileSync(join(root, "node_modules", "plugin-contract-older-reader", "package.json"), "utf8")) as { readonly version: string }).version
    assert.equal(olderVersion, "0.0.0-beta.10")
    const older = await listInstalledPluginsWithOlderReader(harness.context as never)
    const olderPackages = older.plugins.map((plugin) => plugin.package).sort()
    assert.deepEqual(
      olderPackages,
      [PACKAGES.brass, PACKAGES.glyph, PACKAGES.harbour, PACKAGES.trellis].sort(),
      "matching control: the older reader still lists the other four compatible installed packages",
    )
    assert.equal(older.problems.length, 1, "the older reader reports exactly the dynamic-account package")
    assert.equal(older.problems[0]?.target, PACKAGES.slate)
    assert.match(
      older.problems[0]?.problems[0] ?? "",
      /slate-plugin 1\.2\.3: capabilities\.accounts\.dynamicProfile: is not a key the manifest defines/,
      "the incompatibility is visible in the older reader's problems",
    )
  } finally {
    await harness?.close()
    rmSync(work, { recursive: true, force: true })
  }
})
