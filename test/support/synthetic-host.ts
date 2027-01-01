/**
 * The packed Catalogue fixture host over the real embedded `@opencode/sdk` 2.6.7.
 *
 * The host installs only the generated disposable synthetic target package into a private temporary OpenCode cache,
 * loads the byte-checked packed catalogue bundle as its one SDK plugin, installs the private trusted host authority
 * provider through the public registration hook before setup, and queues activation with `resume: false`. Activation
 * errors propagate, and the harness verifies that no model turn wrote session context or left the session busy. The
 * target's complete provider state, its boundary attempt trace and spent grant ids live in disposable JSON files.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { HostPrincipal } from "@we-the-rebel-alliance/plugin-contract/credentials"
import { readInstalledManifest, type InstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { HostAuthorityProvider, HostCursorStore, HostInvocation } from "../../src/host/authority.ts"
import type { HostSpendAuthority } from "../../src/spend.ts"
import {
  CATALOG_FIXTURE_CONSUMER,
  CATALOG_FIXTURE_PRINCIPAL,
  CATALOG_FIXTURE_TARGET,
  type CatalogFixtureState,
} from "../conformance/synthetic-fixture.ts"
import { writeSyntheticTargetPackage } from "./synthetic-target.ts"

export const HOST_CONSUMER = CATALOG_FIXTURE_CONSUMER
export const HOST_PRINCIPAL = CATALOG_FIXTURE_PRINCIPAL

export interface SyntheticHostGrantKey {
  readonly kid: string
  readonly publicKey: string
  readonly revoked?: readonly string[]
}

export interface SyntheticHostOptions {
  readonly catalogBundle: string
  readonly stateFile: string
  readonly traceFile: string
  readonly spentFile: string
  readonly dataHome: string
  readonly databasePath: string
  readonly grant: SyntheticHostGrantKey
  readonly cursors: HostCursorStore
  readonly grants: (installed: { readonly target: InstalledManifest }) => readonly unknown[]
  readonly catalogOptions?: Readonly<Record<string, unknown>>
  readonly principal?: HostPrincipal | null
}

export type RawRpcError = Readonly<Record<string, unknown>>
export type RpcResult = { readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly error: RawRpcError }

export interface AskedPermission {
  readonly id: string
  readonly sessionID: string
  readonly action: string
  readonly resources: unknown
  readonly decision: "once" | "always" | "reject"
  readonly raw: Record<string, unknown>
}

export interface BoundaryAttempt {
  readonly method: string
  readonly envelope: Record<string, unknown>
}

export interface SyntheticHost {
  readonly directory: string
  readonly cache: string
  readonly targetPackageRoot: string
  readonly targetInstalled: InstalledManifest
  readonly asks: readonly AskedPermission[]
  readonly invocations: readonly HostInvocation[]
  session(options?: { readonly agent?: string }): Promise<string>
  call(
    method: string,
    input: unknown,
    options?: {
      readonly sessionID?: string
      readonly answerAsk?: "once" | "always" | "reject" | false
      readonly onAsk?: (ask: AskedPermission, host: SyntheticHost) => void | Promise<void>
    },
  ): Promise<RpcResult>
  readState(): CatalogFixtureState
  readTrace(): BoundaryAttempt[]
  close(): Promise<void>
}

interface SdkHost {
  readonly sessions: {
    create(input: Record<string, unknown>): Promise<{ readonly id: string }>
    prompt(input: Record<string, unknown>): Promise<unknown>
    active(): Promise<unknown>
    context(input: { readonly sessionID: string }): Promise<unknown>
    get(input: { readonly sessionID: string }): Promise<{ readonly time?: { readonly busy?: boolean } } | undefined>
  }
  readonly permission: {
    list(input: { readonly sessionID: string }): Promise<readonly Record<string, unknown>[]>
    reply(input: { readonly sessionID: string; readonly requestID: string; readonly decision: "once" | "always" | "reject" }): Promise<void>
  }
  readonly rpc: { call(input: Record<string, unknown>): Promise<{ readonly output?: unknown }> }
  readonly plugin: {
    list(input?: unknown): Promise<unknown>
  }
  close(): Promise<void>
}

interface Definition {
  readonly id: string
  setup(context: unknown): unknown
}

const here = fileURLToPath(new URL("../..", import.meta.url))
const contractDist = join(here, "node_modules", "@we-the-rebel-alliance", "plugin-contract", "dist")
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let sharedCache: string | undefined
let sharedInstalled: InstalledManifest | undefined
let sharedTargetRoot: string | undefined

function prepareCache(): { readonly cache: string; readonly targetRoot: string; readonly installed: InstalledManifest } {
  if (sharedCache !== undefined && sharedInstalled !== undefined && sharedTargetRoot !== undefined) {
    return { cache: sharedCache, targetRoot: sharedTargetRoot, installed: sharedInstalled }
  }
  const cache = mkdtempSync(join(tmpdir(), "catalog-fixture-cache-"))
  process.env.XDG_CACHE_HOME = cache
  const generation = join(cache, "opencode", "npm", `${CATALOG_FIXTURE_TARGET.package}@latest`, "1")
  const targetRoot = writeSyntheticTargetPackage(generation)
  for (const dist of [join(generation, "dist"), join(generation, "node_modules", "dist")]) cpSync(contractDist, dist, { recursive: true })
  const parsed = readInstalledManifest(targetRoot)
  if (!parsed.ok) throw new Error(`the disposable synthetic target does not install: ${parsed.problems.join("; ")}`)
  process.once("exit", () => rmSync(cache, { recursive: true, force: true }))
  sharedCache = cache
  sharedInstalled = parsed.value
  sharedTargetRoot = targetRoot
  return { cache, targetRoot, installed: parsed.value }
}

async function waitFor<T>(read: () => Promise<T | undefined>, ms: number, settled: () => boolean): Promise<T | undefined> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (settled()) return undefined
    const value = await read()
    if (value !== undefined) return value
    await sleep(10)
  }
  return undefined
}

function withOptions(context: unknown, options: Readonly<Record<string, unknown>>): unknown {
  return new Proxy(context as Record<PropertyKey, unknown>, {
    get(target, property, receiver) {
      if (property === "options") {
        return { ...(Reflect.get(target, property, receiver) as Record<string, unknown> | undefined), ...options }
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

function rawErrorValue(value: unknown, where: string, active = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value
  const kind = typeof value
  if (kind === "string" || kind === "boolean" || kind === "number") return value
  if (kind !== "object") throw new Error(`unclassified RPC error field ${where}: ${kind}`)
  const target = value as object
  if (active.has(target)) throw new Error(`unclassified RPC error cycle at ${where}`)
  active.add(target)
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) throw new Error(`unclassified RPC error array prototype at ${where}`)
      const copy: unknown[] = []
      for (const key of Reflect.ownKeys(value)) {
        if (key === "length") continue
        if (typeof key === "symbol") {
          const descriptor = Object.getOwnPropertyDescriptor(value, key)
          if (descriptor?.enumerable === true) throw new Error(`unclassified RPC error symbol at ${where}`)
          continue
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, key)
        if (descriptor === undefined || !("value" in descriptor)) {
          throw new Error(`unclassified RPC error accessor at ${where}.${key}`)
        }
        Object.defineProperty(copy, key, {
          value: rawErrorValue(descriptor.value, `${where}.${key}`, active),
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      return copy
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) throw new Error(`unclassified RPC error object prototype at ${where}`)
    const copy: Record<string, unknown> = {}
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key === "symbol") {
        const descriptor = Object.getOwnPropertyDescriptor(value, key)
        if (descriptor?.enumerable === true) throw new Error(`unclassified RPC error symbol at ${where}`)
        continue
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (descriptor === undefined || !("value" in descriptor)) {
        throw new Error(`unclassified RPC error accessor at ${where}.${key}`)
      }
      Object.defineProperty(copy, key, {
        value: rawErrorValue(descriptor.value, `${where}.${key}`, active),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return copy
  } finally {
    active.delete(target)
  }
}

function captureRawRpcError(error: unknown): RawRpcError {
  if (typeof error !== "object" || error === null || Array.isArray(error)) {
    throw new Error(`unclassified RPC failure response: ${typeof error}`)
  }
  const raw: Record<string, unknown> = {}
  for (const key of Reflect.ownKeys(error)) {
    if (typeof key === "symbol") {
      const descriptor = Object.getOwnPropertyDescriptor(error, key)
      if (descriptor?.enumerable === true) throw new Error("unclassified RPC error symbol property")
      continue
    }
    if (key === "stack") continue
    const descriptor = Object.getOwnPropertyDescriptor(error, key)
    if (descriptor === undefined) continue
    if (!("value" in descriptor)) throw new Error(`unclassified RPC error accessor ${key}`)
    Object.defineProperty(raw, key, {
      value: rawErrorValue(descriptor.value, `error.${key}`),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return raw
}

/** Start one isolated packed-catalogue host with the disposable synthetic target and a durable file state. */
export async function startSyntheticHost(options: SyntheticHostOptions): Promise<SyntheticHost> {
  const prepared = prepareCache()
  mkdirSync(options.dataHome, { recursive: true })
  mkdirSync(join(options.databasePath, ".."), { recursive: true })
  const directory = mkdtempSync(join(tmpdir(), "catalog-fixture-project-"))
  const previousDataHome = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = options.dataHome
  const principal = options.principal === undefined ? HOST_PRINCIPAL : options.principal
  const grants = options.grants({ target: prepared.installed })
  const invocations: HostInvocation[] = []
  const authorityProvider: HostAuthorityProvider = {
    authorize(invocation) {
      invocations.push(invocation)
      if (principal === null) return undefined
      const spend: HostSpendAuthority = {
        ceiling: { usd_micros: 100000 },
        ...(invocation.phase === "commit" ? { bound: { usd_micros: 25000 } } : {}),
      }
      return {
        principal,
        grants,
        destination: { id: "personal", kind: "personal", authorized: true },
        cursors: options.cursors,
        spend,
      }
    },
  }
  const config = {
    plugins: [
      {
        package: CATALOG_FIXTURE_TARGET.package,
        options: {
          accounts: {
            work: { mode: "synthetic", label: "Work synthetic profile" },
            personal: { mode: "synthetic", label: "Personal synthetic profile" },
          },
          grant: {
            kid: options.grant.kid,
            publicKey: options.grant.publicKey,
            ...(options.grant.revoked === undefined ? {} : { revoked: options.grant.revoked }),
          },
          stateFile: options.stateFile,
          traceFile: options.traceFile,
          spentFile: options.spentFile,
        },
      },
    ],
  }

  let host: SdkHost | undefined
  try {
    const sdk = (await import("@opencode/sdk")) as { readonly OpenCode: { create(input: Record<string, unknown>): Promise<SdkHost> } }
    const catalogModule = (await import(pathToFileURL(options.catalogBundle).href)) as {
      readonly default: Definition
      readonly createHostAuthorityRegistration?: (provider: HostAuthorityProvider) => { install(context: object): void }
    }
    const definition = catalogModule.default
    let active = false
    let setupError: string | undefined
    const wrapper: Definition = {
      id: definition.id,
      async setup(context) {
        try {
          const pluginContext = withOptions(context, options.catalogOptions ?? {})
          if (typeof catalogModule.createHostAuthorityRegistration !== "function") {
            throw new Error("the built catalogue does not export createHostAuthorityRegistration")
          }
          catalogModule.createHostAuthorityRegistration(authorityProvider).install(pluginContext as object)
          const cleanup = await definition.setup(pluginContext)
          active = true
          return cleanup
        } catch (error) {
          setupError = error instanceof Error ? error.message : String(error)
          throw error
        }
      },
    }
    host = await sdk.OpenCode.create({
      plugins: [wrapper],
      config: { directory, content: JSON.stringify(config) },
      app: { name: "opencode", version: "2.6.7" },
      database: { path: options.databasePath },
      models: { fetch: false },
      fs: { filewatcher: false },
      log: { level: "error", emit: () => undefined },
    })

    const activation = await host.sessions.create({ location: { directory }, agent: "build", permissions: [] })
    await host.sessions.prompt({ sessionID: activation.id, text: "activate the packed catalogue fixture host", delivery: "queue", resume: false })
    const until = Date.now() + 30_000
    for (;;) {
      if (setupError !== undefined) throw new Error(`the packed catalogue setup failed: ${setupError}`)
      if (active) break
      const listed = await host.plugin.list({ location: { directory } })
      const data = Array.isArray(listed)
        ? listed
        : Array.isArray((listed as { readonly data?: unknown })?.data)
          ? ((listed as { readonly data: readonly unknown[] }).data)
          : []
      const catalog = data.find((entry) => (entry as { readonly id?: unknown })?.id === definition.id) as
        | { readonly id?: string; readonly state?: { readonly status?: string; readonly error?: string } }
        | undefined
      if (catalog?.state?.status === "failed") throw new Error(`the packed catalogue setup failed: ${catalog.state.error ?? "unknown error"}`)
      if (catalog?.state?.status === "active") break
      if (Date.now() > until) throw new Error(`the packed catalogue did not activate: ${JSON.stringify(catalog)}`)
      await sleep(25)
    }
    if (setupError !== undefined) throw new Error(`the packed catalogue setup failed: ${setupError}`)
    await sleep(100)
    const activeSessions = await host.sessions.active()
    const context = await host.sessions.context({ sessionID: activation.id })
    const sessionInfo = await host.sessions.get({ sessionID: activation.id })
    const sessionRunning = activeSessions !== null && typeof activeSessions === "object" && Object.hasOwn(activeSessions, activation.id)
    const contextCount = Array.isArray(context) ? context.length : 0
    if (sessionRunning || contextCount > 0 || sessionInfo?.time?.busy === true) {
      throw new Error("the model-free activation unexpectedly started a model turn")
    }

    const asks: AskedPermission[] = []
    const session = async (sessionOptions: { readonly agent?: string } = {}): Promise<string> => {
      const created = await host!.sessions.create({
        location: { directory },
        permissions: [],
        agent: sessionOptions.agent ?? "build",
      })
      return created.id
    }
    const readState = (): CatalogFixtureState => JSON.parse(readFileSync(options.stateFile, "utf8")) as CatalogFixtureState
    const readTrace = (): BoundaryAttempt[] => {
      const text = readFileSync(options.traceFile, "utf8").trim()
      if (text === "") return []
      return text.split("\n").map((line) => JSON.parse(line) as BoundaryAttempt)
    }
    const call: SyntheticHost["call"] = async (method, input, callOptions = {}) => {
      const sessionID = callOptions.sessionID ?? (await session())
      let settled = false
      const pending = host!.rpc
        .call({ rpcID: definition.id, method, input: { sessionID, input }, location: { directory } })
        .then(
          (answer): RpcResult => ({ ok: true, output: answer.output }),
          (error: unknown): RpcResult => ({ ok: false, error: captureRawRpcError(error) }),
        )
        .finally(() => {
          settled = true
        })
      if (callOptions.answerAsk === undefined || callOptions.answerAsk === false) return await pending
      const found = await waitFor(
        async () => (await host!.permission.list({ sessionID })).find((request) => request["action"] === `${definition.id}.${method}`),
        5_000,
        () => settled,
      )
      if (found === undefined) {
        const result = await pending
        throw new Error(`expected a permission ask for ${definition.id}.${method}, but the call completed with ${JSON.stringify(result)}`)
      }
      const decision = callOptions.answerAsk === "reject" ? "reject" : callOptions.answerAsk === "always" ? "always" : "once"
      const ask: AskedPermission = {
        id: String(found["id"]),
        sessionID,
        action: String(found["action"]),
        resources: found["resources"],
        decision,
        raw: JSON.parse(JSON.stringify(found)) as Record<string, unknown>,
      }
      asks.push(ask)
      try {
        await callOptions.onAsk?.(ask, api)
      } catch (error) {
        await host!.permission.reply({ sessionID, requestID: ask.id, decision: "reject" }).catch(() => undefined)
        await pending.catch(() => undefined)
        throw error
      }
      await host!.permission.reply({ sessionID, requestID: ask.id, decision })
      return await pending
    }
    const api: SyntheticHost = {
      directory,
      cache: prepared.cache,
      targetPackageRoot: prepared.targetRoot,
      targetInstalled: prepared.installed,
      asks,
      invocations,
      session,
      call,
      readState,
      readTrace,
      async close() {
        await host?.close().catch(() => undefined)
        rmSync(directory, { recursive: true, force: true })
      },
    }
    return api
  } catch (error) {
    await host?.close().catch(() => undefined)
    rmSync(directory, { recursive: true, force: true })
    throw error
  } finally {
    if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previousDataHome
  }
}
