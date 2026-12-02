/** The lockfile resolves cross-spawn past GHSA-ghv9-86vm-4v8m: 7.1.0 or later, from every parent. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

/** One package the lockfile records, as much of it as this test reads. */
interface LockedPackage {
  readonly version?: string
  readonly resolved?: string
}

/** The parts of a lockfile this test reads. */
interface Lockfile {
  readonly packages?: Readonly<Record<string, LockedPackage>>
}

/** The parts of package.json this test reads. */
interface Manifest {
  readonly devDependencies?: Readonly<Record<string, string>>
}

/** Every path at which the lockfile installs cross-spawn, wherever its parent puts it. */
function crossSpawnPaths(packages: Readonly<Record<string, LockedPackage>>): string[] {
  return Object.keys(packages)
    .filter((path) => path === "node_modules/cross-spawn" || path.endsWith("/node_modules/cross-spawn"))
    .sort()
}

/** Whether a version is 7.1.0 or later, the first release outside GHSA-ghv9-86vm-4v8m. */
function pastTheAdvisory(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number)
  return major > 7 || (major === 7 && minor >= 1)
}

test("every cross-spawn the lockfile resolves is 7.1.0 or later", () => {
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as Lockfile
  const packages = lock.packages ?? {}
  const paths = crossSpawnPaths(packages)
  assert.ok(paths.length > 0, "the lockfile resolves cross-spawn")
  for (const path of paths) {
    const version = packages[path]?.version ?? ""
    assert.ok(
      pastTheAdvisory(version),
      `${path} resolves ${version}, inside GHSA-ghv9-86vm-4v8m; package.json overrides it to ^7.1.2`,
    )
  }
})

test("the contract is fetched over HTTPS, so a fresh npm ci needs no SSH key", () => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Manifest
  const spec = manifest.devDependencies?.["@we-the-rebel-alliance/plugin-contract"] ?? ""
  assert.match(spec, /^git\+https:\/\//, `package.json names the contract as ${spec}`)
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as Lockfile
  const resolved = lock.packages?.["node_modules/@we-the-rebel-alliance/plugin-contract"]?.resolved ?? ""
  assert.match(resolved, /^git\+https:\/\//, `the lockfile resolves the contract as ${resolved}`)
  assert.equal(resolved.includes("git+ssh://"), false, "the lockfile carries no ssh URL")
})
