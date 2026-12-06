#!/usr/bin/env node
/**
 * The brand guard: every runtime file outside tests, fixtures, docs, history, scripts and CI config is read, its
 * comments are dropped, and every product-brand name it writes must be named in
 * `scripts/brand-allowlist.json`.
 *
 * The allowlist starts empty for this repository. A file that must keep an alias adds it here with the release that
 * removes it, and the guard fails on an entry the tree no longer writes, so the list can only fall.
 *
 *   node scripts/brand-guard.ts           check the tree
 *   node scripts/brand-guard.ts --json    print the findings as JSON
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"

const ROOT = path.resolve(import.meta.dirname, "..")
const ALLOWLIST = path.join(ROOT, "scripts", "brand-allowlist.json")
const EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".json", ".html", ".sql", ".yml", ".yaml", ".sh"])
/** Tests, fixtures, docs, history, evals, scripts, CI config and built output are not runtime. */
const EXCEPT_DIRS = new Set(["test", "tests", "docs", "evals", "scripts", "bench", ".github", "node_modules", "fixtures", "stub", "vendor", "dist", "build", ".git"])
const EXCEPT_FILES = new Set(["CHANGELOG.md", "package-lock.json"])
/** The product-brand roots, kept apart so this guard does not itself name them. */
const BRANDS = [`${"jel"}${"ly"}`, `${"to"}${"qan"}`]
/** A token starts with a product brand and holds the characters a name, path or type uses. */
const TOKEN = new RegExp(`(?:${BRANDS.join("|")})[-\\w.+]*`, "giu")
/** A product-brand name in the allowlist starts with one of the roots. */
const BRAND_NAME = new RegExp(`^(?:${BRANDS.join("|")})`, "u")

/** Every tracked runtime file, in sorted order, including a new file not yet committed. */
export function runtimeFiles(root = ROOT): string[] {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean)
    .filter((file) => !file.split("/").some((part) => EXCEPT_DIRS.has(part)))
    .filter((file) => !EXCEPT_FILES.has(file))
    .filter((file) => EXTENSIONS.has(path.extname(file)))
    .sort()
}

/** Drop comments from one file, leaving strings alone. A `//` inside a string is text, not a comment. */
export function withoutComments(file: string, text: string): string {
  const extension = path.extname(file)
  if (extension === ".html") return text.replace(/<!--[\s\S]*?-->/gu, " ")
  const lineComment = extension === ".sql" ? "--" : "//"
  const hashComment = extension === ".yml" || extension === ".yaml" || extension === ".sh"
  let out = ""
  let index = 0
  let block = false
  let line = false
  let quote: string | null = null
  while (index < text.length) {
    const char = text[index]
    const next = text[index + 1]
    if (line) {
      if (char === "\n") {
        line = false
        out += char
      }
      index += 1
      continue
    }
    if (block) {
      if (char === "*" && next === "/") {
        block = false
        index += 2
      } else {
        index += 1
      }
      continue
    }
    if (quote) {
      out += char
      if (char === "\\") {
        out += text[index + 1] ?? ""
        index += 2
        continue
      }
      if (char === quote) quote = null
      index += 1
      continue
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char
      out += char
      index += 1
      continue
    }
    if (char === "/" && next === "*" && extension !== ".html") {
      block = true
      index += 2
      continue
    }
    if (lineComment === "//" && char === "/" && next === "/") {
      line = true
      index += 2
      continue
    }
    if (lineComment === "--" && char === "-" && next === "-") {
      line = true
      index += 2
      continue
    }
    if (hashComment && char === "#") {
      line = true
      index += 1
      continue
    }
    out += char
    index += 1
  }
  return out
}

/** The product-brand names a file writes, lower-cased, once each. */
export function namesIn(file: string, text: string): Set<string> {
  const found = new Set<string>()
  for (const match of withoutComments(file, text).matchAll(TOKEN)) {
    found.add(match[0].toLowerCase().replace(/\.+$/u, ""))
  }
  return found
}

/** The allowlist, flattened to `file -> Set(names)`. */
export function readAllowlist(file = ALLOWLIST): Map<string, Set<string>> {
  const document = JSON.parse(readFileSync(file, "utf8")) as { allowed?: Readonly<Record<string, readonly string[]>> }
  const allowed = new Map<string, Set<string>>()
  for (const [name, names] of Object.entries(document.allowed ?? {})) {
    if (!Array.isArray(names) || names.some((entry) => typeof entry !== "string" || !BRAND_NAME.test(entry))) {
      throw new Error(`brand allowlist: ${name} holds an entry that is not a product-brand name`)
    }
    const known = allowed.get(name) ?? new Set<string>()
    for (const entry of names) known.add(entry.toLowerCase())
    allowed.set(name, known)
  }
  return allowed
}

/** Every name a file writes that the allowlist does not name for it, and every entry the tree no longer writes. */
export function brandFindings(
  files: readonly string[],
  allowed: ReadonlyMap<string, ReadonlySet<string>>,
  read: (file: string) => string = (file) => readFileSync(path.join(ROOT, file), "utf8"),
): { readonly file: string; readonly name: string; readonly reason: string }[] {
  const findings: { readonly file: string; readonly name: string; readonly reason: string }[] = []
  for (const file of files) {
    const actual = namesIn(file, read(file))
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

if (import.meta.url === `file://${process.argv[1]}`) {
  const findings = brandFindings(runtimeFiles(), readAllowlist())
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ findings }, null, 2))
  } else if (findings.length === 0) {
    console.log(`brand-guard: ok (${runtimeFiles().length} runtime files)`)
  } else {
    console.error(`brand-guard: ${findings.length} finding(s)`)
    for (const finding of findings) console.error(`${finding.file}: ${finding.name}: ${finding.reason}`)
  }
  process.exitCode = findings.length === 0 ? 0 : 1
}
