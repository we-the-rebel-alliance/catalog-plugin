/**
 * The repository matches the organisation's template baseline: its metadata, the lint gate, its MkDocs name, the
 * organisation defaults it does not copy, and the contract links its agent guide points at.
 */
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const read = (path: string): string => readFileSync(join(root, path), "utf8")

/** The package fields this test reads. */
interface Package {
  readonly private?: boolean
  readonly description?: string
  readonly scripts?: Readonly<Record<string, string>>
  readonly devDependencies?: Readonly<Record<string, string>>
}

test("package.json is private, with a house-style description and the lint gate", () => {
  const data = JSON.parse(read("package.json")) as Package
  assert.equal(data.private, true, "no org package is published to npm")
  const description = data.description ?? ""
  assert.ok(description.length > 0, "package.json names a description")
  assert.ok(description.length <= 120, `the description is ${description.length} characters, more than 120`)
  assert.doesNotMatch(description, /[.!?]$/, "the description does not end with a full stop")
  assert.equal(data.scripts?.lint, "biome check .", "npm run lint is the lint gate")
  assert.equal(data.devDependencies?.["@biomejs/biome"], "2.6.9", "biome is pinned as the template pins it")
  assert.ok(existsSync(join(root, "biome.json")), "biome.json holds the lint rules")
})

test("the organisation defaults are not copied here", () => {
  for (const path of [".github/ISSUE_TEMPLATE/bug.yml", ".github/ISSUE_TEMPLATE/feature.yml", ".github/PULL_REQUEST_TEMPLATE.md", "SECURITY.md"]) {
    assert.equal(existsSync(join(root, path)), false, `${path} lives once in we-the-rebel-alliance/.github`)
  }
})

test("mkdocs names the repository as the template does", () => {
  const config = parse(read("mkdocs.yml"), { logLevel: "error" }) as { readonly repo_name?: string }
  assert.equal(config.repo_name, "catalog-plugin")
})

test("the agent guide points at the contract's reference pages", () => {
  const guide = read("AGENTS.md")
  assert.ok(guide.includes("plugin-contract/blob/master/docs/reference/plugin-standard.md"), "the standard link is live")
  assert.ok(guide.includes("plugin-contract/blob/master/docs/reference/contract.md"), "the contract link is live")
  assert.equal(guide.includes("plugin-contract/blob/master/docs/plugin-standard.md"), false, "the old standard link is gone")
  assert.equal(guide.includes("plugin-contract/blob/master/docs/contract.md"), false, "the old contract link is gone")
})

test("CODEOWNERS keeps the template's teams", () => {
  const owners = read(".github/CODEOWNERS")
  for (const rule of [
    "*                         @we-the-rebel-alliance/plugin-maintainers",
    "/package.json             @we-the-rebel-alliance/contract-maintainers",
    "/AGENTS.md                @we-the-rebel-alliance/contract-maintainers",
    "/docs/                    @we-the-rebel-alliance/contract-maintainers",
  ]) {
    assert.ok(owners.includes(rule), `CODEOWNERS keeps \`${rule}\``)
  }
})
