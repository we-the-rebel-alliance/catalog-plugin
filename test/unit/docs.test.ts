/** The repository reads clean: the README's sections, the docs site and the CI job that builds it. */
import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const read = (path: string): string => readFileSync(join(root, path), "utf8")

/** The text outside fenced code blocks, inline code and HTML comments, where headings and links count. */
function prose(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/~~~[\s\S]*?~~~/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/`[^`\n]*`/g, "")
}

/**
 * The prose with each link's target and each bare URL removed: an address and a heading anchor such as `#readme` are
 * identifiers, not a reference to an issue. The label stays, since it is what a person reads.
 */
function proseWithoutLinks(text: string): string {
  return prose(text)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s)>\]]+/g, " ")
}

/** Every markdown file under docs/, relative to the repository root. */
function docPages(dir = "docs"): string[] {
  const pages: string[] = []
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`
    // The typefaces' attributions are not site pages; they live beside the faces they pin.
    if (entry.isDirectory() && path !== "docs/fonts") pages.push(...docPages(path))
    else if (entry.isFile() && entry.name.endsWith(".md")) pages.push(path)
  }
  return pages.sort()
}

/** Every page a MkDocs nav names, at any depth. */
function navPages(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(navPages)
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(navPages)
  return []
}

/** One job of a GitHub Actions workflow, as much of it as these tests read. */
interface Job {
  readonly "runs-on"?: string
  readonly "if"?: string
  readonly needs?: string | readonly string[]
  readonly permissions?: Readonly<Record<string, string>>
  readonly uses?: string
  readonly with?: Readonly<Record<string, unknown>>
  readonly steps?: readonly { readonly run?: string; readonly uses?: string; readonly env?: Readonly<Record<string, string>> }[]
}

/** The parts of a workflow these tests read. */
interface Workflow {
  readonly on?: unknown
  readonly concurrency?: { readonly group?: string; readonly "cancel-in-progress"?: unknown }
  readonly jobs?: Readonly<Record<string, Job>>
}

test("the README has the standard's sections, in this order", () => {
  const readme = prose(read("README.md"))
  assert.equal(/^# (.+)$/m.exec(readme)?.[1], "Catalogue")
  const heads = [...readme.matchAll(/^## (.+)$/gm)].map((match) => (match[1] ?? "").trim().toLowerCase())
  let previous = -1
  for (const section of ["what it does", "contract", "highlights", "30-second start", "documentation", "development", "release", "licence"]) {
    const at = heads.indexOf(section)
    assert.notEqual(at, -1, `the README has a ## ${section} section`)
    assert.ok(at > previous, `## ${section} comes after the section before it`)
    previous = at
  }
})

test("the README states the contract, and the docs site says it in full", () => {
  const labels = ["For", "Not for", "Publishes", "Consumes", "Run by"]
  const readme = prose(read("README.md"))
  const contract = /^## Contract\s*\n([\s\S]*?)(?=^## )/m.exec(readme)?.[1] ?? ""
  assert.notEqual(contract, "", "the README has a ## Contract section")
  let previous = -1
  for (const label of labels) {
    assert.match(contract, new RegExp(`^- \\*\\*${label}:\\*\\* \\S`, "m"), `the contract's **${label}:** line says something`)
    const at = contract.indexOf(`**${label}:**`)
    assert.ok(at > previous, `**${label}:** follows the line before it`)
    previous = at
  }

  const page = read("docs/reference/contract.md")
  for (const label of labels) {
    const section = new RegExp(`^## ${label}\\s*$([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m").exec(page)?.[1]?.trim() ?? ""
    assert.notEqual(section, "", `docs/reference/contract.md's ## ${label} section says something`)
  }

  const config = parse(read("mkdocs.yml"), { logLevel: "error" }) as { nav?: { Reference?: unknown }[] }
  const reference = config.nav?.find((entry) => entry.Reference !== undefined)?.Reference
  assert.ok(navPages(reference).includes("reference/contract.md"), "the nav links the contract page under Reference")
})

test("every relative link in the README and docs resolves", () => {
  const missing: string[] = []
  for (const page of ["README.md", ...docPages()]) {
    for (const match of prose(read(page)).matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1]
      if (target === undefined || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) continue
      const path = target.split("#", 1)[0]
      if (path !== undefined && path.length > 0 && !existsSync(resolve(root, dirname(page), path))) missing.push(`${page}: ${target}`)
    }
  }
  assert.deepEqual(missing, [])
})

test("the docs site is Material, pinned and complete", () => {
  const config = parse(read("mkdocs.yml"), { logLevel: "error" }) as { site_name?: string; site_description?: string; theme?: { name?: string }; nav?: unknown }
  assert.equal(config.site_name, "Catalogue")
  assert.equal(config.theme?.name, "material")
  assert.ok((config.site_description ?? "").length <= 120, "the site description is at most 120 characters")

  const requirements = read("docs/requirements.txt").split("\n").filter((line) => line.trim() !== "" && !line.startsWith("#"))
  assert.ok(requirements.length > 0, "docs/requirements.txt names the site's packages")
  for (const requirement of requirements) assert.match(requirement, /^[a-z0-9-]+==\S+$/, `${requirement} is pinned`)

  const pages = navPages(config.nav)
  assert.ok(pages.includes("index.md"), "the nav opens on the home page")
  for (const page of pages) assert.ok(existsSync(join(root, "docs", page)), `the nav names an existing ${page}`)
  const listed = new Set(pages.map((page) => `docs/${page}`))
  assert.deepEqual(docPages().filter((page) => !listed.has(page)), [], "every docs page is in the nav")
})

