/**
 * The plugin's one entry: `Plugin.define({ id, setup })`, the host gate, the skills, one `register` call and the
 * installed-set watcher.
 *
 * `register` wires doors 1 to 3 from `handlers`, generates the access rules and builds the typed bus from its one RPC
 * registration; this file never calls `ctx.tool`, `ctx.rpc.register` or `ctx.permission` itself. `src/host/` is the one
 * place the catalog opens a session or calls a target plugin's RPC.
 */
import { randomBytes } from "node:crypto"
import { Plugin } from "@opencode/plugin"
import { assertHost, register } from "@we-the-rebel-alliance/plugin-contract/register"
import {
  AUTO_GRANTS_RECONCILE_INTERVAL_MS,
  createAutoGrantLedger,
  createReconcileScheduler,
  hasExplicitReadGrant,
  parseAutoGrantsOption,
} from "./auto-grants.ts"
import { optionGrantsOf } from "./grants.ts"
import { handlersFor, type HandlerRuntime } from "./handlers/index.ts"
import { hostAuthorityOf } from "./host/authority.ts"
import { callHost } from "./host/broker.ts"
import { manifest, version } from "./manifest.ts"
import { readSkills, registerSkills } from "./skills.ts"
import { parseBrokerReadTimeoutOption } from "./timeout.ts"
import { watchInstalledSet } from "./watch.ts"

export {
  createHostAuthorityRegistration,
  type HostAuthorityGrant,
  type HostAuthorityProvider,
  type HostAuthorityRegistration,
  type HostCursorKey,
  type HostCursorStore,
  type HostInvocation,
} from "./host/authority.ts"
export type { HostSpendAuthority, ResolvedSpendAuthority, SpendCostAmount } from "./spend.ts"

/** The host's time zone; a relative `since` is resolved in it. */
function timeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return zone === "" ? "UTC" : zone
  } catch {
    return "UTC"
  }
}

type Register = typeof register

/** The trusted loader's private registrar handle, or the public register when the host supplies no capability. */
export interface HostRegistration {
  readonly register: Register
}

export function createPlugin(hostRegistration: HostRegistration = { register }) {
  return Plugin.define({
    id: manifest.plugin.name,
    async setup(context, hostRegister?: Register) {
      assertHost(context, manifest)
      // Check every skill and grant before anything registers, so a malformed one fails setup with one clear error.
      const skills = readSkills()
      const grants = optionGrantsOf(context.options ?? {})
      const brokerReadTimeoutMs = parseBrokerReadTimeoutOption(context.options ?? {})
      const autoGrantsConfig = parseAutoGrantsOption(context.options ?? {})
      const autoGrants = createAutoGrantLedger({
        config: autoGrantsConfig,
        storage: context.storage,
        now: Date.now,
        isExplicitlyGoverned: (consumer, source) => hasExplicitReadGrant(grants, consumer, source),
      })
      const sessionGet = async (sessionID: string) => {
        const info = (await context.session.get({ sessionID })) as {
          readonly permissions?: ReadonlyArray<{ readonly action?: string; readonly resource?: string; readonly effect?: string }>
          readonly metadata?: unknown
        }
        return {
          ...(info.permissions === undefined ? {} : { permissions: info.permissions }),
          ...(info.metadata === undefined ? {} : { metadata: info.metadata }),
        }
      }

      const runtime: HandlerRuntime = {
        manifest,
        version,
        hostVersion: context.app.version,
        clock: Date.now,
        timeZone: timeZone(),
        grants,
        brokerReadTimeoutMs,
        autoGrants,
        sessionGet,
        hasAuthority: () => hostAuthorityOf(context) !== undefined,
        // The private installed provider is looked up per actual invocation; never from options or caller JSON.
        authority: (request) => {
          const provider = hostAuthorityOf(context)
          return provider === undefined ? undefined : provider.authorize(request)
        },
        host: (call) => callHost(context, call),
      }

      const registerWith = hostRegister ?? hostRegistration.register
      const registration = await registerWith(context, manifest, handlersFor(runtime), { telemetry: { version } })
      // `register` wires methods, not skills: a skill file nothing adds is a file no agent ever sees.
      const skillRegistration = await registerSkills(context, skills)
      const resolveReconcileAgent = async (): Promise<string> => {
        const listFn = (context as { readonly agent?: { list?: () => Promise<unknown> } }).agent?.list
        if (typeof listFn !== "function") return "build"
        try {
          let timer: ReturnType<typeof setTimeout> | undefined
          const listed = await Promise.race([
            listFn(),
            new Promise<undefined>((resolve) => {
              timer = setTimeout(() => resolve(undefined), 5_000)
              timer.unref?.()
            }),
          ]).finally(() => {
            if (timer !== undefined) clearTimeout(timer)
          })
          const items = Array.isArray(listed)
            ? listed
            : Array.isArray((listed as { data?: unknown })?.data)
              ? (listed as { data: unknown[] }).data
              : []
          const first = items.find((item) => {
            const id = (item as { id?: unknown })?.id
            const name = (item as { name?: unknown })?.name
            return (typeof id === "string" && id.trim() !== "") || (typeof name === "string" && name.trim() !== "")
          }) as { id?: string; name?: string } | undefined
          const id = typeof first?.id === "string" && first.id.trim() !== "" ? first.id : undefined
          const name = typeof first?.name === "string" && first.name.trim() !== "" ? first.name : undefined
          return id ?? name ?? "build"
        } catch {
          return "build"
        }
      }
      const freshTraceparent = (): string => `00-${randomBytes(16).toString("hex")}-${randomBytes(8).toString("hex")}-01`
      const useAutoReconcile = autoGrantsConfig.enabled && hostAuthorityOf(context) === undefined
      const reconcile = async (): Promise<void> => {
        if (!useAutoReconcile) return
        const agent = await resolveReconcileAgent()
        await autoGrants
          .reconcileAll(
            callHost(context, {
              agent,
              traceparent: freshTraceparent(),
            }),
          )
          .catch(() => undefined)
      }
      const reconciler = createReconcileScheduler(reconcile)
      // Reconcile once at startup so any account disconnected while OpenCode was stopped is revoked immediately.
      if (useAutoReconcile) await reconciler.runNow()
      const reconcileTimer = useAutoReconcile
        ? setInterval(() => {
            void reconciler.runNow()
          }, AUTO_GRANTS_RECONCILE_INTERVAL_MS)
        : undefined
      reconcileTimer?.unref?.()
      const stopWatching = await watchInstalledSet({
        context,
        bus: registration.bus,
        ...(useAutoReconcile
          ? {
              onChange: () => reconciler.runNow(),
              onAccountChange: () => reconciler.schedule(),
            }
          : {}),
      })
      return async () => {
        reconciler.dispose()
        stopWatching()
        if (reconcileTimer !== undefined) clearInterval(reconcileTimer)
        autoGrants.abortAll()
        await skillRegistration.dispose()
        await registration.dispose()
      }
    },
  })
}

export default createPlugin()
