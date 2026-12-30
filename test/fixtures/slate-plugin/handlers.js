// The Slate test target's handler table: status, a counted read, one optional-account plan and its commit.
import { STATUS_SCHEMA, statusAnswer } from "../../dist/accounts.js"
import { PROBE_SCHEMA, probeResult } from "../../dist/events.js"
import { COMMIT_INPUT, refusal, RegisterError } from "../../dist/register.js"

const OBJECT = { type: "object", additionalProperties: true }
const EMPTY = { type: "object", properties: {}, additionalProperties: false }
const COUNT = {
  type: "object",
  properties: {
    plans: { type: "integer" },
    commits: { type: "integer" },
    writes: { type: "array", items: { type: "string" } },
  },
  required: ["plans", "commits", "writes"],
  additionalProperties: false,
}

/** The target's handlers, over an in-memory write log and two static ready accounts. */
export function createHandlers({ manifest, version, state }) {
  return {
    status: {
      description: "Read Slate's state, its host range and its two account aliases.",
      input: EMPTY,
      output: STATUS_SCHEMA,
      async run(_input, call) {
        return statusAnswer({
          manifest,
          version,
          hostVersion: state.hostVersion,
          accounts: [
            { alias: "work", state: "ready" },
            { alias: "personal", state: "ready" },
          ],
          unguardedAgents: await call.unguardedAgents(),
        })
      },
    },

    probe: {
      description: "Read one account's synthetic owner.",
      input: EMPTY,
      output: PROBE_SCHEMA,
      async run(_input, call) {
        return probeResult({ source: "account", account: call.account, owner: { id: `mailto:${call.account}@example.test`, label: call.account } })
      },
    },

    read_count: {
      description: "Read how many plans and commits this synthetic provider has handled.",
      input: EMPTY,
      output: COUNT,
      async run() {
        return { plans: state.plans, commits: state.commits, writes: [...state.writes] }
      },
    },

    plan_note: {
      description: "Plan a note write for the selected account: the preview carries the exact text the commit will write and counts a plan without writing.",
      input: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      output: OBJECT,
      async run(input, call) {
        state.plans += 1
        return {
          method: "save_note",
          output: { text: input.text, account: call.account },
          changes: [`Replace the Slate note for ${call.account}.`],
          account: call.account,
          trust: "untrusted",
        }
      },
    },

    save_note: {
      description: "Commit a planned note write and count the effect.",
      input: COMMIT_INPUT,
      output: OBJECT,
      async run(_input, call) {
        const planned = call.plan?.output
        if (planned === undefined || typeof planned.text !== "string" || typeof planned.account !== "string") {
          throw new RegisterError(refusal("PLAN_INVALID", "Slate holds no plan for this commit", "Plan the note again, then commit the new planId."))
        }
        state.commits += 1
        state.writes.push(`${planned.account}:${planned.text}`)
        return { trust: "untrusted", output: { text: planned.text, account: planned.account }, account: planned.account }
      },
    },
  }
}
