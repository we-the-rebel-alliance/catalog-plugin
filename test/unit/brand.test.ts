/** The brand guard: paths and text, whole-word brands, regex literals and the task-grouped allowlist. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { brandFindings, namesIn, readAllowlist, removalProblems, runtimeFiles, selfTest } from "../../scripts/brand-guard.ts"

// The names are split so this test does not itself write one into the repository.
const J = `${"jel"}${"ly"}`
const T = `${"to"}${"qan"}`
const R = `${"ru"}${"ne"}`

test("a product brand in a runtime file is found in its text, and a comment is not", () => {
  assert.deepEqual([...namesIn("src/example.ts", `const name = "${J}"`)], [J])
  assert.deepEqual([...namesIn("src/example.ts", `const name = "${T}-work"`)], [`${T}-work`])
  assert.deepEqual([...namesIn("src/example.ts", `// ${T}\nconst name = "catalogue"`)], [])
  assert.deepEqual([...namesIn("src/example.ts", `const url = "https://example.test/${J}"`)], [J])
})

test("a whole-word brand is found, and the same letters inside an ordinary word are not", () => {
  assert.deepEqual([...namesIn("src/example.ts", `const name = "${R}"`)], [R])
  assert.deepEqual([...namesIn("src/example.ts", `const name = "p${R}"`)], [])
})

test("a regex literal keeps its body, so a quote or a doubled slash does not hide a later name", () => {
  assert.deepEqual([...namesIn("src/example.ts", `const re = /[//]/; const s = "${T}"`)], [T])
  assert.deepEqual([...namesIn("src/example.ts", `const re = /"/; const s = "${J}"`)], [J])
})

test("a brand in a runtime file's path is found, not only in its text", () => {
  assert.deepEqual(brandFindings([`src/${J}-planted.ts`], new Map(), () => "export const ok = 1\n"), [
    { file: `src/${J}-planted.ts`, name: `${J}-planted.ts`, reason: "not in the allowlist" },
  ])
})

test("the tree carries no product brand the allowlist does not hold", () => {
  assert.deepEqual(brandFindings(runtimeFiles(), readAllowlist().allowed), [])
  assert.deepEqual(removalProblems(readAllowlist().removeIn), [])
})

test("the self-test finds a planted path name, a regex body, a whole word and a stale removal release", () => {
  assert.deepEqual(selfTest(), [])
})

test("the allowlist reads the standard task-grouped shape, and refuses a released removeIn", () => {
  const directory = mkdtempSync(join(tmpdir(), "brand-allowlist-"))
  const file = join(directory, "allowlist.json")
  try {
    writeFileSync(file, JSON.stringify({ removeIn: { aliases: "0.1.0" }, allowed: { aliases: { "src/foo.ts": [J] } } }))
    const allowlist = readAllowlist(file)
    assert.deepEqual([...((allowlist.allowed.get("src/foo.ts") ?? new Set()) as Set<string>)], [J])
    assert.deepEqual(removalProblems(allowlist.removeIn, "0.0.0"), [])
    assert.deepEqual(removalProblems(allowlist.removeIn, "0.1.0"), ["aliases: removeIn 0.1.0 is already released (this tree is 0.1.0)"])

    writeFileSync(file, JSON.stringify({ allowed: { aliases: { "src/foo.ts": [J] } } }))
    assert.throws(() => readAllowlist(file), /aliases has no removeIn/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("a planted name fails, and a stale allowlist entry fails", () => {
  const files = ["src/planted.ts"]
  const read = () => `export const name = "${T}"\n`
  assert.deepEqual(brandFindings(files, new Map(), read), [{ file: "src/planted.ts", name: T, reason: "not in the allowlist" }])
  assert.deepEqual(brandFindings(files, new Map([["src/planted.ts", new Set([J])]]), read), [
    { file: "src/planted.ts", name: T, reason: "not in the allowlist" },
    { file: "src/planted.ts", name: J, reason: "the allowlist holds an entry the file no longer writes" },
  ])
})
