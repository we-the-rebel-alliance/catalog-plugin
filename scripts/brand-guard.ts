#!/usr/bin/env node
/**
 * The brand guard: every runtime file outside tests, fixtures, docs, history, scripts and CI config is read, its
 * comments are dropped, and every product-brand name in its path or text must be named in
 * `scripts/brand-allowlist.json`.
 *
 * The allowlist is grouped by the Task that removes the names, each with its `removeIn` release. A group that has
 * reached its release fails, and an entry the tree no longer writes fails, so the list can only fall.
 *
 *   node scripts/brand-guard.ts              check the tree
 *   node scripts/brand-guard.ts --json       print the findings as JSON
 *   node scripts/brand-guard.ts --self-test  prove a planted name, a path name and a stale entry all fail
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"

const ROOT = path.resolve(import.meta.dirname, "..")
const ALLOWLIST = path.join(ROOT, "scripts", "brand-allowlist.json")
const PACKAGE = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { readonly version?: string }
const EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".json", ".html", ".sql", ".yml", ".yaml", ".sh"])
/** Tests, fixtures, docs, history, evals, scripts, CI config and built output are not runtime. */
const EXCEPT_DIRS = new Set(["test", "tests", "docs", "evals", "scripts", "bench", ".github", "node_modules", "fixtures", "stub", "vendor", "dist", "build", ".git"])
const EXCEPT_FILES = new Set(["CHANGELOG.md", "package-lock.json"])
/** A test beside its source is still a test file. */
const TEST_FILE = /(?:^|\/)[^/]*[._-](?:test|spec)\.[^/]+$/
/** The product-brand roots, kept apart so this guard does not itself name them. */
const PREFIX_BRANDS = [`${"jel"}${"ly"}`, `${"to"}${"qan"}`]
const WORD_BRANDS = [`${"ru"}${"ne"}`]
const BRANDS = [...PREFIX_BRANDS, ...WORD_BRANDS]
/** A prefixed brand carries a name, path or type suffix; a word brand is a whole word, so `prune` passes. */
const TOKEN = new RegExp(`(?:${PREFIX_BRANDS.join("|")})[-\\w.+]*|\\b(?:${WORD_BRANDS.join("|")})\\b`, "giu")
/** A product-brand name in the allowlist starts with one of the roots. */
const BRAND_NAME = new RegExp(`^(?:${BRANDS.join("|")})`, "u")
const VERSION = /^\d+\.\d+\.\d+$/

/** A slash after one of these begins a regular expression, not a division, so its body may hold a quote. */
const REGEX_BEFORE = new Set("([{,;:=!?&|+-*%^~<>")
const REGEX_WORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"])

/** Every tracked runtime file, in sorted order, including a new file not yet committed. */
export function runtimeFiles(root = ROOT): string[] {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean)
    .filter((file) => !file.split("/").some((part) => EXCEPT_DIRS.has(part)))
    .filter((file) => !EXCEPT_FILES.has(file))
    .filter((file) => !TEST_FILE.test(file))
    .filter((file) => EXTENSIONS.has(path.extname(file)))
    .sort()
}

