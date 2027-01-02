/**
 * The real OpenCode 2.6.7 host for the catalog's host tests.
 *
 * The harness lays five real plugins into a temporary OpenCode cache: the contract's Harbour, Glyph and Trellis
 * examples, the Brass test target and the synthetic Slate dynamic-account target. It starts the embedded
 * `@opencode/sdk` host with them in its config and loads the catalogue bundle (the checkout `dist/index.js` by default,
 * or an extracted packed bundle when a test asks) as an SDK plugin. Trellis is the contract's own package whose events source declares
 * `category: chat`, so the listing has one real source category to carry through. The harness then drives the catalog
 * over the real RPC door, answers a permission ask where an app would, and records the events the catalog emits.
 *
 * `XDG_CACHE_HOME` must be set before `@opencode/util` is first imported, because OpenCode reads its cache root once at
 * module load. The harness therefore imports the SDK and the catalog's bundle dynamically, after it has made the
 * temporary cache; nothing above it imports either statically.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { inspect } from "node:util"
import type { HostPrincipal } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { readInstalledManifest, type InstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { HostAuthorityProvider, HostInvocation } from "../../src/host/authority.ts"
import type { HostSpendAuthority } from "../../src/spend.ts"
import { memoryCursorStore } from "../support/cursors.ts"

/** The packages the harness installs and configures. */
export const PACKAGES = {
  harbour: "@we-the-rebel-alliance/harbour-plugin",
  glyph: "@we-the-rebel-alliance/glyph-plugin",
  brass: "@we-the-rebel-alliance/brass-plugin",
  trellis: "@we-the-rebel-alliance/trellis-plugin",
  slate: "@we-the-rebel-alliance/slate-plugin",
} as const

/** The verified host caller the catalog sees when a host test does not name one. */
export const HOST_PRINCIPAL_ID = "mailto:catalog-host@example.test"
export const HOST_TENANT_ID = "acc_catalog_host"
export const HOST_PRINCIPAL: HostPrincipal = {
  actor: { kind: "person", id: HOST_PRINCIPAL_ID },
  owner: { kind: "account", id: HOST_TENANT_ID },
}

/** The host public key the Brass test target verifies action grants with. */
interface GrantKey {
  readonly kid: string
  readonly publicKey: string
  readonly revoked?: readonly string[]
}

/** One RPC answer, or the contract code the host reported. */
type RpcResult = { readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly code: string; readonly message: string }

/** A test's handle on the running host. */
export interface Harness {
  /** The project directory the host runs in. */
  readonly directory: string
  /** The temporary OpenCode cache the packages are installed in. */
  readonly cache: string
  /** The actual OpenCode plugin context the wrapped catalogue was set up with, for real-reader compatibility checks. */
  readonly context: unknown
  /** A fresh session; the default names the `build` agent, and `{}` names none. */
  session(options?: { readonly agent?: string }): Promise<string>
  /** Call one catalog RPC method; `answerAsk` answers the confirmation ask an app would answer. */
  call(method: string, input: unknown, options?: { readonly sessionID?: string; readonly answerAsk?: boolean | "once" | "always" | "reject" }): Promise<RpcResult>
  /** Call one installed target's own RPC method through the host, to inspect its state after a denial. */
  callPlugin(rpcID: string, method: string, input: unknown): Promise<RpcResult>
  /** Add one SDK plugin to the running host, as an install would change the inventory. */
  addPlugin(): Promise<void>
  /** The host's `/api/event` stream, filtered to the types named. */
  events(types: readonly string[]): AsyncIterable<{ readonly type: string; readonly data?: unknown }>
  /** Close the host and remove the temporary cache. */
  close(): Promise<void>
}

/** The piece of the SDK host the harness uses. */
interface SdkHost {
  readonly sessions: {
    create(input: Record<string, unknown>): Promise<{ readonly id: string }>
    prompt(input: Record<string, unknown>): Promise<unknown>
  }
  readonly rpc: { call(input: Record<string, unknown>): Promise<{ readonly output?: unknown }> }
  readonly permission: {
    list(input: { readonly sessionID: string }): Promise<readonly { readonly id: string; readonly action: string }[]>
    reply(input: { readonly sessionID: string; readonly requestID: string; readonly decision: "once" | "always" | "reject" }): Promise<void>
  }
  readonly events: { subscribe(options: { readonly types?: readonly string[]; readonly signal?: AbortSignal }): AsyncIterable<{ readonly type: string; readonly data?: unknown }> }
  readonly plugin: ((plugin: { readonly id: string; setup(): void }) => Promise<void>) & { list(input?: unknown): Promise<{ readonly data: readonly unknown[] }> }
  close(): Promise<void>
}

