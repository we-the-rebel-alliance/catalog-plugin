/**
 * The catalog's host: the one place the plugin reaches OpenCode for a brokered call.
 *
 * A broker call runs through the contract's `ReadHost`: a session whose rules are exactly the grant's, a read of the
 * target plugin's own `status`, and one RPC call to the target. The handler adds the trusted server-side read policy
 * attachment; this module implements the three transport calls over the public `@opencode/plugin` 2.6.7 context:
 *
 * - `openSession` creates a session with the fenced rules and the caller's agent, and removes it afterwards;
 * - `status` calls the target's `status` in a session that allows only that method;
 * - `call` posts the target's method with `{ sessionID, input }`, and with `{ grant, consumer }` beside them for an act
 *   commit, to the target's RPC id.
 *
 * The target's id is its manifest's `plugin.name`, read from the package on disk, never from the request. The catalog
 * holds no session, no plan and no grant beyond one call.
 */
import type { Plugin } from "@opencode/plugin"
import { DENY_ALL, accountProblem, serverOf, toolAction, type PermissionRule } from "@we-the-rebel-alliance/plugin-contract/access"
import { listInstalledPlugins, type CatalogListing, type CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import { SourceError } from "@we-the-rebel-alliance/plugin-contract/events"
import type { ReadHost } from "@we-the-rebel-alliance/plugin-contract/read"
import type { MethodCall as ContractMethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { closeSessionBounded, fireAndForgetClose, readAbortedError } from "../timeout.ts"

/** One RPC method of a target plugin, called with the envelope OpenCode's RPC door takes. */
type MethodCall = (envelope: unknown, options?: { readonly signal?: AbortSignal }) => Promise<unknown>

/**
 * A broker call's host, bound to the agent of the session that asked for it. `listing` and `installed` read the host's
 * installed plugins once per call; `openSession`, `status` and `call` are the contract's `ReadHost`, so `read` and `act`
 * drive a target exactly as they drive an embedded plugin.
 */
export interface CallHost extends Omit<ReadHost, "policy"> {
  /** The target's own `status` answer, read through the RPC door. Required: the catalog always has it. */
  status(request: { readonly package: string; readonly signal?: AbortSignal }): Promise<unknown>
  /** The installed packages, validated, hashed and with every package that could not be read beside them. */
  listing(): Promise<CatalogListing>
  /** One installed package, or undefined when no installed package carries that name. */
  installed(packageName: string): Promise<CatalogPlugin | undefined>
}

/** Maximum time to wait for `context.mcp.list()` when resolving aliases for a target's status session. */
const MCP_LIST_TIMEOUT_MS = 5_000

/** Characters never permitted in a status operation name: wildcards or whitespace (control chars checked separately). */
const UNSAFE_OPERATION = /[\s*?]/

/** True when `op` contains a wildcard, whitespace or ASCII control character. */
function isUnsafeOperation(op: string): boolean {
  if (UNSAFE_OPERATION.test(op)) return true
  for (let i = 0; i < op.length; i += 1) {
    const code = op.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** Wildcard characters that would widen a permission rule action. */
const WILDCARD = /[*?]/

/** Safe bare MCP tool operations declared by `target.manifest.methods.status.operations`. */
function bareStatusOperations(target: CatalogPlugin): readonly string[] {
  const methods = target.manifest.methods
  const statusMethod = Object.hasOwn(methods, "status") ? methods.status : undefined
  const operations = statusMethod?.operations
  if (!Array.isArray(operations) || operations.length === 0) return []
  const bare: string[] = []
  const seen = new Set<string>()
  for (const op of operations) {
    if (typeof op !== "string" || op.length === 0) continue
    if (isUnsafeOperation(op)) continue
    // Dotted operations never emit `*:<op>` wildcards; no non-MCP account list is known before status runs.
    if (op.includes(".")) continue
    if (seen.has(op)) continue
    seen.add(op)
    bare.push(op)
  }
  return bare
}

/** Extract MCP server names from either an array or `{ data: [...] }` response. */
function mcpServerNames(raw: unknown): readonly string[] {
  const entries = Array.isArray(raw)
    ? raw
    : typeof raw === "object" && raw !== null && Array.isArray((raw as { readonly data?: unknown }).data)
      ? (raw as { readonly data: readonly unknown[] }).data
      : []
  const names: string[] = []
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue
    const name = (entry as { readonly name?: unknown }).name
    if (typeof name === "string" && name.length > 0) names.push(name)
  }
  return names
}

/** True when `serverName` belongs to a different installed plugin rather than an alias of `pluginID`. */
function isClaimedByOtherPlugin(serverName: string, pluginID: string, installedPluginIDs: readonly string[]): boolean {
  return installedPluginIDs.some(
    (other) => other !== pluginID && (serverName === other || (other.length > pluginID.length && serverName.startsWith(`${other}-`))),
  )
}

/**
 * Resolve MCP aliases belonging to `pluginID`, disambiguating against other installed plugin IDs so `foo` never claims
 * `foo-bar` or `foo-bar-work`. Falls back safely to `["default"]` when `mcp.list()` is unavailable, errors or times out.
 */
async function resolveMcpAliases(
  context: Plugin.Context,
  pluginID: string,
  installedPluginIDs: readonly string[],
  signal?: AbortSignal,
): Promise<readonly string[]> {
  if (signal?.aborted) {
    throw readAbortedError(`${pluginID} status`)
  }
  const list = (context as { readonly mcp?: { readonly list?: () => Promise<unknown> } }).mcp?.list
  if (typeof list !== "function") return ["default"]

  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  let raw: unknown
  try {
    const pending = Promise.resolve(list.call(context.mcp))
    // Observe late rejections if timeout or abort wins the race.
    pending.catch(() => undefined)
    const racers: Promise<unknown>[] = [
      pending,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("mcp.list timed out")), MCP_LIST_TIMEOUT_MS)
        timer.unref?.()
      }),
    ]
    if (signal !== undefined) {
      racers.push(
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(readAbortedError(`${pluginID} status`))
          signal.addEventListener("abort", onAbort, { once: true })
        }),
      )
    }
    raw = await Promise.race(racers)
  } catch (error) {
    if (signal?.aborted) throw error
    return ["default"]
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort)
    }
  }

  const prefix = `${pluginID}-`
  const matched = new Set<string>()
  for (const name of mcpServerNames(raw)) {
    if (name === pluginID) {
      matched.add("default")
      continue
    }
    if (!name.startsWith(prefix)) continue
    if (isClaimedByOtherPlugin(name, pluginID, installedPluginIDs)) continue
    const alias = name.slice(prefix.length)
    if (accountProblem(alias) !== undefined) continue
    if (!serverOf(pluginID, alias, [alias]).ok) continue
    matched.add(alias)
  }
  if (matched.size === 0) return ["default"]
  return [...matched].sort((left, right) => {
    if (left === right) return 0
    if (left === "default") return -1
    if (right === "default") return 1
    return left.localeCompare(right)
  })
}