test("llms.txt covers every built route and every link resolves", () => {
  const text = read("docs/llms.txt")
  assert.ok(text.startsWith("# Catalogue\n"), "docs/llms.txt names the Catalogue")
  const links = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1] ?? "")
  const config = parse(read("mkdocs.yml"), { logLevel: "error" }) as { nav?: unknown }
  for (const page of navPages(config.nav)) {
    const route = page === "index.md" ? "./" : page.replace(/\.md$/, "/")
    assert.ok(links.includes(route), `docs/llms.txt links the built route ${route}`)
  }
  const resolves = (link: string): boolean => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(link)) return true
    const path = link.split("#", 1)[0] ?? ""
    if (path === "./") return existsSync(join(root, "docs", "index.md"))
    const source = path.replace(/^\.\//, "").replace(/\/$/, "")
    return existsSync(join(root, "docs", `${source}.md`)) || existsSync(join(root, "docs", source, "index.md"))
  }
  for (const link of links) assert.ok(resolves(link), `docs/llms.txt link ${link} resolves to a docs page`)
})

test("the site carries OpenMono and Inter itself, and asks no font host", () => {
  const config = parse(read("mkdocs.yml"), { logLevel: "error" }) as { theme?: { font?: unknown } }
  assert.equal(config.theme?.font, false, "the theme's own font loader is off")

  const faces = ["OpenMono-Regular.woff2", "OpenMono-Italic.woff2", "OpenMono-SemiBold.woff2", "OpenMono-Bold.woff2"]
  for (const face of faces) assert.ok(existsSync(join(root, "docs/fonts/openmono", face)), `docs/fonts/openmono/${face} ships`)
  for (const face of ["InterVariable.woff2", "InterVariable-Italic.woff2"]) {
    assert.ok(existsSync(join(root, "docs/fonts/inter", face)), `docs/fonts/inter/${face} ships`)
  }
  for (const directory of ["openmono", "inter"]) {
    assert.ok(existsSync(join(root, "docs/fonts", directory, "OFL.txt")), `docs/fonts/${directory}/OFL.txt ships`)
    assert.ok(existsSync(join(root, "docs/fonts", directory, "ATTRIBUTION.md")), `docs/fonts/${directory}/ATTRIBUTION.md ships`)
  }

  const stylesheet = read("docs/stylesheets/extra.css")
  assert.match(stylesheet, /--md-code-font: "OpenMono"/, "code is set in OpenMono")
  assert.match(stylesheet, /--md-text-font: "Inter"/, "text is set in Inter")
  for (const face of faces) {
    assert.match(stylesheet, new RegExp(`url\\("\\.\\./fonts/openmono/${face.replace(".", "\\.")}"\\)`), `${face} is declared`)
  }
  const attribution = read("docs/fonts/openmono/ATTRIBUTION.md")
  assert.match(attribution, /anomalyco\/openmono/, "the attribution names the release")
  for (const face of faces) assert.match(attribution, new RegExp(`\\\`${face.replace(".", "\\.")}\\\`[:,]? .*\\\`[0-9a-f]{64}\\\``), `${face} is pinned by SHA-256`)

  for (const page of ["mkdocs.yml", "docs/stylesheets/extra.css"]) {
    assert.doesNotMatch(read(page), /fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net|fonts\.bunny\.net/, `${page} asks no font host`)
  }
})

test("no page a person reads names an issue, a decision or a history", () => {
  // The organisation's repository style: prose says what is true today. `prose` drops fenced code, HTML comments and
  // inline code, and `proseWithoutLinks` drops a link's target and a bare URL, since those are identifiers.
  const pages = ["README.md", ...docPages()]
  const found: string[] = []
  for (const page of pages) {
    for (const [index, line] of proseWithoutLinks(read(page)).split("\n").entries()) {
      // A bare `#123` and a `<repository>#123` are both a reference to an issue, as the organisation's check reads them.
      const hit = /#\d+|\bD\d{3,4}\b/i.exec(line)
      if (hit !== null) found.push(`${page}:${index + 1}: ${hit[0]}`)
    }
  }
  assert.deepEqual(found, [])
})

test("the target's own access setting is stated as final, with no open contract limit", () => {
  for (const page of ["README.md", "docs/development/security.md", "docs/guides/read-a-plugin.md"]) {
    assert.doesNotMatch(read(page), /method-level `deny`|known contract (?:limit|issue)/, `${page} states the target's rule as final`)
  }
})