/** A plugin definition, as the catalog's bundle exports it. */
interface Definition {
  readonly id: string
  setup(context: unknown): unknown
}

const here = fileURLToPath(new URL("../..", import.meta.url))
const contractDist = join(here, "node_modules", "@we-the-rebel-alliance", "plugin-contract", "dist")
const examples = join(here, "test", "fixtures", "contract-examples")

/**
 * Install one package into the OpenCode 2.6.7 cache, with the contract's dist beside it as the examples expect.
 *
 * The contract's examples import `../../dist/<module>.js`, the layout of the contract's own repository, where an example
 * sits at `<root>/examples/<name>`. A scoped package sits at `<generation>/node_modules/@scope/<name>`, one level deeper,
 * so the dist is placed at both `<generation>/dist` and `<generation>/node_modules/dist`; either import resolves.
 */
function install(cache: string, name: string, source: string): void {
  const generation = join(cache, "opencode", "npm", `${name}@latest`, "1")
  mkdirSync(join(generation, "node_modules"), { recursive: true })
  cpSync(source, join(generation, "node_modules", name), { recursive: true })
  for (const dist of [join(generation, "dist"), join(generation, "node_modules", "dist")]) {
    if (!existsSync(dist)) cpSync(contractDist, dist, { recursive: true })
  }
}

/** Wait up to `ms` for `read` to answer a value. */
async function waitFor<T>(read: () => Promise<T | undefined>, ms: number): Promise<T | undefined> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const value = await read()
    if (value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return undefined
}

/** The one temporary cache this process uses, packed once with the three packages. */
let sharedCache: string | undefined

/**
 * Lay the packages into the temporary OpenCode cache, once per process.
 *
 * OpenCode reads its cache root when `@opencode/util` first loads, so the environment must be set before the SDK is
 * imported and stays for the process. A second host in the same test file shares the cache; only the project directory
 * and the host instance are per call.
 */
function prepareCache(): string {
  if (sharedCache !== undefined) return sharedCache
  const cache = mkdtempSync(join(tmpdir(), "catalog-cache-"))
  process.env.XDG_CACHE_HOME = cache
  install(cache, PACKAGES.harbour, join(examples, "integration"))
  install(cache, PACKAGES.glyph, join(examples, "tools"))
  install(cache, PACKAGES.brass, join(here, "test", "fixtures", "brass-plugin"))
  install(cache, PACKAGES.slate, join(here, "test", "fixtures", "slate-plugin"))
  install(cache, PACKAGES.trellis, join(examples, "mcp"))
  process.once("exit", () => rmSync(cache, { recursive: true, force: true }))
  sharedCache = cache
  return cache
}

/**
 * A context whose `options` are the catalog options under test (access only). It never invents a principal or a
 * grant authority; host authority is installed only through the private registration hook.
 */
function withOptions(context: unknown, options: Readonly<Record<string, unknown>>): unknown {
  return new Proxy(context as Record<PropertyKey, unknown>, {
    get(target, property, receiver) {
      if (property === "options") return { ...(Reflect.get(target, property, receiver) as Record<string, unknown> | undefined), ...options }
      return Reflect.get(target, property, receiver)
    },
  })
}

/** The installed targets a grant names, read after the harness lays them into the cache. */
export interface InstalledTargets {
  readonly harbour: InstalledManifest
  readonly brass: InstalledManifest
  readonly slate: InstalledManifest
}

