/**
 * The installed-set and account-change watcher behind `rpc.catalog.changed` (contract §10 and §14).
 *
 * OpenCode publishes `plugin.updated` whenever its plugin inventory changes. The catalog records the inventory's
 * signature, and on a change emits its `changed` nudge: `{ capability: "catalog.list", account: "default", reason:
 * "installed" }`. The nudge carries no content; an app re-reads `catalog.list` through the RPC door.
 *
 * Account, MCP and credential events (`integration.updated`, `mcp.status.changed`, `credential.updated`,
 * `credential.switched`) trigger `onAccountChange` only and never emit a `catalog.list` `installed` nudge.
 *
 * The signature covers every plugin the host lists: package targets and versions, local paths, and a failed plugin's
 * error. An install, an update, a removal and a load failure each count. The watcher is one subscription for the
 * plugin's lifetime; it is not a per-request hook.
 */
import type { Plugin } from "@opencode/plugin"
import type { Bus } from "@we-the-rebel-alliance/plugin-contract/bus"

/** Host events that indicate account, MCP or credential state may have changed without altering the plugin inventory. */
export const ACCOUNT_RECONCILE_EVENT_TYPES = [
  "integration.updated",
  "mcp.status.changed",
  "credential.updated",
  "credential.switched",
] as const

/** All event types subscribed when watching both plugin inventory changes and account/MCP changes. */
export const WATCH_EVENT_TYPES = ["plugin.updated", ...ACCOUNT_RECONCILE_EVENT_TYPES] as const

const ACCOUNT_RECONCILE_EVENT_SET: ReadonlySet<string> = new Set(ACCOUNT_RECONCILE_EVENT_TYPES)

/** What the watcher reads from the host: its plugin inventory and its event stream. */
type WatchContext = Pick<Plugin.Context, "plugin" | "event">

/** One inventory entry as the signature reads it: identity, source and state, never content. */
function entryOf(plugin: Awaited<ReturnType<WatchContext["plugin"]["list"]>>["data"][number]): string {
  const source = plugin.source
  const target = source.type === "package" ? source.target : source.type === "local" ? source.path : ""
  const version = source.type === "package" ? (source.version ?? "") : ""
  const failure = plugin.state.status === "failed" ? plugin.state.error : ""
  return [plugin.id ?? "", source.type, target, version, plugin.state.status, failure].join("\u0000")
}

/** The inventory's signature: its entries, sorted so the host's order cannot fake a change. */
async function inventorySignature(context: Pick<WatchContext, "plugin">): Promise<string> {
  const listed = (await context.plugin.list()).data
  return JSON.stringify(listed.map(entryOf).sort())
}

/**
 * Watch the installed set and emit one `changed` per inventory change. When `onAccountChange` is supplied, also
 * subscribe to account, MCP and credential events and invoke `onAccountChange` without emitting `changed`. Returns the
 * stop function; a closed host ends the stream and the nudge is lost, which is what the contract expects: pull is the
 * truth, push is only a nudge.
 */
export async function watchInstalledSet(options: {
  readonly context: WatchContext
  readonly bus: Bus
  readonly onChange?: () => Promise<void> | void
  readonly onAccountChange?: () => Promise<void> | void
}): Promise<() => void> {
  const controller = new AbortController()
  const emit = async (): Promise<void> => {
    if (options.onChange !== undefined) await Promise.resolve(options.onChange()).catch(() => undefined)
    await options.bus.emit("changed", { capability: "catalog.list", account: "default", reason: "installed" })
  }
  let previous = await inventorySignature(options.context)
  const types = options.onAccountChange === undefined ? (["plugin.updated"] as const) : WATCH_EVENT_TYPES
  const loop = async (): Promise<void> => {
    // A change between the baseline and the subscription is still reported, once.
    const atSubscription = await inventorySignature(options.context)
    if (atSubscription !== previous) {
      previous = atSubscription
      await emit()
    }
    for await (const event of options.context.event.subscribe({ types: [...types], signal: controller.signal })) {
      if (event.type === "plugin.updated") {
        const next = await inventorySignature(options.context)
        if (next === previous) continue
        previous = next
        await emit()
        continue
      }
      if (options.onAccountChange !== undefined && ACCOUNT_RECONCILE_EVENT_SET.has(event.type)) {
        await Promise.resolve(options.onAccountChange()).catch(() => undefined)
      }
    }
  }
  void loop().catch(() => undefined)
  return () => controller.abort()
}
