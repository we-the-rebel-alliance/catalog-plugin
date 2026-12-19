/**
 * Source `category`, on the real host: every released manifest that carries one is accepted and keeps it.
 *
 * `plugin-contract` v0.9.0 added an optional `category` to a source (§7, #199), one of a closed, vendor-neutral set
 * such as `email`, `calendar`, `chat` or `document`. The manifest schema is strict, so a contract older than v0.8.0
 * refuses the key outright: with v0.6.0 pinned, `catalog.list` reported every source that declares `category` as a
 * problem and dropped it from the listing, which is how a Sources UI lost its mail, calendar, chat and file sources.
 *
 * The manifests here are the real released packages, copied from the repositories that publish them, not hand-written:
 * a fixture that guessed the shape could pass while the installed plugin still failed. Each is written into a real
 * OpenCode cache generation and read back through the contract's own `listInstalledPlugins`, which is the function
 * `catalog.list` calls, so one test covers the pin, the schema, the fixtures and the listing.
 *
 * Reverting the pin to v0.6.0 fails every assertion in this file.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { listInstalledPlugins } from "@we-the-rebel-alliance/plugin-contract/catalog"
import { checkManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"

const fixtures = fileURLToPath(new URL("../fixtures/vendor-manifests", import.meta.url))

/** A case that must be declared: a test that named the wrong index should fail as a test, not as a TypeError. */
function fail(message: string): never {
  throw new Error(message)
}

/**
 * One released manifest and the categories it declares, by source id. The expectations are written out here rather
 * than read from the fixture, so a fixture replaced with a manifest that dropped its categories fails instead of
 * agreeing with itself.
 */
interface VendorCase {
  readonly file: string
  readonly package: string
  readonly version: string
  readonly categories: Readonly<Record<string, string>>
}

const VENDORS: readonly VendorCase[] = [
  {
    file: "gws-plugin-0.0.8.json",
    package: "@we-the-rebel-alliance/gws-plugin",
    version: "0.0.8",
    categories: {
      "gws.gmail": "email",
      "gws.gmail.attention": "email",
      "gws.calendar": "calendar",
      "gws.calendar.today": "calendar",
      "gws.image": "file",
    },
  },
  {
    file: "slack-plugin-0.0.9.json",
    package: "@we-the-rebel-alliance/slack-plugin",
    version: "0.0.9",
    categories: { "slack.workspace": "chat", "slack.mentions": "chat", "slack.direct": "chat" },
  },
  {
    file: "artifacts-plugin-0.1.8.json",
    package: "@we-the-rebel-alliance/artifacts-plugin",
    version: "0.1.8",
    categories: {},
  },
]

/** A released manifest as its repository publishes it, with where it came from recorded beside it. */
interface VendorFixture {
  readonly name: string
  readonly version: string
  readonly source: { readonly repository: string; readonly ref: string }
  readonly capabilities: { readonly sources?: readonly { readonly id: string; readonly category?: string }[] } & Readonly<Record<string, unknown>>
}

