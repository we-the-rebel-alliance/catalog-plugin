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
  readonly steps?: readonly { readonly run?: string; readonly uses?: string }[]
}

/** The parts of a workflow these tests read. */
interface Workflow {
  readonly on?: unknown
  readonly jobs?: Readonly<Record<string, Job>>
}

test("the README has the standard's sections, in this order", () => {
  const readme = prose(read("README.md"))
  assert.equal(/^# (.+)$/m.exec(readme)?.[1], "Catalog")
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
  assert.equal(config.site_name, "Catalog")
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

test("the gate and the docs build sit beside each other, and ci fails unless every job passed", () => {
  const workflow = parse(read(".github/workflows/ci.yml")) as Workflow
  const check = workflow.jobs?.["check"]
  assert.ok(check, "the ci workflow has the gate job")
  assert.equal(check["runs-on"], "boxd-public")
  const gate = (check.steps ?? []).map((step) => step.run ?? "").join("\n")
  for (const command of ["npm run typecheck", "npm test", "npx plugin-kit check", "npx plugin-kit docs --check"]) {
    assert.ok(gate.includes(command), `the gate runs ${command}`)
  }

  const docs = workflow.jobs?.["docs"]
  assert.ok(docs, "the ci workflow has a docs job")
  assert.equal(docs["runs-on"], "boxd-public")
  assert.ok(docs.steps?.some((step) => step.run?.includes("mkdocs build --strict")), "the docs job builds with --strict")

  const ci = workflow.jobs?.["ci"]
  assert.ok(ci, "the ci workflow has the required aggregate")
  assert.equal(ci["if"], "always()")
  assert.deepEqual(ci.needs, ["check", "docs"])
  const aggregate = (ci.steps ?? []).map((step) => step.run ?? "").join("\n")
  assert.match(aggregate, /needs\.check\.result/, "ci reads the gate's result")
  assert.match(aggregate, /needs\.docs\.result/, "ci reads the docs job's result")
  assert.equal(aggregate.match(/= "success"/g)?.length, 2, "ci requires success from both jobs")
})

test("a push to master publishes the site from our runner", () => {
  const workflow = parse(read(".github/workflows/docs.yml")) as Workflow
  const jobs = Object.values(workflow.jobs ?? {})
  assert.ok(jobs.length > 0, "the docs workflow has jobs")
  for (const job of jobs) assert.equal(job["runs-on"], "boxd-public")
  assert.ok(jobs.some((job) => job.steps?.some((step) => step.run?.includes("mkdocs build --strict"))), "the site builds with --strict")
  const push = (workflow.on as { push?: { branches?: readonly string[] } } | undefined)?.push
  assert.deepEqual(push?.branches, ["master"])
})

test("the Pages deploy runs only on a push to master", () => {
  const workflow = parse(read(".github/workflows/docs.yml")) as Workflow
  const deploys = Object.entries(workflow.jobs ?? {})
    .filter(([, job]) => job.steps?.some((step) => step.uses?.startsWith("actions/deploy-pages@")))
  assert.equal(deploys.length, 1, "the docs workflow has one job that deploys to Pages")
  assert.equal(
    deploys[0]?.[1]["if"],
    "github.event_name == 'push' && github.ref == 'refs/heads/master'",
    "the deploy job itself is held to a push to master, not another job or a step",
  )
})