/** A JavaScript or TypeScript file with its comments dropped, and its strings and regex literals kept. */
function stripScript(text: string): string {
  const out: string[] = []
  let index = 0
  let lastChar = ""
  let lastWord = ""
  while (index < text.length) {
    const char = text[index] ?? ""
    const next = text[index + 1] ?? ""
    if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") index += 1
      continue
    }
    if (char === "/" && next === "*") {
      index += 2
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index += 1
      index += 2
      continue
    }
    if (char === "`") {
      out.push(char)
      index += 1
      while (index < text.length) {
        const inner = text[index] ?? ""
        out.push(inner)
        index += 1
        if (inner === "\\") {
          out.push(text[index] ?? "")
          index += 1
          continue
        }
        if (inner === "`") break
      }
      lastChar = "`"
      lastWord = ""
      continue
    }
    if (char === '"' || char === "'") {
      out.push(char)
      index += 1
      while (index < text.length) {
        const inner = text[index] ?? ""
        out.push(inner)
        index += 1
        if (inner === "\\") {
          out.push(text[index] ?? "")
          index += 1
          continue
        }
        if (inner === char) break
      }
      lastChar = char
      lastWord = ""
      continue
    }
    // A slash after a value divides; anywhere else it opens a regex literal, whose body may hold quotes or `//`.
    if (char === "/" && (lastChar === "" || REGEX_BEFORE.has(lastChar) || REGEX_WORDS.has(lastWord))) {
      out.push(char)
      index += 1
      let inClass = false
      while (index < text.length) {
        const inner = text[index] ?? ""
        out.push(inner)
        index += 1
        if (inner === "\\") {
          out.push(text[index] ?? "")
          index += 1
          continue
        }
        if (inner === "[") inClass = true
        else if (inner === "]") inClass = false
        else if (inner === "/" && !inClass) {
          while (index < text.length && /[a-z]/i.test(text[index] ?? "")) {
            out.push(text[index] ?? "")
            index += 1
          }
          break
        } else if (inner === "\n") break
      }
      lastChar = "/"
      lastWord = ""
      continue
    }
    out.push(char)
    if (/[\w$]/.test(char)) {
      lastWord = /[\w$]/.test(lastChar) ? `${lastWord}${char}` : char
      lastChar = char
    } else if (!/\s/.test(char)) {
      lastChar = char
      lastWord = ""
    }
    index += 1
  }
  return out.join("")
}

/** A YAML, shell or SQL file with its comments dropped, and quoted text kept. */
function stripHashOrDash(text: string, marker: "#" | "--"): string {
  const out: string[] = []
  let index = 0
  while (index < text.length) {
    const char = text[index] ?? ""
    if (text.startsWith(marker, index)) {
      while (index < text.length && text[index] !== "\n") index += 1
      continue
    }
    if (char === '"' || char === "'" || char === "`") {
      out.push(char)
      index += 1
      while (index < text.length) {
        const inner = text[index] ?? ""
        out.push(inner)
        index += 1
        if (inner === "\\" && char !== "`") {
          out.push(text[index] ?? "")
          index += 1
          continue
        }
        if (inner === char) break
      }
      continue
    }
    out.push(char)
    index += 1
  }
  return out.join("")
}

/** Drop comments from one file, leaving strings alone. */
export function withoutComments(file: string, text: string): string {
  const extension = path.extname(file)
  if (extension === ".html") return text.replace(/<!--[\s\S]*?-->/gu, " ")
  if (extension === ".yml" || extension === ".yaml" || extension === ".sh") return stripHashOrDash(text, "#")
  if (extension === ".sql") return stripHashOrDash(text, "--")
  return stripScript(text)
}

/** The product-brand names a file writes, lower-cased, once each. */
export function namesIn(file: string, text: string): Set<string> {
  const found = new Set<string>()
  for (const match of withoutComments(file, text).matchAll(TOKEN)) {
    found.add(match[0].toLowerCase().replace(/\.+$/u, ""))
  }
  return found
}

/** The allowlist: its groups, and each group's removal release. */
export interface Allowlist {
  readonly allowed: ReadonlyMap<string, ReadonlySet<string>>
  readonly removeIn: Readonly<Record<string, string>>
}

/** The standard allowlist shape, read strictly: one `removeIn` for each Task group, and one file map for its names. */
export function readAllowlist(file = ALLOWLIST): Allowlist {
  const document = JSON.parse(readFileSync(file, "utf8")) as {
    readonly allowed?: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>
    readonly removeIn?: Readonly<Record<string, unknown>>
  }
  const removeIn: Record<string, string> = {}
  for (const [task, value] of Object.entries(document.removeIn ?? {})) {
    if (typeof value !== "string" || value.trim() === "") throw new Error(`brand allowlist: ${task} has no removeIn`)
    removeIn[task] = value
  }
  const allowed = new Map<string, Set<string>>()
  for (const [task, files] of Object.entries(document.allowed ?? {})) {
    if (removeIn[task] === undefined) throw new Error(`brand allowlist: ${task} has no removeIn`)
    for (const [name, names] of Object.entries(files)) {
      if (!Array.isArray(names) || names.some((entry) => typeof entry !== "string" || !BRAND_NAME.test(entry))) {
        throw new Error(`brand allowlist: ${name} holds an entry that is not a product-brand name`)
      }
      const known = allowed.get(name) ?? new Set<string>()
      for (const entry of names) known.add(entry.toLowerCase())
      allowed.set(name, known)
    }
  }
  return { allowed, removeIn }
}