/** Start the real host with the installed packages and the catalogue bundle. */
export async function startHost(options: {
  readonly grant: GrantKey
  readonly catalogOptions?: Readonly<Record<string, unknown>>
  /** The verified principal the trusted host authority provider returns, or null for an unverified refusal. */
  readonly principal?: HostPrincipal | null
  /** The current grants the trusted host authority provider returns; never placed in plugin options. */
  readonly grants?: (installed: InstalledTargets) => readonly unknown[]
  /** The host spending authority for paid actions; defaults to a finite ceiling and a commit bound. */
  readonly spend?: HostSpendAuthority | ((invocation: HostInvocation) => HostSpendAuthority | undefined)
  /** Install the private trusted host authority provider before setup; false proves production fail-closed. */
  readonly installAuthority?: boolean
  /** The catalogue bundle to load; defaults to the checkout `dist/index.js`, tests may pass an extracted packed bundle. */
  readonly catalogBundle?: string
}): Promise<Harness> {
  const cache = prepareCache()
  const directory = mkdtempSync(join(tmpdir(), "catalog-project-"))

  try {
    const installed = (name: string): InstalledManifest => {
      const parsed = readInstalledManifest(join(cache, "opencode", "npm", `${name}@latest`, "1", "node_modules", name))
      if (!parsed.ok) throw new Error(`${name} does not install: ${parsed.problems.join("; ")}`)
      return parsed.value
    }
    const catalogOptions = { ...(options.catalogOptions ?? {}) }
    const principal = options.principal === undefined ? HOST_PRINCIPAL : options.principal
    const grants = options.grants === undefined ? [] : options.grants({ harbour: installed(PACKAGES.harbour), brass: installed(PACKAGES.brass), slate: installed(PACKAGES.slate) })
    const cursors = memoryCursorStore()
    const authorityProvider: HostAuthorityProvider = {
      authorize(invocation) {
        if (principal === null) return undefined
        const spend =
          typeof options.spend === "function"
            ? options.spend(invocation)
            : (options.spend ?? { ceiling: { usd_micros: 100000 }, ...(invocation.phase === "commit" ? { bound: { usd_micros: 25000 } } : {}) })
        return {
          principal,
          grants,
          destination: { id: "personal", kind: "personal", authorized: true },
          cursors,
          ...(spend === undefined ? {} : { spend }),
          // Synthetic ledger, independent of the target's public receipt.
          measureAction: () => ({ callID: invocation.callID, planId: invocation.planId, usd_micros: 3000 }),
        }
      },
    }

    const config = {
      plugins: [
        { package: PACKAGES.harbour, options: { accounts: { work: { workspace: "research" }, personal: { workspace: "home" } } } },
        { package: PACKAGES.glyph, options: {} },
        { package: PACKAGES.brass, options: { grant: { kid: options.grant.kid, publicKey: options.grant.publicKey, ...(options.grant.revoked === undefined ? {} : { revoked: options.grant.revoked }) } } },
        { package: PACKAGES.slate, options: { accounts: { work: { mode: "interactive" }, personal: { mode: "broker", access: "write" } }, grant: { kid: options.grant.kid, publicKey: options.grant.publicKey, ...(options.grant.revoked === undefined ? {} : { revoked: options.grant.revoked }) } } },
        { package: PACKAGES.trellis, options: {} },
      ],
    }

    // After this point @opencode/util may be imported, so the temporary cache above is the one it reads.
    const sdk = (await import("@opencode/sdk")) as { readonly OpenCode: { create(options: Record<string, unknown>): Promise<SdkHost> } }
    const catalogBundle = options.catalogBundle ?? join(here, "dist", "index.js")
    const catalogModule = (await import(pathToFileURL(catalogBundle).href)) as {
      readonly default: Definition
      readonly createHostAuthorityRegistration?: (provider: HostAuthorityProvider) => { install(context: object): void }
    }
    const definition = catalogModule.default

    let active = false
    let failure: string | undefined
    let hostContext: unknown
    const wrapper: Definition = {
      id: definition.id,
      async setup(context) {
        try {
          hostContext = context
          const pluginContext = withOptions(context, catalogOptions)
          if (options.installAuthority !== false) {
            if (typeof catalogModule.createHostAuthorityRegistration !== "function") {
              throw new Error("the built catalog does not export createHostAuthorityRegistration")
            }
            catalogModule.createHostAuthorityRegistration(authorityProvider).install(pluginContext as object)
          }
          const cleanup = await definition.setup(pluginContext)
          active = true
          return cleanup
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error)
          throw error
        }
      },
    }

    const host = await sdk.OpenCode.create({
      plugins: [wrapper],
      config: { directory, content: JSON.stringify(config) },
      app: { name: "opencode", version: "2.6.7" },
      // Host logs are off unless the test run asks for them, so a failure can be read without changing the harness.
      log: {
        level: process.env.CATALOG_HOST_LOG === "1" ? "debug" : "error",
        emit: (entry: { readonly level: string; readonly message: string; readonly attributes?: unknown; readonly cause?: unknown }) => {
          if (process.env.CATALOG_HOST_LOG === "1") console.error(`[host ${entry.level}] ${entry.message}`, entry.attributes ?? "", inspect(entry.cause ?? "", { depth: 6 }))
        },
      },
    })

    const activation = await host.sessions.create({ location: { directory }, agent: "build", permissions: [] })
    await host.sessions.prompt({ sessionID: activation.id, text: "activate the catalog", delivery: "queue" }).catch(() => undefined)
    // The kit's activation wait is the one the conformance host uses; the harness still starts its own host because
    // `createHost` cannot configure the installed target packages or answer a commit's permission ask.
    const { waitForActivation } = (await import("@we-the-rebel-alliance/plugin-contract/kit")) as {
      readonly waitForActivation: (options: { readonly isActive: () => boolean; readonly timeoutMs?: number }) => Promise<void>
    }
    try {
      await waitForActivation({ isActive: () => active, timeoutMs: 20_000 })
    } catch {
      await host.close().catch(() => undefined)
      throw new Error(`the catalog did not become active: ${failure ?? "no setup error was recorded"}`)
    }

    const session = async (sessionOptions: { readonly agent?: string } = { agent: "build" }): Promise<string> => {
      const created = await host.sessions.create({
        location: { directory },
        permissions: [],
        ...(sessionOptions.agent === undefined ? {} : { agent: sessionOptions.agent }),
      })
      return created.id
    }

    const call = async (method: string, input: unknown, callOptions: { readonly sessionID?: string; readonly answerAsk?: boolean | "once" | "always" | "reject" } = {}): Promise<RpcResult> => {
      const sessionID = callOptions.sessionID ?? (await session())
      const pending = host.rpc
        .call({ rpcID: definition.id, method, input: { sessionID, input }, location: { directory } })
        .then((answer): RpcResult => ({ ok: true, output: answer.output }), (error: unknown): RpcResult => {
          const record = typeof error === "object" && error !== null ? (error as { readonly message?: unknown; readonly data?: { readonly code?: unknown } }) : {}
          const data = record.data ?? {}
          return { ok: false, code: typeof data.code === "string" ? data.code : "UNAVAILABLE", message: typeof record.message === "string" ? record.message : String(error) }
        })
      if (callOptions.answerAsk === undefined || callOptions.answerAsk === false) return await pending
      const ask = await Promise.race([
        waitFor(async () => (await host.permission.list({ sessionID })).find((request) => request.action === `${definition.id}.${method}`), 5_000),
        pending.then(() => undefined, () => undefined),
      ])
      const decision = callOptions.answerAsk === "reject" ? "reject" : callOptions.answerAsk === "always" ? "always" : "once"
      if (ask !== undefined) await host.permission.reply({ sessionID, requestID: ask.id, decision })
      return await pending
    }

    const callPlugin = async (rpcID: string, method: string, input: unknown): Promise<RpcResult> => {
      const sessionID = (await host.sessions.create({
        location: { directory },
        agent: "build",
        permissions: [{ action: `${rpcID}.${method}`, resource: "*", effect: "allow" }],
      })).id
      try {
        const answer = await host.rpc.call({ rpcID, method, input: { sessionID, input }, location: { directory } })
        return { ok: true, output: answer.output }
      } catch (error: unknown) {
        const record = typeof error === "object" && error !== null ? (error as { readonly message?: unknown; readonly data?: { readonly code?: unknown } }) : {}
        const data = record.data ?? {}
        return { ok: false, code: typeof data.code === "string" ? data.code : "UNAVAILABLE", message: typeof record.message === "string" ? record.message : String(error) }
      }
    }

    return {
      directory,
      cache,
      context: hostContext,
      session,
      call,
      callPlugin,
      async addPlugin() {
        await host.plugin({ id: "added", setup() {} })
      },
      events(types) {
        return host.events.subscribe({ types: [...types] })
      },
      async close() {
        await host.close().catch(() => undefined)
        rmSync(directory, { recursive: true, force: true })
      },
    }
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
}
