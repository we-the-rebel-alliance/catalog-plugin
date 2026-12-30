/** The manifest, the package and the handler table name the same five methods. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import type { HandlerRuntime } from "../../src/handlers/index.ts"
import { handlersFor } from "../../src/handlers/index.ts"
import { manifest, packageName, version } from "../../src/manifest.ts"

/** A runtime the table can be built from; no handler runs in this test. */
const runtime: HandlerRuntime = {
  manifest,
  version,
  hostVersion: "2.6.7",
  clock: () => 0,
  timeZone: "UTC",
  authority: () => undefined,
  host: () => {
    throw new Error("no host in this test")
  },
}

test("one name everywhere: package, plugin, RPC id, capability ids", () => {
  assert.equal(packageName, "@we-the-rebel-alliance/catalog-plugin")
  assert.equal(version, "0.0.9")
  assert.equal(manifest.version, 2)
  assert.equal(manifest.plugin.name, "catalog")
  assert.equal(manifest.plugin.host.opencode, "2.6.7")
  assert.deepEqual(manifest.plugin.host.tested, [])
  assert.equal(manifest.accounts, undefined)
  assert.deepEqual(manifest.toolList, { stable: true })
  assert.ok(manifest.plugin.summary.length <= 300)
})

test("the manifest declares exactly the methods the handlers implement, with their live descriptions and inputs", () => {
  assert.deepEqual(Object.keys(manifest.methods).sort(), ["broker_act", "broker_act_commit", "broker_read", "list", "status"])
  const handlers = handlersFor(runtime)
  assert.deepEqual(Object.keys(handlers).sort(), Object.keys(manifest.methods).sort())
  for (const [name, handler] of Object.entries(handlers)) {
    assert.equal(manifest.methods[name as keyof typeof manifest.methods]?.description, handler.description, `${name}'s description matches its tool`)
    assert.deepEqual(manifest.methods[name as keyof typeof manifest.methods]?.input, handler.input, `${name}'s input matches its tool`)
  }
})

test("every method takes no account, and only the commit is a change", () => {
  for (const [method, item] of Object.entries(manifest.methods)) {
    assert.equal(item.accounts, "none", `${method} takes no account`)
    if (method === "broker_act_commit") {
      assert.equal(item.class, "write")
      assert.equal(item.effect, undefined, "allow-by-default permissions need no effect narrowing")
    } else {
      assert.equal(item.class, "read", `${method} is a read`)
    }
  }
})

test("the catalogue declares no source and no action, and one bus event", () => {
  // The audit against plugin-contract v0.8.3 keeps both empty. `catalog.installed` would need a registry or extension
  // snapshot output, but `catalog.list` is the contract's CatalogListing (not a snapshot `{ data, asOf }` answer) and
  // the catalogue has no provider, account or source to grant. `broker_act` and `broker_act_commit` forward the
  // target's own preview and plan inside `input.request`; a section 8 action needs a source, static effects and a
  // `{ planId }` commit input, which would replace that protocol rather than describe it.
  assert.deepEqual(manifest.sources, [])
  assert.deepEqual(manifest.actions, [])
  assert.deepEqual(Object.keys(manifest.events), ["changed"])
})

test("the presentation sidecar is version 1 and declares no account sign-in flow", () => {
  const sidecar = JSON.parse(readFileSync(new URL("../../presentation.v1.json", import.meta.url), "utf8")) as {
    readonly schemaVersion?: number
    readonly connection?: unknown
    readonly accounts?: unknown
  }
  assert.equal(sidecar.schemaVersion, 1)
  assert.equal(sidecar.connection, undefined, "no connection or sign-in setup")
  assert.equal(sidecar.accounts, undefined, "no provider accounts")
})
