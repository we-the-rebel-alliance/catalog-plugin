/**
 * The plugin's one entry: `Plugin.define({ id, setup })`, the host gate, the skills, one `register` call and the
 * installed-set watcher.
 *
 * `register` wires doors 1 to 3 from `handlers`, generates the access rules and builds the typed bus from its one RPC
 * registration; this file never calls `ctx.tool`, `ctx.rpc.register` or `ctx.permission` itself. `src/host/` is the one
 * place the catalog opens a session or calls a target plugin's RPC.
 */
import { Plugin } from "@opencode/plugin"
import { assertHost, register } from "@we-the-rebel-alliance/plugin-contract/register"
import { optionGrantsOf } from "./grants.ts"
import { handlersFor, type HandlerRuntime } from "./handlers/index.ts"
import { hostAuthorityOf } from "./host/authority.ts"
import { callHost } from "./host/broker.ts"
import { manifest, version } from "./manifest.ts"
import { readSkills, registerSkills } from "./skills.ts"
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

      const runtime: HandlerRuntime = {
        manifest,
        version,
        hostVersion: context.app.version,
        clock: Date.now,
        timeZone: timeZone(),
        grants,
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
      const stopWatching = await watchInstalledSet({ context, bus: registration.bus })
      return async () => {
        stopWatching()
        await skillRegistration.dispose()
        await registration.dispose()
      }
    },
  })
}

export default createPlugin()
