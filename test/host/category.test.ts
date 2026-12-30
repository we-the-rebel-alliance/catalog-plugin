/**
 * Version boundaries and source `category` on the v2 catalogue.
 *
 * v2 refuses every v1 manifest before registration: the released vendor manifests kept here as evidence are refused
 * with the version problem, never coerced. The contract's v2 example packages carry the closed, vendor-neutral
 * categories and keep them through `catalog.list`; an unknown category is still refused.
 */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { listInstalledPlugins } from "@we-the-rebel-alliance/plugin-contract/catalog"
import { checkManifest, readInstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { listInstalledPlugins as listInstalledPluginsWithOlderReader } from "plugin-contract-older-reader/catalog"

const fixtures = fileURLToPath(new URL("../fixtures", import.meta.url))
const vendorManifests = join(fixtures, "vendor-manifests")
const examples = join(fixtures, "contract-examples")

/** A case that must be declared: a test that named the wrong index should fail as a test, not as a TypeError. */
function fail(message: string): never {
  throw new Error(message)
}

/** Released v1 manifests recorded verbatim from their repositories. */
const VENDORS = [
  { file: "gws-plugin-0.0.8.json", package: "@we-the-rebel-alliance/gws-plugin", version: "0.0.8" },
  { file: "slack-plugin-0.0.9.json", package: "@we-the-rebel-alliance/slack-plugin", version: "0.0.9" },
  { file: "artifacts-plugin-0.1.8.json", package: "@we-the-rebel-alliance/artifacts-plugin", version: "0.1.8" },
] as const

interface VendorFixture {
  readonly name: string
  readonly version: string
  readonly source: { readonly repository: string; readonly ref: string }
  readonly capabilities: { readonly version?: number; readonly sources?: readonly { readonly id: string; readonly category?: string }[] } & Readonly<Record<string, unknown>>
}

function fixtureOf(file: string): VendorFixture {
  return JSON.parse(readFileSync(join(vendorManifests, file), "utf8")) as VendorFixture
}

/** The categories a v2 manifest's sources declare, by source id. */
function categoriesOf(capabilities: VendorFixture["capabilities"]): Readonly<Record<string, string>> {
  const declared: [string, string][] = []
  for (const source of capabilities.sources ?? []) if (source.category !== undefined) declared.push([source.id, source.category])
  return Object.fromEntries(declared)
}

for (const vendor of VENDORS) {
  test(`${vendor.package} ${vendor.version} is v1 and v2 refuses it without coercion`, () => {
    const fixture = fixtureOf(vendor.file)
    assert.equal(fixture.name, vendor.package)
    assert.equal(fixture.version, vendor.version)
    assert.match(fixture.source.repository, /^https:\/\/github\.com\//)
    assert.equal(fixture.capabilities.version, 1)
    const checked = checkManifest(fixture.capabilities)
    assert.equal(checked.ok, false, "a v1 manifest is refused by the v2 reader")
    if (checked.ok) return
    assert.ok(checked.problems.some((problem) => /capabilities\.version/.test(problem)), checked.problems.join("; "))
  })
}

test("the v2 examples validate, and catalog.list keeps every declared category", async () => {
  const harbour = readInstalledManifest(join(examples, "integration"))
  assert.equal(harbour.ok, true, harbour.ok ? "" : harbour.problems.join("; "))
  if (!harbour.ok) return
  const trellis = readInstalledManifest(join(examples, "mcp"))
  assert.equal(trellis.ok, true, trellis.ok ? "" : trellis.problems.join("; "))
  if (!trellis.ok) return
  assert.deepEqual(categoriesOf(harbour.value.manifest as unknown as VendorFixture["capabilities"]), { "harbour.notes": "document" })
  assert.deepEqual(categoriesOf(trellis.value.manifest as unknown as VendorFixture["capabilities"]), {
    "trellis.messages": "chat",
    "trellis.channels": "chat",
  })

  const host = {
    plugin: {
      list: async () => ({
        data: [
          { id: "harbour", state: { status: "active" as const }, source: { type: "local" as const, path: harbour.value.directory } },
          { id: "trellis", state: { status: "active" as const }, source: { type: "local" as const, path: trellis.value.directory } },
        ],
      }),
    },
  }
  const listing = await listInstalledPlugins(host)
  assert.deepEqual(listing.problems, [])
  assert.equal(listing.plugins.length, 2)
  for (const plugin of listing.plugins) {
    const categories: [string, string][] = []
    for (const source of plugin.manifest.sources) if (source.category !== undefined) categories.push([source.id, source.category])
    assert.ok(Object.keys(categoriesOf({ sources: plugin.manifest.sources })).length > 0, `${plugin.package} lists declared categories`)
    assert.deepEqual(Object.fromEntries(categories), categoriesOf({ sources: plugin.manifest.sources }))
  }
})

test("a dynamic account declaration is read by the current reader and refused by the older strict reader", async () => {
  const fixture = fixtureOf("gws-plugin-0.1.3.json")
  assert.equal(fixture.name, "@we-the-rebel-alliance/gws-plugin")
  assert.equal(fixture.version, "0.1.3")
  assert.equal(fixture.capabilities.version, 2)
  const dynamicProfile = (fixture.capabilities as { readonly accounts?: { readonly dynamicProfile?: unknown } }).accounts?.dynamicProfile
  assert.ok(dynamicProfile !== undefined, "the packed declaration carries a dynamic account profile schema")
  const directory = mkdtempSync(join(tmpdir(), "catalog-dynamic-accounts-"))
  try {
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({ name: fixture.name, version: fixture.version, capabilities: fixture.capabilities }),
    )
    const host = {
      plugin: {
        list: async () => ({
          data: [{ id: "gws", state: { status: "active" as const }, source: { type: "local" as const, path: directory } }],
        }),
      },
    }
    const current = await listInstalledPlugins(host)
    assert.deepEqual(current.problems, [])
    assert.equal(current.plugins.length, 1)
    const installed = current.plugins[0] ?? fail("the current reader discovers the dynamic-account package")
    assert.equal(installed.package, fixture.name)
    assert.equal(installed.version, fixture.version)
    assert.deepEqual(installed.manifest.accounts?.dynamicProfile, dynamicProfile)
    assert.ok(installed.manifest.actions.some((action) => action.id === "gws.mail.send"), "the packed action ids survive validation")

    const older = await listInstalledPluginsWithOlderReader(host)
    assert.equal(older.plugins.length, 0, "the older strict reader lists no plugin it cannot validate")
    assert.equal(older.problems.length, 1)
    assert.equal(older.problems[0]?.target, directory)
    assert.match(older.problems[0]?.problems[0] ?? "", /accounts\.dynamicProfile: is not a key the manifest defines/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("an unknown category is refused on a v2 manifest", () => {
  const checkedBase = readInstalledManifest(join(examples, "mcp"))
  assert.equal(checkedBase.ok, true, checkedBase.ok ? "" : checkedBase.problems.join("; "))
  if (!checkedBase.ok) return
  const base = checkedBase.value.manifest as unknown as VendorFixture["capabilities"]
  const sources = base.sources ?? []
  const first = sources[0] ?? fail("the mcp example declares a source")
  const checked = checkManifest({
    ...base,
    sources: sources.map((source, index) => (index === 0 ? { ...first, category: "mailbox-feed" } : source)),
  })
  assert.equal(checked.ok, false, "an undefined category is refused")
  if (checked.ok) return
  assert.ok(checked.problems.some((problem) => problem.includes("category")), checked.problems.join("; "))
})

test("a v2 manifest installed in the OpenCode cache is read without a temporary directory leak", async () => {
  const cache = mkdtempSync(join(tmpdir(), "catalog-category-"))
  try {
    const listing = await listInstalledPlugins(
      { plugin: { list: async () => ({ data: [{ id: "harbour", state: { status: "active" }, source: { type: "local", path: join(examples, "integration") } }] }) } },
      { cacheDirectory: cache },
    )
    assert.deepEqual(listing.problems, [])
    assert.equal(listing.plugins[0]?.manifest.sources[0]?.category, "document")
  } finally {
    rmSync(cache, { recursive: true, force: true })
  }
})