/** The removal releases that no longer hold: a version the tree has already reached. */
export function removalProblems(removeIn: Readonly<Record<string, string>>, current = PACKAGE.version ?? "0.0.0"): string[] {
  const problems: string[] = []
  for (const [task, at] of Object.entries(removeIn)) {
    if (at === "for ever" || !VERSION.test(at)) continue
    const now = current.split(".").map(Number)
    const release = at.split(".").map(Number)
    const [nowMajor = 0, nowMinor = 0, nowPatch = 0] = now
    const [releaseMajor = 0, releaseMinor = 0, releasePatch = 0] = release
    if (releaseMajor < nowMajor || (releaseMajor === nowMajor && (releaseMinor < nowMinor || (releaseMinor === nowMinor && releasePatch <= nowPatch)))) {
      problems.push(`${task}: removeIn ${at} is already released (this tree is ${current})`)
    }
  }
  return problems
}

/** Every name a file writes in its path or text that the allowlist does not name for it, and every stale entry. */
export function brandFindings(
  files: readonly string[],
  allowed: ReadonlyMap<string, ReadonlySet<string>>,
  read: (file: string) => string = (file) => readFileSync(path.join(ROOT, file), "utf8"),
): { readonly file: string; readonly name: string; readonly reason: string }[] {
  const findings: { readonly file: string; readonly name: string; readonly reason: string }[] = []
  for (const file of files) {
    const actual = new Set([...namesIn(file, file), ...namesIn(file, read(file))])
    const permitted = allowed.get(file) ?? new Set<string>()
    for (const name of actual) {
      if (!permitted.has(name)) findings.push({ file, name, reason: "not in the allowlist" })
    }
    for (const name of permitted) {
      if (!actual.has(name)) findings.push({ file, name, reason: "the allowlist holds an entry the file no longer writes" })
    }
  }
  return findings
}

/** Prove the guard notices a planted path name, a planted text name, a regex body and a stale removal release. */
export function selfTest(): string[] {
  const problems: string[] = []
  const [prefix = "", other = ""] = PREFIX_BRANDS
  const [word = ""] = WORD_BRANDS
  const pathFinding = brandFindings([`src/${prefix}-planted.ts`], new Map(), () => "export const ok = 1\n")
  if (!pathFinding.some((finding) => finding.name.startsWith(prefix))) problems.push("a name in a file path was not found")
  const regexText = `const re = /[//]/; const s = "${other}"`
  if (!namesIn("src/example.ts", regexText).has(other)) problems.push("a name after a regex literal was not found")
  if (!namesIn("src/example.ts", `const name = "${word}"`).has(word)) problems.push("a whole word brand was not found")
  if (namesIn("src/example.ts", `const name = "p${word}"`).size !== 0) problems.push("a brand inside an ordinary word was found")
  if (removalProblems({ planted: "0.0.0" }, "0.0.0").length === 0) problems.push("an already released removal version was not refused")
  return problems
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes("--self-test")) {
    const problems = selfTest()
    if (problems.length === 0) {
      console.log("brand-guard: self-test ok")
    } else {
      console.error(`brand-guard: self-test failed (${problems.length})`)
      for (const problem of problems) console.error(`brand-guard: ${problem}`)
      process.exitCode = 1
    }
  } else {
    const { allowed, removeIn } = readAllowlist()
    const findings = brandFindings(runtimeFiles(), allowed)
    const problems = removalProblems(removeIn)
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify({ findings, problems }, null, 2))
    } else if (findings.length === 0 && problems.length === 0) {
      console.log(`brand-guard: ok (${runtimeFiles().length} runtime files)`)
    } else {
      for (const problem of problems) console.error(`brand-guard: ${problem}`)
      if (findings.length > 0) console.error(`brand-guard: ${findings.length} finding(s)`)
      for (const finding of findings) console.error(`${finding.file}: ${finding.name}: ${finding.reason}`)
    }
    process.exitCode = findings.length === 0 && problems.length === 0 ? 0 : 1
  }
}
