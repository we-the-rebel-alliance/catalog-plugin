/** The brand guard: no runtime file names a product brand, and a planted name fails. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { brandFindings, namesIn, readAllowlist, runtimeFiles } from "../../scripts/brand-guard.ts"

// The names are split so this test does not itself write one into the repository.
const J = `${"jel"}${"ly"}`
const T = `${"to"}${"qan"}`

test("a product brand in a runtime file is found, and a comment is not", () => {
  assert.deepEqual([...namesIn("src/example.ts", `const name = "${J}"`)], [J])
  assert.deepEqual([...namesIn("src/example.ts", `const name = "${T}-work"`)], [`${T}-work`])
  assert.deepEqual([...namesIn("src/example.ts", `// ${T}\nconst name = "catalogue"`)], [])
  assert.deepEqual([...namesIn("src/example.ts", `const url = "https://example.test/${J}"`)], [J])
})

test("the tree carries no product brand the allowlist does not hold", () => {
  assert.deepEqual(brandFindings(runtimeFiles(), readAllowlist()), [])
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
