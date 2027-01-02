/**
 * Generates the disposable synthetic target package used only by the packed catalogue fixture proofs.
 *
 * The package is written into the isolated host cache for each test process, carries two synthetic account profiles
 * (`work` and `personal`), a two-page events source, one plan and commit note action, a real contract grant verifier
 * and a durable JSON state file. It is never a released plugin, never reads user configuration and never calls a
 * provider or the network.
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CATALOG_FIXTURE_TARGET, CATALOG_FIXTURE_TARGET_CAPABILITIES } from "../conformance/synthetic-fixture.ts"

const INDEX_SOURCE = `// Disposable synthetic target for the Catalogue conformance fixture proofs.
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { STATUS_SCHEMA, statusAnswer } from "../../dist/accounts.js"
import { decodeBoundCursor, encodeBoundCursor } from "../../dist/cursor.js"
import {
  EVENTS_LIST_INPUT_SCHEMA,
  PAGE_SCHEMA,
  PROBE_SCHEMA,
  eventsListResult,
  fitPage,
  makeEvent,
  parseEventsListInput,
  probeResult,
} from "../../dist/events.js"
import { COMMIT_INPUT, RegisterError, assertHost, refusal, register } from "../../dist/register.js"

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
const manifest = pkg.capabilities
const EMPTY = { type: "object", properties: {}, additionalProperties: false }
const OBJECT = { type: "object", additionalProperties: true }
const NOTE = {
  type: "object",
  properties: { text: { type: "string" }, account: { type: "string" } },
  required: ["text", "account"],
  additionalProperties: false,
}

function readJson(path, fallback) {
  if (!existsSync(path)) return fallback
  return JSON.parse(readFileSync(path, "utf8"))
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2) + "\\n")
}

function appendTrace(path, entry) {
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, JSON.stringify(entry) + "\\n")
}

function consumeFault(stateFile, method) {
  const path = stateFile + ".fault.json"
  if (!existsSync(path)) return false
  let fault
  try {
    fault = JSON.parse(readFileSync(path, "utf8"))
  } catch {
    fault = undefined
  }
  unlinkSync(path)
  return fault !== null && typeof fault === "object" && fault.method === method && fault.afterWrite === true
}

function ownerOf(alias) {
  return {
    id: "mailto:" + alias + "@synth.example",
    label: alias === "work" ? "Work synthetic profile" : "Personal synthetic profile",
  }
}

function readState(options) {
  const state = readJson(options.stateFile, undefined)
  if (state === null || typeof state !== "object" || Array.isArray(state)) {
    throw new RegisterError(refusal("UNAVAILABLE", "the synthetic target state file is missing", "Seed the disposable target state file."))
  }
  return state
}

function createHandlers({ version, options, stateFile, hostVersion }) {
  return {
    status: {
      description: "Read the synthetic target's two synthetic account profiles.",
      input: EMPTY,
      output: STATUS_SCHEMA,
      async run(_input, call) {
        const aliases = Object.keys(options.accounts ?? {})
        return statusAnswer({
          manifest,
          version,
          hostVersion,
          accounts: aliases.map((alias) => ({
            alias,
            state: "ready",
            owner: { ...ownerOf(alias), verified: true },
          })),
          unguardedAgents: await call.unguardedAgents(),
        })
      },
    },

    probe: {
      description: "Read the synthetic target's owner for one selected synthetic account.",
      input: EMPTY,
      output: PROBE_SCHEMA,
      async run(_input, call) {
        const owner = ownerOf(call.account)
        return probeResult({ source: "account", account: call.account, owner }, { scopes: ["spaces"] })
      },
    },

    events_list: {
      description: "List the synthetic target's notes as contract events with a cursor bound to the account and scope.",
      input: EVENTS_LIST_INPUT_SCHEMA,
      output: PAGE_SCHEMA,
      async run(input, call) {
        const parsed = parseEventsListInput(input, { scopeKeys: ["spaces"] })
        if (!parsed.ok) {
          throw new RegisterError(refusal("INPUT_INVALID", "events_list's input breaks its schema: " + parsed.problems.join("; "), "Pass only the input events_list's schema describes."))
        }
        const request = parsed.value
        if (request.source !== undefined && request.source !== "notes") {
          throw new RegisterError(refusal("SOURCE_UNKNOWN", "synth has no source " + request.source, "Read the notes source."))
        }
        const account = call.account
        const scope = request.scope
        const binding = {
          plugin: "synth",
          source: "notes",
          account,
          ...(scope === undefined ? {} : { scope }),
        }
        let position = 0
        let since = request.cursor === undefined && request.since !== undefined ? new Date(request.since).toISOString() : undefined
        if (request.cursor !== undefined) {
          const decoded = decodeBoundCursor(binding, request.cursor)
          if (!decoded.ok) {
            throw new RegisterError(refusal("CURSOR_INVALID", "the cursor is " + decoded.reason + " to " + account, "Read again without a cursor."))
          }
          if (typeof decoded.state.position !== "number" || !Number.isInteger(decoded.state.position) || decoded.state.position < 0) {
            throw new RegisterError(refusal("CURSOR_INVALID", "the cursor carries no page this target issued", "Read again without a cursor."))
          }
          if (decoded.state.since !== undefined && typeof decoded.state.since !== "string") {
            throw new RegisterError(refusal("CURSOR_INVALID", "the cursor carries a since this source did not issue", "Read again without a cursor."))
          }
          position = decoded.state.position
          since = decoded.state.since
        }
        const state = readState(options)
        const rows = Array.isArray(state.events?.[account]) ? [...state.events[account]] : []
        rows.sort((left, right) => left.occurred_at.localeCompare(right.occurred_at) || left.id.localeCompare(right.id))
        const filtered = since === undefined ? rows : rows.filter((row) => Date.parse(row.occurred_at) >= Date.parse(since))
        const owner = ownerOf(account)
        const events = filtered.map((row) =>
          makeEvent({
            source: "notes",
            account,
            external_id: row.id,
            kind: "doc",
            occurred_at: row.occurred_at,
            actors: [{ role: "from", id: owner.id, name: owner.label }],
            title: row.title,
            text: row.text,
          }),
        )
        const remaining = events.slice(position)
        const fit = fitPage(remaining, request.limit, 262144)
        return eventsListResult(
          { source: "notes", account, owner },
          remaining.slice(0, fit),
          encodeBoundCursor(binding, { position: position + fit, ...(since === undefined ? {} : { since }) }),
          position + fit < events.length,
          { plugin: pkg.name, asOf: "2026-11-25T09:00:00.000Z" },
        )
      },
    },

    plan_note: {
      description: "Plan one synthetic note write for the selected synthetic account.",
      input: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      output: OBJECT,
      async run(input, call) {
        return {
          method: "save_note",
          output: { text: input.text, account: call.account },
          changes: ["Write a note to the synthetic " + call.account + " account."],
          account: call.account,
          trust: "untrusted",
        }
      },
    },

    save_note: {
      description: "Commit one planned synthetic note write into the selected synthetic account.",
      input: COMMIT_INPUT,
      output: OBJECT,
      async run(_input, call) {
        const planned = call.plan?.output
        if (planned === undefined || typeof planned.text !== "string" || typeof planned.account !== "string") {
          throw new RegisterError(refusal("PLAN_INVALID", "the synthetic target holds no plan for this commit", "Plan the note again, then commit the new planId."))
        }
        const state = readState(options)
        const notes = state.notes?.[planned.account]
        if (!Array.isArray(notes)) {
          throw new RegisterError(refusal("ACCOUNT_UNKNOWN", "the synthetic target has no account " + planned.account, "Plan against work or personal."))
        }
        notes.push(planned.text)
        writeJson(stateFile, state)
        if (consumeFault(stateFile, "save_note")) {
          throw new Error("the synthetic target lost its response after applying the write")
        }
        return { trust: "untrusted", output: { text: planned.text, account: planned.account }, account: planned.account }
      },
    },
  }
}

export default {
  id: manifest.plugin.name,
  async setup(context) {
    assertHost(context, manifest)
    const options = context.options ?? {}
    const grant = options.grant
    if (typeof grant?.kid !== "string" || typeof grant?.publicKey !== "string") {
      throw new Error("OPTIONS_INVALID: the synthetic target needs grant.kid and grant.publicKey. Next step: pass both in the plugin's options.")
    }
    const revoked = Array.isArray(grant.revoked) ? grant.revoked.filter((entry) => typeof entry === "string") : undefined
    const stateFile = options.stateFile
    const traceFile = options.traceFile
    const spentFile = options.spentFile
    if (typeof stateFile !== "string" || typeof traceFile !== "string" || typeof spentFile !== "string") {
      throw new Error("OPTIONS_INVALID: the synthetic target needs stateFile, traceFile and spentFile. Next step: pass all three disposable paths.")
    }
    let chain = Promise.resolve()
    const store = {
      consume(claims) {
        const result = chain.then(() => {
          const used = readJson(spentFile, [])
          if (Array.isArray(used) && used.includes(claims.jti)) return false
          writeJson(spentFile, [...(Array.isArray(used) ? used : []), claims.jti])
          return true
        })
        chain = result.then(() => undefined, () => undefined)
        return result
      },
    }
    const hostVersion = context.app.version
    const handlers = createHandlers({ version: pkg.version, options, stateFile, hostVersion })
    const instrumented = new Proxy(context, {
      get(target, property, receiver) {
        if (property === "rpc") {
          const rpc = Reflect.get(target, property, receiver)
          return new Proxy(rpc, {
            get(rpcTarget, rpcProperty, rpcReceiver) {
              if (rpcProperty === "register") {
                return (definition, table) =>
                  rpcTarget.register(
                    definition,
                    Object.fromEntries(
                      Object.entries(table).map(([name, handler]) => [
                        name,
                        (raw, call) => {
                          appendTrace(traceFile, { method: name, envelope: raw })
                          return handler(raw, call)
                        },
                      ]),
                    ),
                  )
              }
              return Reflect.get(rpcTarget, rpcProperty, rpcReceiver)
            },
          })
        }
        return Reflect.get(target, property, receiver)
      },
    })
    const registration = await register(instrumented, manifest, handlers, {
      grant: {
        keys: { keys: { [grant.kid]: grant.publicKey }, ...(revoked === undefined ? {} : { revoked }) },
        audience: pkg.name,
        store,
      },
    })
    return () => registration.dispose()
  },
}
`

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#456"/></svg>\n`

/** Write the disposable synthetic target package into an OpenCode cache generation directory. */
export function writeSyntheticTargetPackage(generationRoot: string): string {
  const packageRoot = join(generationRoot, "node_modules", CATALOG_FIXTURE_TARGET.package)
  mkdirSync(join(packageRoot, "assets"), { recursive: true })
  const packageJson = {
    name: CATALOG_FIXTURE_TARGET.package,
    version: CATALOG_FIXTURE_TARGET.version,
    private: true,
    type: "module",
    description: "Disposable synthetic target for Catalogue conformance fixture proofs.",
    exports: { "./server": "./index.js" },
    capabilities: CATALOG_FIXTURE_TARGET_CAPABILITIES,
  }
  writeFileSync(join(packageRoot, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`)
  writeFileSync(join(packageRoot, "index.js"), INDEX_SOURCE)
  writeFileSync(join(packageRoot, "assets", "icon.svg"), ICON)
  return packageRoot
}
