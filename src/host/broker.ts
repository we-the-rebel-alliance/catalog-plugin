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
import { DENY_ALL, serverOf, toolAction, type PermissionRule } from "@we-the-rebel-alliance/plugin-contract/access"
import { resolveActiveConnectionId, type ActiveConnectionHost } from "@we-the-rebel-alliance/plugin-contract/accounts"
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
export interface CallHost extends Omit<ReadHost, "policy" | "openSession"> {
  /** Open a fenced session for one broker call, optionally marking it ephemeral. */
  openSession(
    request: Parameters<ReadHost["openSession"]>[0] & { readonly metadata?: { readonly ephemeral: true } },
  ): ReturnType<ReadHost["openSession"]>
  /** The target's own `status` answer, read through the RPC door. Required: the catalog always has it. */
  status(request: { readonly package: string; readonly signal?: AbortSignal }): Promise<unknown>
  /** The installed packages, validated, hashed and with every package that could not be read beside them. */
  listing(): Promise<CatalogListing>
  /** Read the installed packages bypassing the per-call listing cache. */
  freshListing?(): Promise<CatalogListing>
  /** Active host connection id for `(pluginName, account)`, or `undefined` when unavailable. */
  connectionId?(request: {
    readonly pluginName: string
    readonly account: string
    readonly aliases?: readonly string[]
  }): Promise<string | undefined>
  /** One installed package, or undefined when no installed package carries that name. */
  installed(packageName: string): Promise<CatalogPlugin | undefined>
}

/** Strict pattern for a bare MCP operation name permitted inside a fenced status session. */
const SAFE_BARE_OPERATION = /^[A-Za-z][A-Za-z0-9_-]{0,199}$/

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
    if (typeof op !== "string" || !SAFE_BARE_OPERATION.test(op)) continue
    if (seen.has(op)) continue
    seen.add(op)
    bare.push(op)
  }
  return bare
}

/**
 * The rules a status read runs under: everything denied first, then the target's own `status` method allowed, followed
 * by exact `<pluginID>_<op>` rules for any safe bare MCP operations declared in `methods.status.operations`.
 *
 * Only the exact `"default"` server is allowed because `context.mcp.list()` carries no plugin-owner metadata to
 * distinguish non-default account aliases from unrelated MCP servers.
 */
export function statusRules(target: CatalogPlugin): readonly PermissionRule[] {
  const pluginID = target.manifest.plugin.name
  const rules: PermissionRule[] = [DENY_ALL, { action: `${pluginID}.status`, resource: "*", effect: "allow" }]
  const bareOps = bareStatusOperations(target)
  if (bareOps.length === 0) return rules
  const server = serverOf(pluginID, "default", ["default"])
  if (!server.ok) return rules
  const seen = new Set<string>([`${pluginID}.status\u0000*`])
  for (const op of bareOps) {
    const action = toolAction(server.value, op)
    if (WILDCARD.test(action)) continue
    const key = `${action}\u0000*`
    if (seen.has(key)) continue
    seen.add(key)
    rules.push({ action, resource: "*", effect: "allow" })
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
  const freshListing = (): Promise<CatalogListing> => listInstalledPlugins(context)
  const listing = (): Promise<CatalogListing> => (cached ??= freshListing())
  const connectionId: NonNullable<CallHost["connectionId"]> = ({ pluginName, account, aliases }) =>
    resolveActiveConnectionId(context as ActiveConnectionHost, pluginName, account, {
      ...(aliases !== undefined ? { aliases } : {}),
      timeoutMs: 5_000,
    })

  const installed = async (packageName: string): Promise<CatalogPlugin | undefined> => (await listing()).plugins.find((entry) => entry.package === packageName)

  /** The target's plugin id: its validated manifest's name, never anything the request said. */
  const pluginID = async (packageName: string): Promise<string> => {
    const target = await installed(packageName)
    if (target === undefined) {
      throw new SourceError({ code: "UNAVAILABLE", what: `${packageName} is not installed`, next: "Read catalog.list to see the installed plugins, then ask for one of them." })
    }
    return target.manifest.plugin.name
  }

  const createSession = async (
    { rules, title }: { readonly rules: readonly PermissionRule[]; readonly title: string },
    metadata?: { readonly ephemeral: true },
  ) => {
    const session = await context.session.create({
      agent,
      title,
      ...(typeof parentID === "string" && parentID !== "" ? { parentID } : {}),
      ...(metadata === undefined ? {} : { metadata: { ...metadata } }),
      permissions: [...rules],
    })
    return {
      sessionID: session.id,
      async close() {
        await context.session.remove({ sessionID: session.id }).catch(() => undefined)
      },
    }
  }

  const openSession: CallHost["openSession"] = (request) => createSession(request, request.metadata)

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
    const target = await installed(packageName)
    if (target === undefined) {
      throw new SourceError({ code: "UNAVAILABLE", what: `${packageName} is not installed`, next: "Read catalog.list to see the installed plugins, then ask for one of them." })
    }
    const id = target.manifest.plugin.name
    if (signal?.aborted) {
      throw readAbortedError(`${packageName} status`)
    }
    const session = await createSession(
      { rules: statusRules(target), title: `catalog reads ${id}'s status` },
      { ephemeral: true },
    )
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

  return { listing, freshListing, connectionId, installed, openSession, call, status }
}
