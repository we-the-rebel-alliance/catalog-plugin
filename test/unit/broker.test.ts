/** Broker host session-parenting and fenced status permission rule tests. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { DENY_ALL } from "@we-the-rebel-alliance/plugin-contract/access"
import type { CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import { checkManifest, manifestHash } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { callHost, statusRules } from "../../src/host/broker.ts"

const CALLER = {
  agent: "build",
  sessionID: "ses_caller_99",
  traceparent: "00-00000000000000000000000000000001-0000000000000001-01",
}

function makeManifestJson(name: string, operations?: readonly string[]) {
  return {
    version: 2,
    plugin: {
      name,
      title: name,
      summary: `Synthetic plugin ${name} for broker status rule tests.`,
      vendor: { id: "synthetic", name: "Synthetic", domain: "synthetic.example" },
      icons: [{ src: "assets/icon.svg", type: "image/svg+xml" }],
      host: { opencode: "2.6.7", tested: [] },
    },
    options: {
      type: "object",
      properties: {
        access: { type: "string", enum: ["all", "ask-changes", "read-only"], default: "all" },
        allowUntestedHost: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
    methods: {
      status: {
        class: "read",
        accounts: "none",
        ...(operations === undefined ? {} : { operations }),
      },
    },
    sources: [],
    actions: [],
    events: {},
  }
}

function makeCatalogPlugin(name: string, operations?: readonly string[]): CatalogPlugin {
  const checked = checkManifest(makeManifestJson(name, operations))
  assert.equal(checked.ok, true, checked.ok ? "" : checked.problems.join("; "))
  if (!checked.ok) throw new Error(`invalid synthetic manifest for ${name}`)
  return {
    target: `/synthetic/${name}`,
    package: `@synthetic/${name}-plugin`,
    version: "0.0.0",
    directory: `/synthetic/${name}`,
    manifest: checked.value,
    hash: manifestHash(checked.value),
  }
}

function writeLocalPlugins(specs: readonly { readonly name: string; readonly operations?: readonly string[] }[]) {
  const root = mkdtempSync(join(tmpdir(), "catalog-broker-"))
  const plugins = specs.map((spec) => {
    const path = mkdtempSync(join(root, `${spec.name}-`))
    const pkg = {
      name: `@synthetic/${spec.name}-plugin`,
      version: "0.0.0",
      capabilities: makeManifestJson(spec.name, spec.operations),
    }
    writeFileSync(join(path, "package.json"), JSON.stringify(pkg, null, 2))
    return { id: spec.name, package: pkg.name, path }
  })
  return {
    plugins,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function makeFakeContext(
  plugins: readonly { readonly id: string; readonly path: string }[],
  options: {
    readonly mcp?: { readonly list?: () => Promise<unknown> }
  } = {},
) {
  const created: Array<Record<string, unknown>> = []
  const removed: Array<Record<string, unknown>> = []
  let mcpListCalls = 0
  const mcp =
    options.mcp === undefined
      ? undefined
      : {
          ...(options.mcp.list === undefined
            ? {}
            : {
                list: () => {
                  mcpListCalls += 1
                  return options.mcp?.list?.()
                },
              }),
        }
  const context = {
    session: {
      create: async (input: Record<string, unknown>) => {
        created.push(input)
        return { id: `ses_ephemeral_${created.length}` }
      },
      remove: async (input: Record<string, unknown>) => {
        removed.push(input)
      },
    },
    plugin: {
      list: async () => ({
        data: plugins.map((plugin) => ({
          id: plugin.id,
          source: { type: "local", path: plugin.path },
          state: { status: "active" },
        })),
      }),
    },
    ...(mcp === undefined ? {} : { mcp }),
    rpc: () => ({
      status: async () => ({ state: "ready", accounts: [] }),
    }),
  } as never
  return { context, created, removed, mcpListCalls: () => mcpListCalls }
}

test("callHost openSession passes caller sessionID as parentID while preserving fenced permissions", async () => {
  const created: Array<Record<string, unknown>> = []
  const removed: Array<Record<string, unknown>> = []
  const fakeContext = {
    session: {
      create: async (input: Record<string, unknown>) => {
        created.push(input)
        return { id: "ses_ephemeral_1" }
      },
      remove: async (input: Record<string, unknown>) => {
        removed.push(input)
      },
    },
    plugin: { list: async () => ({ data: [] }) },
    rpc: () => ({}),
  } as never

  const host = callHost(fakeContext, CALLER)
  const rules = [DENY_ALL, { action: "demo.status", resource: "*", effect: "allow" as const }]
  const opened = await host.openSession({ rules, title: "fenced" })
  assert.equal(opened.sessionID, "ses_ephemeral_1")
  assert.equal(created.length, 1)
  assert.equal(created[0]?.agent, "build")
  assert.equal(created[0]?.parentID, "ses_caller_99")
  assert.deepEqual(created[0]?.permissions, rules)
  await opened.close()
  assert.deepEqual(removed, [{ sessionID: "ses_ephemeral_1" }])
})

test("callHost.status allows declared bare MCP status operation for default alias", async (t) => {
  const local = writeLocalPlugins([{ name: "docusign", operations: ["getUserInfo"] }])
  t.after(local.cleanup)

  for (const [label, response] of [
    ["data envelope", { data: [{ name: "docusign" }] }],
    ["plain array", [{ name: "docusign" }]],
  ] as const) {
    const fake = makeFakeContext(local.plugins, { mcp: { list: async () => response } })
    const host = callHost(fake.context, CALLER)
    const plugin = local.plugins[0]
    assert.ok(plugin !== undefined)
    await host.status({ package: plugin.package })
    assert.equal(fake.mcpListCalls(), 1, label)
    assert.deepEqual(
      fake.created[0]?.permissions,
      [
        DENY_ALL,
        { action: "docusign.status", resource: "*", effect: "allow" },
        { action: "docusign_getUserInfo", resource: "*", effect: "allow" },
      ],
      label,
    )
  }
})

test("callHost.status allows declared bare MCP status operation for default and non-default aliases", async (t) => {
  const local = writeLocalPlugins([{ name: "docusign", operations: ["getUserInfo"] }])
  t.after(local.cleanup)
  const fake = makeFakeContext(local.plugins, {
    mcp: { list: async () => ({ data: [{ name: "docusign" }, { name: "docusign-work" }] }) },
  })
  const host = callHost(fake.context, CALLER)
  const plugin = local.plugins[0]
  assert.ok(plugin !== undefined)
  await host.status({ package: plugin.package })
  assert.deepEqual(fake.created[0]?.permissions, [
    DENY_ALL,
    { action: "docusign.status", resource: "*", effect: "allow" },
    { action: "docusign_getUserInfo", resource: "*", effect: "allow" },
    { action: "docusign-work_getUserInfo", resource: "*", effect: "allow" },
  ])
})

test("callHost.status allows only matched non-default alias when default server is absent", async (t) => {
  const local = writeLocalPlugins([{ name: "docusign", operations: ["getUserInfo"] }])
  t.after(local.cleanup)
  const fake = makeFakeContext(local.plugins, {
    mcp: { list: async () => ({ data: [{ name: "docusign-work" }] }) },
  })
  const host = callHost(fake.context, CALLER)
  const plugin = local.plugins[0]
  assert.ok(plugin !== undefined)
  await host.status({ package: plugin.package })
  assert.deepEqual(fake.created[0]?.permissions, [
    DENY_ALL,
    { action: "docusign.status", resource: "*", effect: "allow" },
    { action: "docusign-work_getUserInfo", resource: "*", effect: "allow" },
  ])
})

test("callHost.status disambiguates MCP server prefixes against longer installed plugin IDs", async (t) => {
  const local = writeLocalPlugins([{ name: "foo", operations: ["ping"] }])
  t.after(local.cleanup)
  const foo = local.plugins[0]
  assert.ok(foo !== undefined)
  // Include a longer plugin ID ("foo-bar") reported by the host plugin list alongside "foo".
  const fake = makeFakeContext([...local.plugins, { id: "foo-bar", path: "/nonexistent/foo-bar" }], {
    mcp: {
      list: async () => ({
        data: [{ name: "foo" }, { name: "foo-bar" }, { name: "foo-bar-work" }],
      }),
    },
  })
  const host = callHost(fake.context, CALLER)

  await host.status({ package: foo.package })
  assert.deepEqual(fake.created[0]?.permissions, [
    DENY_ALL,
    { action: "foo.status", resource: "*", effect: "allow" },
    { action: "foo_ping", resource: "*", effect: "allow" },
  ])
})

test("statusRules enforces longest-prefix disambiguation directly for both foo and foo-bar", () => {
  const foo = makeCatalogPlugin("foo", ["ping"])
  assert.deepEqual(statusRules(foo, ["foo", "foo-bar"], ["default", "bar"]), [
    DENY_ALL,
    { action: "foo.status", resource: "*", effect: "allow" },
    { action: "foo_ping", resource: "*", effect: "allow" },
  ])
  const fooBarBase = makeCatalogPlugin("foobar", ["ping"])
  const fooBar: CatalogPlugin = {
    ...fooBarBase,
    manifest: { ...fooBarBase.manifest, plugin: { ...fooBarBase.manifest.plugin, name: "foo-bar" } },
  }
  assert.deepEqual(statusRules(fooBar, ["foo", "foo-bar"], ["default", "work"]), [
    DENY_ALL,
    { action: "foo-bar.status", resource: "*", effect: "allow" },
    { action: "foo-bar_ping", resource: "*", effect: "allow" },
    { action: "foo-bar-work_ping", resource: "*", effect: "allow" },
  ])
})

test("callHost.status keeps unchanged rules and skips mcp.list when no operations are declared", async (t) => {
  const local = writeLocalPlugins([{ name: "plain" }])
  t.after(local.cleanup)
  const fake = makeFakeContext(local.plugins, {
    mcp: { list: async () => ({ data: [{ name: "plain" }, { name: "plain-work" }] }) },
  })
  const host = callHost(fake.context, CALLER)
  const plugin = local.plugins[0]
  assert.ok(plugin !== undefined)
  await host.status({ package: plugin.package })
  assert.equal(fake.mcpListCalls(), 0)
  assert.deepEqual(fake.created[0]?.permissions, [
    DENY_ALL,
    { action: "plain.status", resource: "*", effect: "allow" },
  ])
})

test("callHost.status falls back safely to default alias when mcp.list is missing, throws or times out", async (t) => {
  const local = writeLocalPlugins([{ name: "docusign", operations: ["getUserInfo"] }])
  t.after(local.cleanup)
  const plugin = local.plugins[0]
  assert.ok(plugin !== undefined)
  const expected = [
    DENY_ALL,
    { action: "docusign.status", resource: "*", effect: "allow" },
    { action: "docusign_getUserInfo", resource: "*", effect: "allow" },
  ]

  // Missing context.mcp entirely.
  const noMcp = makeFakeContext(local.plugins)
  await callHost(noMcp.context, CALLER).status({ package: plugin.package })
  assert.deepEqual(noMcp.created[0]?.permissions, expected)

  // context.mcp present without list().
  const noList = makeFakeContext(local.plugins, { mcp: {} })
  await callHost(noList.context, CALLER).status({ package: plugin.package })
  assert.deepEqual(noList.created[0]?.permissions, expected)

  // list() throws synchronously.
  const syncThrow = makeFakeContext(local.plugins, {
    mcp: {
      list: () => {
        throw new Error("sync boom")
      },
    },
  })
  await callHost(syncThrow.context, CALLER).status({ package: plugin.package })
  assert.deepEqual(syncThrow.created[0]?.permissions, expected)

  // list() rejects asynchronously.
  const asyncReject = makeFakeContext(local.plugins, {
    mcp: { list: async () => Promise.reject(new Error("async boom")) },
  })
  await callHost(asyncReject.context, CALLER).status({ package: plugin.package })
  assert.deepEqual(asyncReject.created[0]?.permissions, expected)

  // list() hangs past the 5 s bound.
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const hung = makeFakeContext(local.plugins, {
    mcp: { list: () => new Promise(() => undefined) },
  })
  const pending = callHost(hung.context, CALLER).status({ package: plugin.package })
  for (let i = 0; i < 10; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  t.mock.timers.tick(5_000)
  await pending
  assert.deepEqual(hung.created[0]?.permissions, expected)
})

test("statusRules skips wildcard, malformed, duplicate and dotted operations", () => {
  const base = makeCatalogPlugin("docusign", ["getUserInfo"])
  const target: CatalogPlugin = {
    ...base,
    manifest: {
      ...base.manifest,
      methods: {
        status: {
          class: "read",
          accounts: "none",
          operations: ["getUserInfo", "get*", "get?Info", "bad op", "bad\nline", "*", "accounts.read", "getUserInfo"],
        },
      },
    },
  }
  assert.deepEqual(statusRules(target, ["docusign"], ["default"]), [
    DENY_ALL,
    { action: "docusign.status", resource: "*", effect: "allow" },
    { action: "docusign_getUserInfo", resource: "*", effect: "allow" },
  ])
})

test("callHost.status never emits wildcard rules for dotted-only operations", async (t) => {
  const local = writeLocalPlugins([{ name: "rest", operations: ["accounts.read", "users.me"] }])
  t.after(local.cleanup)
  const fake = makeFakeContext(local.plugins, {
    mcp: { list: async () => ({ data: [{ name: "rest" }, { name: "rest-work" }] }) },
  })
  const host = callHost(fake.context, CALLER)
  const plugin = local.plugins[0]
  assert.ok(plugin !== undefined)
  await host.status({ package: plugin.package })
  assert.equal(fake.mcpListCalls(), 0)
  assert.deepEqual(fake.created[0]?.permissions, [
    DENY_ALL,
    { action: "rest.status", resource: "*", effect: "allow" },
  ])
})

test("callHost.status aborts cleanly while mcp.list is pending without opening a session", async (t) => {
  const local = writeLocalPlugins([{ name: "docusign", operations: ["getUserInfo"] }])
  t.after(local.cleanup)
  const controller = new AbortController()
  const fake = makeFakeContext(local.plugins, {
    mcp: {
      list: () => {
        setImmediate(() => controller.abort(new Error("cancelled")))
        return new Promise(() => undefined)
      },
    },
  })
  const host = callHost(fake.context, CALLER)
  const plugin = local.plugins[0]
  assert.ok(plugin !== undefined)
  await assert.rejects(() => host.status({ package: plugin.package, signal: controller.signal }), /was aborted/)
  assert.equal(fake.created.length, 0)
})