test("the docs state allow-by-default permissions for the access levels", () => {
  for (const page of ["docs/configuration.md", "docs/guides/commit-an-action.md", "skills/catalog/SKILL.md"]) {
    assert.match(read(page), /allowed by default|allow-by-default/i, `${page} states the default`)
  }
  for (const page of ["README.md", "docs/capabilities.md", "docs/configuration.md", "docs/guides/commit-an-action.md", "docs/getting-started/quickstart.md", "skills/catalog/SKILL.md"]) {
    assert.doesNotMatch(read(page), /effect: ask|always asks the person|asks the person every time/i, `${page} keeps no stale effect ask claim`)
  }
})

test("ci calls the organisation's reusable workflows, and the required ci aggregates them", () => {
  const workflow = parse(read(".github/workflows/ci.yml")) as Workflow
  const trigger = workflow.on as
    | { readonly pull_request?: unknown; readonly push?: { readonly branches?: readonly string[] }; readonly merge_group?: unknown }
    | undefined
  assert.ok(trigger?.pull_request !== undefined, "ci runs on a pull request")
  assert.deepEqual(trigger.push?.branches, ["master"], "ci runs on a push to master")
  assert.ok(trigger.merge_group !== undefined, "ci runs on the merge queue")
  assert.match(workflow.concurrency?.group ?? "", /^ci-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}$/)
  assert.match(workflow.concurrency?.["cancel-in-progress"] as string, /^\$\{\{ github\.ref != 'refs\/heads\/master' \}\}$/)

  const plugin = workflow.jobs?.plugin
  assert.ok(plugin, "the ci workflow calls the reusable plugin CI")
  assert.equal(
    plugin.uses,
    "we-the-rebel-alliance/.github/.github/workflows/reusable-plugin-ci.yml@master",
    "the call follows the organisation's reviewed master",
  )
  assert.deepEqual(plugin.with, { runner: "boxd-public", install: true, "opencode-version": "2.6.7" })

  const repository = workflow.jobs?.["repo-check"]
  assert.ok(repository, "the ci workflow runs the organisation's repository check")
  assert.equal(
    repository.uses,
    "we-the-rebel-alliance/.github/.github/workflows/reusable-repository-check-v2.yml@9574e8f84a89706c8837fd6efa4919635d5bcb3a",
    "the repository check uses the pinned v2 workflow",
  )
  assert.deepEqual(repository.with, {
    runner: "boxd-public",
    kind: "plugin",
    scripts_ref: "9574e8f84a89706c8837fd6efa4919635d5bcb3a",
    check_site_assets: true,
    check_llms: true,
  })

  const ci = workflow.jobs?.ci
  assert.ok(ci, "the ci workflow has the required aggregate")
  assert.equal(ci.if, "always()")
  assert.deepEqual(ci.needs, ["plugin", "actionlint", "repo-check", "brand"])
  const aggregate = (ci.steps ?? []).map((step) => step.run ?? "").join("\n")
  const environment = (ci.steps ?? []).map((step) => step.env?.RESULTS ?? "").join(" ")
  assert.match(environment, /needs\.\*\.result/, "ci reads every needed job's result")
  assert.match(aggregate, /!= "success"/, "ci fails on any result that is not success")
})

test("a push to master publishes the site through the reusable docs workflow", () => {
  const workflow = parse(read(".github/workflows/docs.yml")) as Workflow
  const trigger = workflow.on as { readonly push?: { readonly branches?: readonly string[] }; readonly workflow_dispatch?: unknown } | undefined
  assert.deepEqual(trigger?.push?.branches, ["master"], "the site is published from a push to master")
  assert.ok(trigger?.workflow_dispatch !== undefined, "the site can be built by hand")

  const pages = workflow.jobs?.pages
  assert.ok(pages, "the docs workflow calls the reusable docs publish")
  assert.equal(pages.uses, "we-the-rebel-alliance/.github/.github/workflows/reusable-docs-publish.yml@bcccecf38127f76971f4c2bb7e63c4547f6cc558")
  assert.deepEqual(pages.permissions, { contents: "read", pages: "write", "id-token": "write" })
  assert.deepEqual(pages.with, { runner: "boxd-public" })
  // The called workflow holds the `pages` concurrency group. A caller that holds it too is cancelled at startup.
  assert.equal(workflow.concurrency, undefined, "the caller holds no concurrency group of its own")
})

test("a tag creates the Release through the reusable workflow", () => {
  const workflow = parse(read(".github/workflows/release.yml")) as Workflow
  const release = workflow.jobs?.release
  assert.ok(release, "the release workflow calls the reusable plugin release")
  assert.equal(
    release.uses,
    "we-the-rebel-alliance/.github/.github/workflows/reusable-plugin-release.yml@676c58ee37ae4d3661ffca68150f37bfe84adabc",
    "the call is pinned to the reviewed commit",
  )
  assert.deepEqual(release.with, { runner: "boxd-public" })
  assert.deepEqual(release.permissions, { contents: "write" })
  const trigger = workflow.on as { readonly push?: { readonly tags?: readonly string[] } } | undefined
  assert.deepEqual(trigger?.push?.tags, ["v*"])
})