/** One fixture, read, parsed and checked against the release it says it is. */
function fixtureOf(testCase: VendorCase): VendorFixture {
  const parsed = JSON.parse(readFileSync(join(fixtures, testCase.file), "utf8")) as VendorFixture
  assert.equal(parsed.name, testCase.package, `${testCase.file} names ${testCase.package}`)
  assert.equal(parsed.version, testCase.version, `${testCase.file} is version ${testCase.version}`)
  assert.match(parsed.source.repository, /^https:\/\/github\.com\//, `${testCase.file} names where it came from`)
  assert.ok(parsed.source.ref.length > 0, `${testCase.file} records the ref it was copied from`)
  return parsed
}

/** The categories a manifest's sources declare, by source id: only the declared ones, never `undefined`. */
function declaredCategoriesOf(capabilities: VendorFixture["capabilities"]): Readonly<Record<string, string>> {
  const declared: [string, string][] = []
  for (const source of capabilities.sources ?? []) if (source.category !== undefined) declared.push([source.id, source.category])
  return Object.fromEntries(declared)
}

/** Write one released package into a cache generation, the layout the host lists. */
function install(cache: string, testCase: VendorCase): void {
  const fixture = fixtureOf(testCase)
  const installed = join(cache, "npm", `${testCase.package}@latest`, "1", "node_modules", ...testCase.package.split("/"))
  mkdirSync(installed, { recursive: true })
  writeFileSync(join(installed, "package.json"), `${JSON.stringify({ name: fixture.name, version: fixture.version, capabilities: fixture.capabilities }, null, 2)}\n`)
  writeFileSync(join(installed, "index.js"), "export default { id: 'x', async setup() { return () => undefined } }\n")
}

for (const testCase of VENDORS) {
  test(`${testCase.package} ${testCase.version} validates, and every source keeps its declared category`, () => {
    const fixture = fixtureOf(testCase)
    const checked = checkManifest(fixture.capabilities)
    assert.equal(checked.ok, true, checked.ok ? "" : checked.problems.join("; "))
    if (!checked.ok) return
    const validated: [string, string][] = []
    for (const source of checked.value.sources) if (source.category !== undefined) validated.push([source.id, source.category])
    assert.deepEqual(Object.fromEntries(validated), testCase.categories, `${testCase.package} keeps every declared category`)
    assert.deepEqual(Object.keys(declaredCategoriesOf(fixture.capabilities)).sort(), Object.keys(testCase.categories).sort(), `${testCase.file} declares the categories this test names`)
  })
}

test("catalog.list accepts every vendor manifest and preserves its categories, with no problem reported", async () => {
  const cache = mkdtempSync(join(tmpdir(), "catalog-category-"))
  try {
    const entries = VENDORS.map((testCase) => {
      install(cache, testCase)
      return { id: testCase.package, state: { status: "active" as const }, source: { type: "package" as const, target: testCase.package, version: testCase.version } }
    })
    const host = { plugin: { list: async () => ({ data: entries }) } }
    const listing = await listInstalledPlugins(host, { cacheDirectory: cache })
    assert.deepEqual(listing.problems, [], "every vendor manifest is accepted")
    assert.equal(listing.plugins.length, VENDORS.length, "every vendor plugin is listed")
    for (const testCase of VENDORS) {
      const listed = listing.plugins.find((plugin) => plugin.package === testCase.package)
      assert.ok(listed, `${testCase.package} is listed`)
      const categories: [string, string][] = []
      for (const source of listed.manifest.sources) if (source.category !== undefined) categories.push([source.id, source.category])
      assert.deepEqual(Object.fromEntries(categories), testCase.categories, `${testCase.package} keeps its categories through the listing`)
    }
  } finally {
    rmSync(cache, { recursive: true, force: true })
  }
})

test("the artifacts document source, the shape a documents feed declares, validates and keeps its category", () => {
  // `artifacts-plugin` 0.1.8 declares no `documents` source yet; the feed is the one a Sources UI needs next, so its
  // declaration is checked against a real artifacts manifest rather than a hand-built one. The source adds only an id,
  // a category and a read, so a schema that stops accepting `document` shows up here.
  const base = fixtureOf(VENDORS[2] ?? fail("the artifacts case is declared"))
  const methods = base.capabilities.methods as Readonly<Record<string, unknown>>
  const checked = checkManifest({
    ...base.capabilities,
    methods: { ...methods, list_documents: { class: "read", accounts: "none" } },
    sources: [
      ...(base.capabilities.sources ?? []),
      { id: "artifacts.documents", kind: "snapshot", category: "document", output: "table", method: "list_documents", cost: { class: "free" } },
    ],
  })
  assert.equal(checked.ok, true, checked.ok ? "" : checked.problems.join("; "))
  if (!checked.ok) return
  assert.equal(checked.value.sources.find((source) => source.id === "artifacts.documents")?.category, "document", "the documents source keeps its category")
})

test("an unknown category is still refused, so the key is checked and not merely tolerated", () => {
  // This one passes on both pins by design. It is the control: it proves the `category` assertions above fail because
  // the key is accepted, not because this test file would fail whatever the contract did. Under v0.6.0 it passes for
  // the wrong reason, because every `category` is refused; under v0.8.0 it passes because the value is checked.
  const base = fixtureOf(VENDORS[1] ?? fail("the slack case is declared"))
  const sources = base.capabilities.sources ?? []
  const checked = checkManifest({
    ...base.capabilities,
    sources: sources.map((source, index) => (index === 0 ? { ...source, category: "mailbox-feed" } : source)),
  })
  assert.equal(checked.ok, false, "an undefined category is refused")
  if (checked.ok) return
  assert.ok(
    checked.problems.some((problem) => problem.includes("category")),
    `the refusal names the category: ${checked.problems.join("; ")}`,
  )
})
