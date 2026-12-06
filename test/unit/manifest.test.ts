/** The manifest, the package and the handler table name the same five methods. */
import assert from "node:assert/strict"
import { test } from "node:test"
import type { HandlerRuntime } from "../../src/handlers/index.ts"
import { handlersFor } from "../../src/handlers/index.ts"
import { manifest, packageName } from "../../src/manifest.ts"

/** A runtime the table can be built from; no handler runs in this test. */
const runtime: HandlerRuntime = {
  manifest,
  version: "0.0.0",
  hostVersion: "2.4.1",
  clock: () => 0,
  timeZone: "UTC",
  grants: [],
  host: () => {
    throw new Error("no host in this test")
  },
}

test("one name everywhere: package, plugin, RPC id, capability ids", () => {
  assert.equal(packageName, "@we-the-rebel-alliance/catalog-plugin")
  assert.equal(manifest.plugin.name, "catalog")
  assert.equal(manifest.plugin.host.opencode, ">=2.4.1 <2.5.0")
  assert.deepEqual(manifest.plugin.host.tested, ["2.4.1"])
  assert.ok(manifest.plugin.summary.length <= 300)
})

test("the manifest declares exactly the methods the handlers implement", () => {
  assert.deepEqual(Object.keys(manifest.methods).sort(), ["broker_act", "broker_act_commit", "broker_read", "list", "status"])
  assert.deepEqual(Object.keys(handlersFor(runtime)).sort(), Object.keys(manifest.methods).sort())
})

test("every method takes no account, and only the commit is a change", () => {
  for (const [method, item] of Object.entries(manifest.methods)) {
    assert.equal(item.accounts, "none", `${method} takes no account`)
    if (method === "broker_act_commit") {
      assert.equal(item.class, "write")
      assert.equal(item.effect, "ask")
    } else {
      assert.equal(item.class, "read", `${method} is a read`)
    }
  }
})

test("every write-capable method is declared as an action, with a titled input", () => {
  const writes = Object.entries(manifest.methods)
    .filter(([, item]) => item.class !== "read")
    .map(([method]) => method)
  for (const method of writes) {
    assert.ok(
      manifest.actions.some((action) => action.commit === method),
      `${method} is declared as an action's commit`,
    )
  }
  const action = manifest.actions.find((item) => item.commit === "broker_act_commit")
  assert.ok(action, "broker_act_commit is the declared action's commit")
  assert.equal(action.preview, "broker_act")
  assert.equal(action.effect, "local")

  const untitled: string[] = []
  const visit = (schema: unknown, path: string): void => {
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return
    const record = schema as Record<string, unknown>
    const properties = record.properties
    if (typeof properties === "object" && properties !== null && !Array.isArray(properties)) {
      for (const [name, property] of Object.entries(properties)) {
        if (typeof property !== "object" || property === null || Array.isArray(property)) continue
        if (typeof (property as Record<string, unknown>).title !== "string") untitled.push(`${path}.${name}`)
        visit(property, `${path}.${name}`)
      }
    }
    if (typeof record.items === "object") visit(record.items, `${path}[]`)
  }
  visit(action.input, "input")
  assert.deepEqual(untitled, [], "every property in the action's input schema has a title")
})

test("the catalogue declares no source, one action and one bus event", () => {
  assert.deepEqual(manifest.sources, [])
  assert.deepEqual(manifest.actions.map((action) => action.id), ["catalog.action"])
  assert.deepEqual(Object.keys(manifest.events), ["changed"])
})