/**
 * The rules a status read runs under: everything denied first, then the target's own `status` method allowed, followed
 * by exact `<server>_<op>` rules for any safe bare MCP operations declared in `methods.status.operations`.
 */
export function statusRules(
  target: CatalogPlugin,
  installedPluginIDs: readonly string[],
  aliases: readonly string[] = ["default"],
): readonly PermissionRule[] {
  const pluginID = target.manifest.plugin.name
  const rules: PermissionRule[] = [DENY_ALL, { action: `${pluginID}.status`, resource: "*", effect: "allow" }]
  const bareOps = bareStatusOperations(target)
  if (bareOps.length === 0) return rules
  const seen = new Set<string>([`${pluginID}.status\u0000*`])
  const candidateAliases = aliases.length === 0 ? ["default"] : aliases
  const validAliases = candidateAliases.filter((alias) => accountProblem(alias) === undefined)
  for (const alias of validAliases) {
    const server = serverOf(pluginID, alias, validAliases)
    if (!server.ok) continue
    if (alias !== "default" && isClaimedByOtherPlugin(server.value, pluginID, installedPluginIDs)) continue
    for (const op of bareOps) {
      const action = toolAction(server.value, op)
      if (WILDCARD.test(action)) continue
      const key = `${action}\u0000*`
      if (seen.has(key)) continue
      seen.add(key)
      rules.push({ action, resource: "*", effect: "allow" })
    }
  }
  return rules
}

