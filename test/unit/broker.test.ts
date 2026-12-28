/** Broker host session-parenting, ephemeral status marker and fenced status permission rule tests. */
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
    readonly mcpList?: () => Promise<unknown>
  } = {},
) {
  const created: Array<Record<string, unknown>> = []
  const removed: Array<Record<string, unknown>> = []
  let mcpListCalls = 0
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
    ...(options.mcpList === undefined
      ? {}
      : {
          mcp: {
            list: () => {
              mcpListCalls += 1
              return options.mcpList?.()
            },
          },
        }),
    rpc: () => ({
      status: async () => ({ state: "ready", accounts: [] }),
    }),
  } as never
  return { context, created, removed, mcpListCalls: () => mcpListCalls }
}

test("callHost openSession passes caller sessionID as parentID without forcing metadata", async () => {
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
  assert.equal(Object.hasOwn(created[0] ?? {}, "metadata"), false)
  assert.deepEqual(created[0]?.permissions, rules)
  await opened.close()
  assert.deepEqual(removed, [{ sessionID: "ses_ephemeral_1" }])
})

test("callHost openSession forwards explicit ephemeral metadata when requested", async () => {
  const created: Array<Record<string, unknown>> = []
  const fakeContext = {
    session: {
      create: async (input: Record<string, unknown>) => {
        created.push(input)
        return { id: "ses_ephemeral_2" }
      },
      remove: async () => undefined,
    },
    plugin: { list: async () => ({ data: [] }) },
    rpc: () => ({}),
  } as never

  const host = callHost(fakeContext, CALLER)
  const rules = [DENY_ALL, { action: "demo.feed", resource: "*", effect: "allow" as const }]
  const opened = await host.openSession({ rules, title: "fenced read", metadata: { ephemeral: true } })
  assert.equal(opened.sessionID, "ses_ephemeral_2")
  assert.equal(created.length, 1)
  assert.equal(created[0]?.agent, "build")
  assert.equal(created[0]?.parentID, "ses_caller_99")
  assert.deepEqual(created[0]?.metadata, { ephemeral: true })
  assert.deepEqual(created[0]?.permissions, rules)
  await opened.close()
})

test("callHost.status allows declared bare MCP status operation only for the default server and skips mcp.list", async (t) => {
  const local = writeLocalPlugins([
    { name: "docusign", operations: ["getUserInfo"] },
    { name: "google", operations: ["getUserInfo"] },
  ])
  t.after(local.cleanup)

  const fake = makeFakeContext(local.plugins, {
    mcpList: async () => ({
      data: [{ name: "docusign" }, { name: "docusign-work" }, { name: "google" }, { name: "google-drive" }],
    }),
  })
  const host = callHost(fake.context, CALLER)
  const docusign = local.plugins[0]
  const google = local.plugins[1]
  assert.ok(docusign !== undefined && google !== undefined)

  await host.status({ package: docusign.package })
  await host.status({ package: google.package })

  assert.equal(fake.mcpListCalls(), 0)
  assert.deepEqual(fake.created[0]?.permissions, [
    DENY_ALL,
    { action: "docusign.status", resource: "*", effect: "allow" },
    { action: "docusign_getUserInfo", resource: "*", effect: "allow" },
  ])
  assert.deepEqual(fake.created[1]?.permissions, [
    DENY_ALL,
    { action: "google.status", resource: "*", effect: "allow" },
    { action: "google_getUserInfo", resource: "*", effect: "allow" },
  ])
})

test("callHost.status marks status probe sessions with metadata.ephemeral true", async (t) => {
  const local = writeLocalPlugins([{ name: "docusign", operations: ["getUserInfo"] }])
  t.after(local.cleanup)
  const fake = makeFakeContext(local.plugins)
  const host = callHost(fake.context, CALLER)
  const plugin = local.plugins[0]
  assert.ok(plugin !== undefined)

  await host.status({ package: plugin.package })
  assert.equal(fake.created.length, 1)
  assert.equal(fake.created[0]?.agent, "build")
  assert.equal(fake.created[0]?.parentID, "ses_caller_99")
  assert.equal(fake.created[0]?.title, "catalog reads docusign's status")
  assert.deepEqual(fake.created[0]?.metadata, { ephemeral: true })
  assert.deepEqual(fake.removed, [{ sessionID: "ses_ephemeral_1" }])
})

test("callHost.status keeps unchanged rules when no operations are declared", async (t) => {
  const local = writeLocalPlugins([{ name: "plain" }])
  t.after(local.cleanup)
  const fake = makeFakeContext(local.plugins, {
    mcpList: async () => ({ data: [{ name: "plain" }, { name: "plain-work" }] }),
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

test("statusRules skips malformed, wildcard, duplicate, oversized, leading-non-letter and dotted operations", () => {
  const base = makeCatalogPlugin("docusign", ["getUserInfo"])
  const oversized = `a${"b".repeat(200)}`
  const target: CatalogPlugin = {
    ...base,
    manifest: {
      ...base.manifest,
      methods: {
        status: {
          class: "read",
          accounts: "none",
          operations: [
            "",
            "getUserInfo",
            "get_user-2",
            "get*",
            "get?Info",
            "bad op",
            "bad\nline",
            "*",
            "1leadingDigit",
            "_leadingUnderscore",
            "-leadingHyphen",
            oversized,
            "accounts.read",
            "getUserInfo",
          ],
        },
      },
    },
  }
  assert.deepEqual(statusRules(target), [
    DENY_ALL,
    { action: "docusign.status", resource: "*", effect: "allow" },
    { action: "docusign_getUserInfo", resource: "*", effect: "allow" },
    { action: "docusign_get_user-2", resource: "*", effect: "allow" },
  ])
})

test("callHost.status never emits wildcard rules for dotted-only operations", async (t) => {
  const local = writeLocalPlugins([{ name: "rest", operations: ["accounts.read", "users.me"] }])
  t.after(local.cleanup)
  const fake = makeFakeContext(local.plugins, {
    mcpList: async () => ({ data: [{ name: "rest" }, { name: "rest-work" }] }),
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
