// The Brass test target's handler table: status, a note read, the action's plan and its commit.
import { NO_ACCOUNTS, STATUS_SCHEMA, statusAnswer } from "../../dist/accounts.js"
import { COMMIT_INPUT, refusal, RegisterError } from "../../dist/register.js"

const OBJECT = { type: "object", additionalProperties: true }
const EMPTY = { type: "object", properties: {}, additionalProperties: false }
const NOTE = {
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
  additionalProperties: false,
}

/** The target's handlers, over an in-memory note the commit writes. */
export function createHandlers({ manifest, version, state }) {
  return {
    status: {
      description: "Read Brass's state, its host range and its (empty) account list.",
      input: EMPTY,
      output: STATUS_SCHEMA,
      async run(_input, call) {
        return statusAnswer({
          manifest,
          version,
          hostVersion: state.hostVersion,
          accounts: NO_ACCOUNTS,
          unguardedAgents: await call.unguardedAgents(),
        })
      },
    },

    read_note: {
      description: "Read the note Brass last committed.",
      input: EMPTY,
      output: NOTE,
      async run() {
        const text = state.writes.at(-1)
        if (text === undefined) {
          throw new RegisterError(refusal("INPUT_INVALID", "Brass has no note yet", "Plan the note, then commit it."))
        }
        return { text }
      },
    },

    plan_note: {
      description: "Plan a note write: the preview carries the exact text the commit will write, and writes nothing.",
      input: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      output: OBJECT,
      async run(input) {
        return {
          method: "save_note",
          output: { text: input.text },
          changes: ["Replace the Brass note."],
          trust: "untrusted",
        }
      },
    },

    save_note: {
      description: "Commit a planned note write.",
      input: COMMIT_INPUT,
      output: OBJECT,
      async run(_input, call) {
        const planned = call.plan?.output
        if (planned === undefined || typeof planned.text !== "string") {
          throw new RegisterError(refusal("PLAN_INVALID", "Brass holds no plan for this commit", "Plan the note again, then commit the new planId."))
        }
        state.writes.push(planned.text)
        return { trust: "untrusted", output: { text: planned.text } }
      },
    },

    plan_paid: {
      description: "Plan a paid note write with a structured USD cost bound.",
      input: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      output: OBJECT,
      async run(input) {
        return {
          method: "commit_paid",
          output: { text: input.text },
          changes: ["Replace the Brass paid note."],
          cost: { usd_micros: 10000 },
          trust: "untrusted",
        }
      },
    },

    commit_paid: {
      description: "Commit a planned paid note write and report measured usage.",
      input: COMMIT_INPUT,
      output: OBJECT,
      async run(_input, call) {
        const planned = call.plan?.output
        if (planned === undefined || typeof planned.text !== "string") {
          throw new RegisterError(refusal("PLAN_INVALID", "Brass holds no plan for this commit", "Plan the paid note again, then commit the new planId."))
        }
        state.writes.push(planned.text)
        return { trust: "untrusted", output: { text: planned.text }, cost: { usd_micros: 4000 } }
      },
    },

    plan_unpriced: {
      description: "Plan a spend action with prose-only cost, which the catalogue must refuse.",
      input: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      output: OBJECT,
      async run(input) {
        return {
          method: "commit_unpriced",
          output: { text: input.text },
          changes: ["Replace the Brass unpriced note."],
          cost: "provider price varies",
          trust: "untrusted",
        }
      },
    },

    commit_unpriced: {
      description: "Commit a planned unpriced note write.",
      input: COMMIT_INPUT,
      output: OBJECT,
      async run(_input, call) {
        const planned = call.plan?.output
        if (planned === undefined || typeof planned.text !== "string") {
          throw new RegisterError(refusal("PLAN_INVALID", "Brass holds no plan for this commit", "Plan the unpriced note again, then commit the new planId."))
        }
        state.writes.push(planned.text)
        return { trust: "untrusted", output: { text: planned.text } }
      },
    },
  }
}
