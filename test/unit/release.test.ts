/**
 * One version, in every place a person reads it: `package.json`, the lockfile, each install line and the changelog.
 *
 * A release is prepared in one pull request (`docs/development/release.md`), and the tag is `v<package.json version>`,
 * so a page that still pins the last release installs it, and a changelog whose newest section is not that version
 * names a release no tag can carry. This test fails on a bump that missed one of them.
 */
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const read = (path: string): string => readFileSync(join(root, path), "utf8")

/** The version `package.json` names, which the lockfile, the pages and the changelog must agree on. */
const version = (JSON.parse(read("package.json")) as { readonly version?: string }).version ?? ""

/** The release tag for this version: v<version>. */
const tag = `v${version}`

/** Every markdown file under docs/, relative to the repository root. */
function docPages(dir = "docs"): string[] {
  const pages: string[] = []
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) pages.push(...docPages(path))
    else if (entry.name.endsWith(".md")) pages.push(path)
  }
  return pages.sort()
}

test("package.json names a release version, and both lockfile copies name the same one", () => {
  assert.match(version, /^\d+\.\d+\.\d+(?:-beta(?:\.\d+)?)?$/, "package.json names a version as x.y.z, 0.0.N-beta, or 0.0.N-beta.M")
  const lock = JSON.parse(read("package-lock.json")) as {
    readonly version?: string
    readonly packages?: Readonly<Record<string, { readonly version?: string }>>
  }
  assert.equal(lock.version, version, "package-lock.json names this package's version")
  assert.equal(lock.packages?.[""]?.version, version, "package-lock.json's root package names this version")
})

test("the README's install line pins this version", () => {
  assert.ok(
    read("README.md").includes(`opencode plugin add github:we-the-rebel-alliance/catalog-plugin#${tag}`),
    `the README installs #${tag}`,
  )
})

test("every install line in the README and the docs pins this version, and none pins another", () => {
  const pages = ["README.md", ...docPages()]
  const pinned = new Set<string>()
  for (const page of pages) {
    for (const match of read(page).matchAll(/catalog-plugin#((?:beta-)?v\d+\.\d+\.\d+(?:-beta(?:\.\d+)?)?)/g)) {
      pinned.add(page)
      assert.equal(match[1], tag, `${page} pins ${match[0]}, not #${tag}`)
    }
  }
  assert.ok(pinned.has("README.md"), "the README names the install spec this test reads")
  assert.ok([...pinned].some((page) => page.startsWith("docs/")), "the docs name the install spec this test reads")
})

test("the changelog's newest section is this version, dated", () => {
  const sections = [...read("CHANGELOG.md").matchAll(/^## (\d+\.\d+\.\d+(?:-beta(?:\.\d+)?)?) \((\d{4}-\d{2}-\d{2})\)$/gm)]
  assert.ok(sections.length >= 1, "the changelog has a section for the release")
  assert.equal(sections[0]?.[1], version, "the changelog's newest section is the version package.json names")
  assert.ok((sections[0]?.[2] ?? "") <= new Date().toISOString().slice(0, 10), "the newest section is not dated in the future")
  assert.equal(new Set(sections.map((section) => section[1])).size, sections.length, "no version has two sections")
})