/** A call host over the real plugin context, for the calling handler's agent, session, and trace context. */
export function callHost(
  context: Plugin.Context,
  caller: Pick<ContractMethodCall, "agent" | "traceparent" | "tracestate"> & { readonly sessionID?: string },
): CallHost {
  const { agent, sessionID: parentID, traceparent, tracestate } = caller
  let cached: Promise<CatalogListing> | undefined
  const hostPluginIDs = new Set<string>()
  const trackingHost: Plugin.Context = new Proxy(context, {
    get(target, prop, receiver) {
      if (prop === "plugin") {
        const plugin = Reflect.get(target, prop, receiver) as Plugin.Context["plugin"]
        if (plugin === undefined || typeof plugin.list !== "function") return plugin
        return new Proxy(plugin, {
          get(pluginTarget, pluginProp, pluginReceiver) {
            if (pluginProp === "list") {
              return async (...args: Parameters<Plugin.Context["plugin"]["list"]>) => {
                const answer = await pluginTarget.list(...args)
                const entries = (answer as { readonly data?: readonly { readonly id?: unknown }[] } | undefined)?.data
                if (Array.isArray(entries)) {
                  for (const entry of entries) {
                    if (typeof entry?.id === "string" && entry.id.length > 0) hostPluginIDs.add(entry.id)
                  }
                }
                return answer
              }
            }
            return Reflect.get(pluginTarget, pluginProp, pluginReceiver)
          },
        })
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  const listing = (): Promise<CatalogListing> => (cached ??= listInstalledPlugins(trackingHost))

  const installed = async (packageName: string): Promise<CatalogPlugin | undefined> => (await listing()).plugins.find((entry) => entry.package === packageName)

  /** The target's plugin id: its validated manifest's name, never anything the request said. */
  const pluginID = async (packageName: string): Promise<string> => {
    const target = await installed(packageName)
    if (target === undefined) {
      throw new SourceError({ code: "UNAVAILABLE", what: `${packageName} is not installed`, next: "Read catalog.list to see the installed plugins, then ask for one of them." })
    }
    return target.manifest.plugin.name
  }

  const openSession: ReadHost["openSession"] = async ({ rules, title }) => {
    const session = await context.session.create({
      agent,
      title,
      ...(typeof parentID === "string" && parentID !== "" ? { parentID } : {}),
      permissions: [...rules],
    })
    return {
      sessionID: session.id,
      async close() {
        await context.session.remove({ sessionID: session.id }).catch(() => undefined)
      },
    }
  }

  const call: ReadHost["call"] = async ({ package: packageName, method, sessionID, input, grant, consumer, signal }) => {
    const id = await pluginID(packageName)
    // One method's portable definition, enough for the client to name the RPC id and method. The schemas are the ones
    // OpenCode checks on the far side; this side only passes the envelope through.
    const definition = { id, methods: { [method]: { input: { type: "object" as const }, output: { type: "object" as const } } }, events: {} }
    const client = context.rpc(definition) as unknown as Record<string, MethodCall | undefined>
    const send = client[method]
    if (send === undefined) {
      throw new SourceError({ code: "UNAVAILABLE", what: `${id} has no RPC method ${method}`, next: "Check the installed plugin's manifest against the source it declares." })
    }
    return send(
      {
        sessionID,
        input,
        ...(grant === undefined ? {} : { grant }),
        ...(consumer === undefined ? {} : { consumer }),
        ...(traceparent === undefined ? {} : { traceparent }),
        ...(tracestate === undefined ? {} : { tracestate }),
      },
      signal === undefined ? undefined : { signal },
    )
  }

  const statuses = new Map<string, Promise<unknown>>()
  const readStatus = async (packageName: string, signal?: AbortSignal): Promise<unknown> => {
    const all = await listing()
    const target = all.plugins.find((entry) => entry.package === packageName)
    if (target === undefined) {
      throw new SourceError({ code: "UNAVAILABLE", what: `${packageName} is not installed`, next: "Read catalog.list to see the installed plugins, then ask for one of them." })
    }
    const id = target.manifest.plugin.name
    if (signal?.aborted) {
      throw readAbortedError(`${packageName} status`)
    }
    const installedIDs = [...new Set([...all.plugins.map((entry) => entry.manifest.plugin.name), ...hostPluginIDs])]
    const bareOps = bareStatusOperations(target)
    const aliases =
      bareOps.length === 0
        ? ["default"]
        : await resolveMcpAliases(context, id, installedIDs, signal).catch((error) => {
            if (signal?.aborted) throw readAbortedError(`${packageName} status`)
            throw error
          })
    if (signal?.aborted) {
      throw readAbortedError(`${packageName} status`)
    }
    const session = await openSession({ rules: statusRules(target, installedIDs, aliases), title: `catalog reads ${id}'s status` })
    if (signal?.aborted) {
      fireAndForgetClose(session)
      throw readAbortedError(`${packageName} status`)
    }
    try {
      return await call({
        package: packageName,
        method: "status",
        sessionID: session.sessionID,
        input: {},
        ...(signal === undefined ? {} : { signal }),
      })
    } finally {
      await closeSessionBounded(session, { aborted: signal?.aborted === true })
    }
  }
  const status: CallHost["status"] = ({ package: packageName, signal }) => {
    if (signal?.aborted) {
      return Promise.reject(readAbortedError(`${packageName} status`))
    }
    // Never cache a caller-signal-bound status promise under `packageName` alone:
    // one caller aborting must not cancel another caller or evict its cache entry.
    if (signal !== undefined) {
      return readStatus(packageName, signal)
    }
    const cached = statuses.get(packageName)
    if (cached !== undefined) return cached
    const pending = readStatus(packageName)
    pending.catch(() => {
      if (statuses.get(packageName) === pending) {
        statuses.delete(packageName)
      }
    })
    statuses.set(packageName, pending)
    return pending
  }

  return { listing, installed, openSession, call, status }
}
