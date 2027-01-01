/**
 * The packed Catalogue fixture on the real OpenCode 2.6.7 host, over the registered SDK doors.
 *
 * The tarball is packed with `npm pack --ignore-scripts`; the test byte-checks the extracted `dist/index.js` against
 * the committed bundle and loads that extracted entry as the catalogue. The only installed package is a disposable
 * synthetic target generated into a private temporary cache, with two synthetic account profiles (`work` and
 * `personal`), a two-page events source and one note action. Every test uses its own disposable state, attempt trace,
 * spent-grant file and isolated data/database roots; activation is queued with `resume: false`, activation errors
 * propagate and no model turn is started.
 *
 * The target records every full RPC envelope at its boundary before validation in a disposable file, separate from its
 * complete JSON state. The tests compare every read response and action response completely, check every refusal
 * against complete state and exact attempt envelopes, prove a fresh permission decision for each commit, and prove an
 * applied write whose response is lost returns exact uncertainty with no automatic retry or re-dispatch.
 *
 * These are direct packed-entry proofs for the historical `broker_act_commit` confirmation gap and every Catalogue
 * method. They do not run the pinned v0.8.3 generic worker and do not claim a release qualification.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import type { BrokerRequest, CatalogPlugin } from "@we-the-rebel-alliance/plugin-contract/catalog"
import { encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import { makeEvent } from "@we-the-rebel-alliance/plugin-contract/events"
import { signGrant } from "@we-the-rebel-alliance/plugin-contract/grant"
import { parseGrants } from "../../src/grants.ts"
import {
  CATALOG_FIXTURE_NOTE_TEXT,
  CATALOG_FIXTURE_PRINCIPAL,
  CATALOG_FIXTURE_PRINCIPAL_ID,
  CATALOG_FIXTURE_TARGET,
  CATALOG_FIXTURE_TARGET_CAPABILITIES,
  CATALOG_FIXTURE_TENANT_ID,
  createFixtureState,
  type CatalogFixtureEvent,
} from "../conformance/synthetic-fixture.ts"
import { cacheKeyFor } from "../support/cache-key.ts"
import { memoryCursorStore, type MemoryCursorStore } from "../support/cursors.ts"
import { HOST_CONSUMER, startSyntheticHost, type BoundaryAttempt, type SyntheticHost } from "../support/synthetic-host.ts"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const KID = "host_catalog_fixture"
const keys = generateKeyPairSync("ed25519")
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString()
const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex")
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

let packRoot = ""
let packedBundle = ""
let packedEntrySha = ""

before(() => {
  packRoot = mkdtempSync(join(tmpdir(), "catalog-236-pack-"))
  const prepared = join(packRoot, "prepared")
  mkdirSync(prepared, { recursive: true })
  const packed = execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", packRoot], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
  const info = (JSON.parse(packed) as { readonly filename?: unknown; readonly files?: readonly { readonly path?: unknown }[] }[])[0]
  const filename = info?.filename
  assert.equal(typeof filename, "string", "npm pack names its tarball")
  assert.ok((info?.files ?? []).some((file) => file.path === "dist/index.js"), "the tarball carries the built bundle")
  const tarball = join(packRoot, filename as string)
  const repoEntry = readFileSync(join(ROOT, "dist", "index.js"))
  const packedEntry = execFileSync("tar", ["-xOf", tarball, "package/dist/index.js"], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 })
  assert.equal(Buffer.isBuffer(packedEntry), true)
  assert.equal(sha256(packedEntry), sha256(repoEntry), "the packed bundle matches the committed dist byte for byte")
  packedEntrySha = sha256(packedEntry)
  execFileSync("tar", ["-xzf", tarball, "-C", prepared])
  packedBundle = join(prepared, "package", "dist", "index.js")
  assert.notEqual(packedBundle, join(ROOT, "dist", "index.js"), "the host loads the extracted packed entry")
  mkdirSync(join(prepared, "package", "node_modules"), { recursive: true })
  symlinkSync(join(ROOT, "node_modules", "@opencode"), join(prepared, "package", "node_modules", "@opencode"), "dir")
})

after(() => {
  if (packRoot !== "") rmSync(packRoot, { recursive: true, force: true })
})

interface Scratch {
  readonly root: string
  readonly stateFile: string
  readonly traceFile: string
  readonly spentFile: string
  readonly dataHome: string
  readonly cursors: MemoryCursorStore
  db: number
}

function freshScratch(): Scratch {
  const root = mkdtempSync(join(tmpdir(), "catalog-236-fixture-"))
  const stateFile = join(root, "target-state.json")
  const traceFile = join(root, "target-trace.jsonl")
  const spentFile = join(root, "target-spent.json")
  writeFileSync(stateFile, `${JSON.stringify(createFixtureState(), null, 2)}\n`)
  writeFileSync(traceFile, "")
  writeFileSync(spentFile, "[]\n")
  return { root, stateFile, traceFile, spentFile, dataHome: join(root, "data"), cursors: memoryCursorStore(), db: 0 }
}

function grantRecords(hash: string) {
  const base = {
    consumer: HOST_CONSUMER,
    principal: CATALOG_FIXTURE_PRINCIPAL_ID,
    tenant: CATALOG_FIXTURE_TENANT_ID,
    manifestHash: hash,
  }
  return [
    { ...base, source: CATALOG_FIXTURE_TARGET.source, account: "work", grantId: "grn_synth_work" },
    { ...base, source: CATALOG_FIXTURE_TARGET.source, account: "personal", grantId: "grn_synth_personal" },
    { ...base, action: CATALOG_FIXTURE_TARGET.action, account: "work" },
    { ...base, action: CATALOG_FIXTURE_TARGET.action, account: "personal" },
  ]
}

async function openHost(scratch: Scratch, options: { readonly access?: "all" | "ask-changes" | "read-only" } = {}): Promise<SyntheticHost> {
  scratch.db += 1
  return await startSyntheticHost({
    catalogBundle: packedBundle,
    stateFile: scratch.stateFile,
    traceFile: scratch.traceFile,
    spentFile: scratch.spentFile,
    dataHome: scratch.dataHome,
    databasePath: join(scratch.root, `db-${scratch.db}`, "opencode.sqlite"),
    grant: { kid: KID, publicKey },
    cursors: scratch.cursors,
    grants: ({ target }) => grantRecords(target.hash),
    catalogOptions: { access: options.access ?? "all" },
  })
}

function catalogTarget(host: SyntheticHost): CatalogPlugin {
  const installed = host.targetInstalled
  return {
    target: installed.package,
    package: installed.package,
    version: installed.version,
    directory: installed.directory,
    manifest: installed.manifest,
    hash: installed.hash,
  }
}

async function readRequest(
  host: SyntheticHost,
  input: {
    readonly account: "work" | "personal"
    readonly grantId: string
    readonly since?: string
    readonly cursor?: string
    readonly limit?: number
  },
): Promise<BrokerRequest> {
  const installed = host.targetInstalled
  const base = {
    package: installed.package,
    version: installed.version,
    manifestHash: installed.hash,
    consumer: HOST_CONSUMER,
    source: CATALOG_FIXTURE_TARGET.source,
    account: input.account,
    grantId: input.grantId,
    selection: { kind: "whole" as const },
    ...(input.since === undefined ? {} : { since: input.since }),
    ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    ...(input.limit === undefined ? {} : { limit: input.limit }),
    cacheKey: `sha256:${"0".repeat(64)}`,
  }
  const cacheKey = await cacheKeyFor({
    target: catalogTarget(host),
    grants: parseGrants(grantRecords(installed.hash)),
    request: base,
    principal: CATALOG_FIXTURE_PRINCIPAL,
    now: Date.parse("2026-12-22T12:00:00.000Z"),
  })
  return { ...base, cacheKey }
}

function signedGrant(input: { readonly planId: string; readonly account: "work" | "personal"; readonly manifest: string; readonly jti?: string }): string {
  const now = Math.floor(Date.now() / 1000)
  return signGrant({
    key: privateKey,
    kid: KID,
    audience: CATALOG_FIXTURE_TARGET.package,
    consumer: HOST_CONSUMER,
    capability: "synth.save_note",
    account: input.account,
    scope: {},
    act: CATALOG_FIXTURE_TARGET.action,
    input: { planId: input.planId },
    manifest: input.manifest,
    iat: now,
    exp: now + 60,
    jti: input.jti ?? randomUUID(),
    cfm: true,
  })
}

function expectedEvent(row: CatalogFixtureEvent, account: "work" | "personal") {
  const label = account === "work" ? "Work synthetic profile" : "Personal synthetic profile"
  return makeEvent({
    source: "notes",
    account,
    external_id: row.id,
    kind: "doc",
    occurred_at: row.occurred_at,
    actors: [{ role: "from", id: `mailto:${account}@synth.example`, name: label }],
    title: row.title,
    text: row.text,
  })
}

function expectedPage(
  account: "work" | "personal",
  rows: readonly CatalogFixtureEvent[],
  options: { readonly position: number; readonly since?: string; readonly more: boolean },
) {
  const label = account === "work" ? "Work synthetic profile" : "Personal synthetic profile"
  return {
    source: "notes",
    account,
    owner: { id: `mailto:${account}@synth.example`, label },
    events: rows.map((row) => expectedEvent(row, account)),
    cursor: encodeBoundCursor(
      { plugin: "synth", source: "notes", account },
      { position: options.position, ...(options.since === undefined ? {} : { since: options.since }) },
    ),
    more: options.more,
    trust: "untrusted",
    plugin: CATALOG_FIXTURE_TARGET.package,
    asOf: "2026-11-25T09:00:00.000Z",
  }
}

function previewRequest(account: string, text: string, manifestHash: string, version: string) {
  return {
    package: CATALOG_FIXTURE_TARGET.package,
    version,
    manifestHash,
    consumer: HOST_CONSUMER,
    action: CATALOG_FIXTURE_TARGET.action,
    account,
    input: { text },
  }
}

function commitRequest(account: string, planId: string, grant: string, manifestHash: string, version: string) {
  return {
    package: CATALOG_FIXTURE_TARGET.package,
    version,
    manifestHash,
    consumer: HOST_CONSUMER,
    action: CATALOG_FIXTURE_TARGET.action,
    account,
    planId,
    grant,
  }
}

const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/u
const STATUS_ENVELOPE = { sessionID: "<fenced-session>", input: {}, traceparent: "<traceparent>" }
const planEnvelope = (account: string, text: string) => ({
  sessionID: "<fenced-session>",
  input: { text, account },
  consumer: HOST_CONSUMER,
  traceparent: "<traceparent>",
})
const saveEnvelope = (planId: string, grant: string) => ({
  sessionID: "<fenced-session>",
  input: { planId },
  grant,
  consumer: HOST_CONSUMER,
  traceparent: "<traceparent>",
})
const eventsEnvelope = (input: Readonly<Record<string, unknown>>) => ({
  sessionID: "<fenced-session>",
  input,
  traceparent: "<traceparent>",
})

function normalizedAttempts(entries: readonly BoundaryAttempt[]) {
  return entries.map((entry) => {
    assert.deepEqual(Object.keys(entry).sort(), ["envelope", "method"])
    const envelope = clone(entry.envelope)
    assert.equal(typeof envelope["sessionID"], "string")
    assert.ok(String(envelope["sessionID"]).length > 0)
    envelope["sessionID"] = "<fenced-session>"
    assert.equal(typeof envelope["traceparent"], "string")
    assert.match(String(envelope["traceparent"]), TRACEPARENT)
    envelope["traceparent"] = "<traceparent>"
    return { method: entry.method, envelope }
  })
}

function sliceTrace(host: SyntheticHost, from: number) {
  return normalizedAttempts(host.readTrace().slice(from))
}

test("the packed catalogue fixture drives status, list and broker_read over two distinguishable pages across restarts, final cursor continuation and wrong alias refusals", async () => {
  const scratch = freshScratch()
  let host: SyntheticHost | undefined
  try {
    host = await openHost(scratch)
    assert.equal(packedEntrySha, sha256(readFileSync(packedBundle)))

    const status = await host.call("status", {})
    assert.deepEqual(status, {
      ok: true,
      output: {
        name: "catalog",
        version: "0.0.9",
        host: {
          version: "2.6.7",
          range: "2.6.7",
          tested: [],
          note: "OpenCode 2.6.7 is the supported target for catalog, and has not been recorded as tested yet.",
        },
        state: "ready",
        accounts: [],
        unguardedAgents: [],
        nextStep: null,
      },
    })
    assert.deepEqual(host.readTrace(), [], "the catalogue's own status dispatches nothing to the target")

    const listed = await host.call("list", {})
    assert.ok(listed.ok)
    const listing = listed.output as { readonly trust: string; readonly asOf: string; readonly plugins: unknown[]; readonly problems: unknown[] }
    assert.match(listing.asOf, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
    assert.deepEqual(
      { ...listing, asOf: "<asOf>" },
      {
        trust: "untrusted",
        asOf: "<asOf>",
        plugins: [
          {
            target: CATALOG_FIXTURE_TARGET.package,
            package: CATALOG_FIXTURE_TARGET.package,
            version: CATALOG_FIXTURE_TARGET.version,
            manifest: clone(CATALOG_FIXTURE_TARGET_CAPABILITIES),
            hash: host.targetInstalled.hash,
            status: {
              ok: true,
              status: {
                name: "synth",
                version: "1.0.0",
                host: {
                  version: "2.6.7",
                  range: "2.6.7",
                  tested: [],
                  note: "OpenCode 2.6.7 is the supported target for synth, and has not been recorded as tested yet.",
                },
                state: "ready",
                accounts: [
                  { alias: "work", state: "ready", owner: { id: "mailto:work@synth.example", label: "Work synthetic profile", verified: true } },
                  { alias: "personal", state: "ready", owner: { id: "mailto:personal@synth.example", label: "Personal synthetic profile", verified: true } },
                ],
                unguardedAgents: [],
                nextStep: null,
              },
            },
          },
        ],
        problems: [],
      },
    )
    assert.deepEqual(sliceTrace(host, 0), [{ method: "status", envelope: STATUS_ENVELOPE }])

    const initial = createFixtureState()
    assert.deepEqual(host.readState(), initial)
    const workRows = initial.events.work
    const personalRows = initial.events.personal

    const pageOneRequest = await readRequest(host, { account: "work", grantId: "grn_synth_work", since: "2026-11-18T10:30:00.000Z", limit: 1 })
    const traceBeforeRead = host.readTrace().length
    const pageOneValue = expectedPage("work", [workRows[1]!], { position: 1, since: "2026-11-18T10:30:00.000Z", more: true })
    const pageOne = await host.call("broker_read", { request: pageOneRequest })
    assert.deepEqual(pageOne, { ok: true, output: { offered: true, ok: true, value: pageOneValue } })
    const pageOneCursor = pageOneValue.cursor
    assert.ok(pageOneCursor.length > 0)
    assert.deepEqual(sliceTrace(host, traceBeforeRead), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "status", envelope: STATUS_ENVELOPE },
      {
        method: "events_list",
        envelope: eventsEnvelope({ source: "notes", since: "2026-11-18T10:30:00.000Z", limit: 1, account: "work" }),
      },
    ])
    assert.deepEqual(host.readState(), initial)

    await host.close()
    host = await openHost(scratch)
    const pageTwoRequest = await readRequest(host, { account: "work", grantId: "grn_synth_work", cursor: pageOneCursor, limit: 1 })
    const traceBeforePageTwo = host.readTrace().length
    const pageTwoValue = expectedPage("work", [workRows[2]!], { position: 2, since: "2026-11-18T10:30:00.000Z", more: false })
    const pageTwo = await host.call("broker_read", { request: pageTwoRequest })
    assert.deepEqual(pageTwo, { ok: true, output: { offered: true, ok: true, value: pageTwoValue } })
    const pageTwoCursor = pageTwoValue.cursor
    assert.notEqual(pageTwoCursor, pageOneCursor, "two distinguishable non-empty pages answer distinct cursors")
    assert.deepEqual(sliceTrace(host, traceBeforePageTwo), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "events_list", envelope: eventsEnvelope({ source: "notes", cursor: pageOneCursor, limit: 1, account: "work" }) },
    ])
    const seen = [
      ...pageOneValue.events.map((event) => event.external_id),
      ...pageTwoValue.events.map((event) => event.external_id),
    ]
    assert.deepEqual(seen, ["work-note-2", "work-note-3"])
    assert.equal(new Set(seen).size, seen.length, "the pages lose and repeat no event")

    // Final cursor continuation after another restart returns the exact empty page.
    await host.close()
    host = await openHost(scratch)
    const finalRequest = await readRequest(host, { account: "work", grantId: "grn_synth_work", cursor: pageTwoCursor, limit: 1 })
    const traceBeforeFinal = host.readTrace().length
    const finalValue = expectedPage("work", [], { position: 2, since: "2026-11-18T10:30:00.000Z", more: false })
    const finalRead = await host.call("broker_read", { request: finalRequest })
    assert.deepEqual(finalRead, { ok: true, output: { offered: true, ok: true, value: finalValue } })
    assert.deepEqual(sliceTrace(host, traceBeforeFinal), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "events_list", envelope: eventsEnvelope({ source: "notes", cursor: pageTwoCursor, limit: 1, account: "work" }) },
    ])
    const finalCursor = finalValue.cursor
    assert.deepEqual(host.readState(), initial)

    // Wrong alias and wrong grant account are refused with no target dispatch and no state change.
    const traceBeforeWrongAlias = host.readTrace().length
    const wrongAliasRequest = await readRequest(host, { account: "personal", grantId: "grn_synth_personal", cursor: finalCursor, limit: 1 })
    const wrongAlias = await host.call("broker_read", { request: wrongAliasRequest })
    assert.deepEqual(wrongAlias, {
      ok: true,
      output: {
        offered: true,
        ok: false,
        code: "CURSOR_INVALID",
        message:
          "CURSOR_INVALID: the cursor has no stored binding state on this trusted host. Next step: Restart the source from the beginning; never reuse an unbound or missing cursor.",
        next: "Restart the source from the beginning; never reuse an unbound or missing cursor.",
      },
    })
    assert.equal(host.readTrace().length, traceBeforeWrongAlias, "a rejected cursor alias dispatches nothing to the target")
    assert.deepEqual(host.readState(), initial)

    const wrongGrantRequest = {
      package: host.targetInstalled.package,
      version: host.targetInstalled.version,
      manifestHash: host.targetInstalled.hash,
      consumer: HOST_CONSUMER,
      source: CATALOG_FIXTURE_TARGET.source,
      account: "personal",
      grantId: "grn_synth_work",
      selection: { kind: "whole" as const },
      limit: 1,
      cacheKey: `sha256:${"0".repeat(64)}`,
    }
    const wrongGrant = await host.call("broker_read", { request: wrongGrantRequest })
    assert.deepEqual(wrongGrant, {
      ok: true,
      output: {
        offered: true,
        ok: false,
        code: "PERMISSION_DENIED",
        message:
          "PERMISSION_DENIED: the grant for fixture-consumer on synth.notes is for another account. Next step: Ask the person to grant personal, or read the granted account.",
        next: "Ask the person to grant personal, or read the granted account.",
      },
    })
    assert.equal(host.readTrace().length, traceBeforeWrongAlias)
    assert.deepEqual(host.readState(), initial)

    // Positive personal page: a different owner and only the personal events.
    const personalRequest = await readRequest(host, { account: "personal", grantId: "grn_synth_personal", since: "2026-11-18T10:30:00.000Z", limit: 1 })
    const traceBeforePersonal = host.readTrace().length
    const personalValue = expectedPage("personal", [personalRows[1]!], { position: 1, since: "2026-11-18T10:30:00.000Z", more: false })
    const personalRead = await host.call("broker_read", { request: personalRequest })
    assert.deepEqual(personalRead, { ok: true, output: { offered: true, ok: true, value: personalValue } })
    assert.deepEqual(sliceTrace(host, traceBeforePersonal), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "status", envelope: STATUS_ENVELOPE },
      {
        method: "events_list",
        envelope: eventsEnvelope({ source: "notes", since: "2026-11-18T10:30:00.000Z", limit: 1, account: "personal" }),
      },
    ])
    assert.deepEqual(host.readState(), initial)

    // Add one old row (before the preserved since) and one new row to the synthetic provider state, restart and
    // continue from the final cursor: only the new row is returned, proving the time filter survives cursor restart.
    const changed = clone(initial)
    ;(changed.events.work as CatalogFixtureEvent[]).push(
      { id: "work-note-old", occurred_at: "2026-11-18T09:00:00.000Z", title: "Old work note", text: "Before the preserved since." },
      { id: "work-note-new", occurred_at: "2026-11-20T09:00:00.000Z", title: "New work note", text: "After the preserved since." },
    )
    writeFileSync(scratch.stateFile, `${JSON.stringify(changed, null, 2)}\n`)
    await host.close()
    host = await openHost(scratch)
    const afterAddRequest = await readRequest(host, { account: "work", grantId: "grn_synth_work", cursor: finalCursor, limit: 1 })
    const traceBeforeAfterAdd = host.readTrace().length
    const newRow = changed.events.work.find((row) => row.id === "work-note-new")
    assert.ok(newRow !== undefined)
    const afterAddValue = expectedPage("work", [newRow], { position: 3, since: "2026-11-18T10:30:00.000Z", more: false })
    const afterAdd = await host.call("broker_read", { request: afterAddRequest })
    assert.deepEqual(afterAdd, { ok: true, output: { offered: true, ok: true, value: afterAddValue } })
    assert.deepEqual(sliceTrace(host, traceBeforeAfterAdd), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "events_list", envelope: eventsEnvelope({ source: "notes", cursor: finalCursor, limit: 1, account: "work" }) },
    ])
    assert.deepEqual(host.readState(), changed)
    assert.deepEqual(host.readState().events.personal, initial.events.personal)
  } finally {
    await host?.close()
    rmSync(scratch.root, { recursive: true, force: true })
  }
})

test("the packed catalogue fixture proves fresh permission asks, zero dispatch before approval, one approved write, plan replay and restart without a double commit", async () => {
  const scratch = freshScratch()
  let host: SyntheticHost | undefined
  try {
    host = await openHost(scratch, { access: "ask-changes" })
    const installed = host.targetInstalled
    const manifestHash = installed.hash
    const version = installed.version
    const initial = createFixtureState()
    const sessionID = await host.session()
    const actionAsks = () => host!.asks.filter((ask) => ask.action === "catalog.broker_act_commit")
    const preview = async (account: "work" | "personal", text: string) => {
      const answer = await host!.call("broker_act", { request: previewRequest(account, text, manifestHash, version) }, { sessionID })
      assert.ok(answer.ok)
      const body = answer.output as { readonly phase: string; readonly preview: { readonly planId: string } }
      assert.equal(body.phase, "preview")
      assert.match(body.preview.planId, /^[A-Za-z0-9_-]+$/u)
      return { answer, planId: body.preview.planId }
    }

    // A declined permission ask dispatches nothing to the target and leaves the complete state unchanged.
    const traceBeforeDeclinedPreview = host.readTrace().length
    const declinedPreview = await preview("work", "Declined fixture note.")
    assert.deepEqual(declinedPreview.answer, {
      ok: true,
      output: {
        phase: "preview",
        preview: {
          planId: declinedPreview.planId,
          method: "save_note",
          output: { text: "Declined fixture note.", account: "work" },
          changes: ["Write a note to the synthetic work account."],
          trust: "untrusted",
        },
      },
    })
    assert.deepEqual(sliceTrace(host, traceBeforeDeclinedPreview), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "plan_note", envelope: planEnvelope("work", "Declined fixture note.") },
    ])
    assert.deepEqual(host.readState(), initial)
    const declinedPlanId = declinedPreview.planId
    const traceBeforeDenied = host.readTrace().length
    let denyAsk: { readonly id: string } | undefined
    const denied = await host.call(
      "broker_act_commit",
      {
        request: commitRequest("work", declinedPlanId, signedGrant({ planId: declinedPlanId, account: "work", manifest: manifestHash }), manifestHash, version),
      },
      {
        sessionID,
        answerAsk: "reject",
        onAsk: (ask) => {
          denyAsk = ask
          assert.equal(ask.action, "catalog.broker_act_commit")
          assert.deepEqual(ask.resources, ["default:*"])
          assert.equal(host!.readTrace().length, traceBeforeDenied, "the target is not dispatched while the permission ask is pending")
          assert.equal(host!.readTrace().slice(traceBeforeDenied).some((entry) => entry.method === "save_note"), false)
          assert.deepEqual(host!.readState(), initial)
        },
      },
    )
    assert.deepEqual(denied, {
      ok: false,
      code: "PERMISSION_DENIED",
      message:
        "PERMISSION_DENIED: catalog.broker_act_commit was refused: No reason was given. Next step: The person declined this change, or cannot be asked in this run. Do not ask again, do not try another tool for the same change, and do not look for another way. Tell the person it was not done.",
    })
    assert.equal(host.readTrace().length, traceBeforeDenied)
    assert.deepEqual(host.readState(), initial)
    assert.equal(actionAsks().length, 1)
    assert.equal(actionAsks()[0]?.decision, "reject")
    assert.ok(denyAsk !== undefined)

    // Approved work preview and a wrong-plan grant refused by the target before any applied write.
    const traceBeforeApprovedPreview = host.readTrace().length
    const approvedPreview = await preview("work", CATALOG_FIXTURE_NOTE_TEXT)
    const planId = approvedPreview.planId
    assert.deepEqual(approvedPreview.answer, {
      ok: true,
      output: {
        phase: "preview",
        preview: {
          planId,
          method: "save_note",
          output: { text: CATALOG_FIXTURE_NOTE_TEXT, account: "work" },
          changes: ["Write a note to the synthetic work account."],
          trust: "untrusted",
        },
      },
    })
    assert.deepEqual(sliceTrace(host, traceBeforeApprovedPreview), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "plan_note", envelope: planEnvelope("work", CATALOG_FIXTURE_NOTE_TEXT) },
    ])
    assert.deepEqual(host.readState(), initial)

    const wrongGrant = signedGrant({ planId: "another-plan-id", account: "work", manifest: manifestHash })
    const traceBeforeWrongPlan = host.readTrace().length
    const wrongPlan = await host.call(
      "broker_act_commit",
      { request: commitRequest("work", planId, wrongGrant, manifestHash, version) },
      {
        sessionID,
        answerAsk: "once",
        onAsk: (ask) => {
          assert.equal(ask.action, "catalog.broker_act_commit")
          assert.equal(host!.readTrace().length, traceBeforeWrongPlan)
          assert.deepEqual(host!.readState(), initial)
        },
      },
    )
    assert.deepEqual(wrongPlan, {
      ok: false,
      code: "GRANT_INVALID",
      message: "GRANT_INVALID: the input is not the input the grant was signed for. Next step: Ask the host to issue a fresh grant for this action and input.",
    })
    assert.deepEqual(host.readState(), initial)
    assert.deepEqual(sliceTrace(host, traceBeforeWrongPlan), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "save_note", envelope: saveEnvelope(planId, wrongGrant) },
    ])

    // Actual approval: the target boundary is untouched before the reply and writes once after it.
    const grantJti = randomUUID()
    const goodGrant = signedGrant({ planId, account: "work", manifest: manifestHash, jti: grantJti })
    const traceBeforeApproved = host.readTrace().length
    let approvedAsk: { readonly id: string } | undefined
    const approved = await host.call(
      "broker_act_commit",
      { request: commitRequest("work", planId, goodGrant, manifestHash, version) },
      {
        sessionID,
        answerAsk: "once",
        onAsk: (ask) => {
          approvedAsk = ask
          assert.equal(ask.action, "catalog.broker_act_commit")
          assert.deepEqual(ask.resources, ["default:*"])
          assert.notEqual(ask.id, denyAsk?.id, "the approval ask is a fresh decision, not the earlier refusal")
          assert.equal(host!.readTrace().length, traceBeforeApproved, "no target dispatch before the approval reply")
          assert.deepEqual(host!.readState(), initial)
        },
      },
    )
    assert.ok(approvedAsk !== undefined)
    assert.deepEqual(approved, {
      ok: true,
      output: {
        phase: "commit",
        result: {
          trust: "untrusted",
          output: { text: CATALOG_FIXTURE_NOTE_TEXT, account: "work" },
          account: "work",
        },
      },
    })
    const afterWorkWrite = clone(initial)
    ;(afterWorkWrite.notes.work as string[]).push(CATALOG_FIXTURE_NOTE_TEXT)
    assert.deepEqual(host.readState(), afterWorkWrite)
    assert.deepEqual(sliceTrace(host, traceBeforeApproved), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "save_note", envelope: saveEnvelope(planId, goodGrant) },
    ])

    // Replaying the plan with the already-spent grant is refused by the target after a fresh ask, with no write.
    const traceBeforeReplaySpent = host.readTrace().length
    let replaySpentAsk: { readonly id: string } | undefined
    const replaySpent = await host.call(
      "broker_act_commit",
      { request: commitRequest("work", planId, goodGrant, manifestHash, version) },
      {
        sessionID,
        answerAsk: "once",
        onAsk: (ask) => {
          replaySpentAsk = ask
          assert.notEqual(ask.id, approvedAsk?.id)
          assert.equal(host!.readTrace().length, traceBeforeReplaySpent)
          assert.deepEqual(host!.readState(), afterWorkWrite)
        },
      },
    )
    assert.deepEqual(replaySpent, {
      ok: false,
      code: "GRANT_INVALID",
      message: "GRANT_INVALID: the grant has already been used. Next step: Ask the host to issue a fresh single-use grant.",
    })
    assert.deepEqual(host.readState(), afterWorkWrite)
    const spentSlice = sliceTrace(host, traceBeforeReplaySpent)
    assert.deepEqual(spentSlice, [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "save_note", envelope: saveEnvelope(planId, goodGrant) },
    ])
    const spentSave = spentSlice[1]?.envelope as { readonly grant?: string } | undefined
    assert.equal(spentSave?.grant, goodGrant, "the trace preserves the exact same grant identity")
    assert.ok(replaySpentAsk !== undefined)

    // Replaying the same plan with a fresh single-use grant for that plan returns the first result without a second
    // commit handler application.
    const traceBeforeReplayFresh = host.readTrace().length
    const freshGrant = signedGrant({ planId, account: "work", manifest: manifestHash })
    assert.notEqual(freshGrant, goodGrant)
    const replayFresh = await host.call(
      "broker_act_commit",
      { request: commitRequest("work", planId, freshGrant, manifestHash, version) },
      {
        sessionID,
        answerAsk: "once",
        onAsk: (ask) => {
          assert.notEqual(ask.id, replaySpentAsk?.id)
          assert.equal(host!.readTrace().length, traceBeforeReplayFresh)
          assert.deepEqual(host!.readState(), afterWorkWrite)
        },
      },
    )
    assert.deepEqual(replayFresh, approved)
    assert.deepEqual(host.readState(), afterWorkWrite)
    const freshSlice = sliceTrace(host, traceBeforeReplayFresh)
    assert.deepEqual(freshSlice, [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "save_note", envelope: saveEnvelope(planId, freshGrant) },
    ])
    assert.ok(freshSlice[1] !== undefined)
    const freshSave = freshSlice[1].envelope as { readonly grant?: string }
    assert.notEqual(freshSave.grant, goodGrant)
    assert.equal(host.readState().notes.work.length, 1)

    // Negative account routing refuses an unknown alias before any plan or write dispatch.
    const traceBeforeUnknown = host.readTrace().length
    const unknown = await host.call("broker_act", { request: previewRequest("other", "Unknown alias.", manifestHash, version) }, { sessionID })
    assert.deepEqual(unknown, {
      ok: false,
      code: "ACCOUNT_UNKNOWN",
      message: "ACCOUNT_UNKNOWN: @we-the-rebel-alliance/synthetic-target-plugin has no account other. Next step: Pass account as one of work, personal.",
    })
    assert.deepEqual(sliceTrace(host, traceBeforeUnknown), [{ method: "status", envelope: STATUS_ENVELOPE }])
    assert.equal(host.readTrace().slice(traceBeforeUnknown).some((entry) => entry.method === "plan_note" || entry.method === "save_note"), false)
    assert.deepEqual(host.readState(), afterWorkWrite)

    // The second synthetic profile routes to its own note array while the work sibling stays isolated.
    const traceBeforePersonalPreview = host.readTrace().length
    const personalPreview = await preview("personal", "Personal fixture note.")
    const personalPlanId = personalPreview.planId
    assert.deepEqual(personalPreview.answer, {
      ok: true,
      output: {
        phase: "preview",
        preview: {
          planId: personalPlanId,
          method: "save_note",
          output: { text: "Personal fixture note.", account: "personal" },
          changes: ["Write a note to the synthetic personal account."],
          trust: "untrusted",
        },
      },
    })
    assert.deepEqual(sliceTrace(host, traceBeforePersonalPreview), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "plan_note", envelope: planEnvelope("personal", "Personal fixture note.") },
    ])
    assert.deepEqual(host.readState(), afterWorkWrite)
    const personalGrant = signedGrant({ planId: personalPlanId, account: "personal", manifest: manifestHash })
    const traceBeforePersonalCommit = host.readTrace().length
    const personalCommit = await host.call(
      "broker_act_commit",
      { request: commitRequest("personal", personalPlanId, personalGrant, manifestHash, version) },
      {
        sessionID,
        answerAsk: "once",
        onAsk: (ask) => {
          assert.equal(ask.action, "catalog.broker_act_commit")
          assert.deepEqual(ask.resources, ["default:*"])
          assert.equal(host!.readTrace().length, traceBeforePersonalCommit, "no extra target attempt before the personal approval reply")
          assert.deepEqual(sliceTrace(host!, traceBeforePersonalCommit), [])
          assert.deepEqual(host!.readState(), afterWorkWrite)
        },
      },
    )
    assert.deepEqual(personalCommit, {
      ok: true,
      output: {
        phase: "commit",
        result: {
          trust: "untrusted",
          output: { text: "Personal fixture note.", account: "personal" },
          account: "personal",
        },
      },
    })
    const afterPersonalWrite = clone(afterWorkWrite)
    ;(afterPersonalWrite.notes.personal as string[]).push("Personal fixture note.")
    assert.deepEqual(host.readState(), afterPersonalWrite)
    assert.deepEqual(host.readState().notes.work, [CATALOG_FIXTURE_NOTE_TEXT])
    assert.deepEqual(host.readState().events, initial.events)
    assert.deepEqual(sliceTrace(host, traceBeforePersonalCommit), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "save_note", envelope: saveEnvelope(personalPlanId, personalGrant) },
    ])

    // Every commit call produced its own fresh ask with the exact method and resource.
    const asks = actionAsks()
    assert.equal(asks.length, 6)
    assert.equal(new Set(asks.map((ask) => ask.id)).size, asks.length)
    assert.deepEqual(asks.map((ask) => [ask.action, ask.resources, ask.decision]), [
      ["catalog.broker_act_commit", ["default:*"], "reject"],
      ["catalog.broker_act_commit", ["default:*"], "once"],
      ["catalog.broker_act_commit", ["default:*"], "once"],
      ["catalog.broker_act_commit", ["default:*"], "once"],
      ["catalog.broker_act_commit", ["default:*"], "once"],
      ["catalog.broker_act_commit", ["default:*"], "once"],
    ])
    for (const ask of asks) {
      assert.equal(ask.raw["action"], ask.action)
      assert.deepEqual(ask.raw["resources"], ask.resources)
      const metadata = ask.raw["metadata"] as { readonly required?: unknown } | undefined
      assert.equal(metadata?.required, true)
    }

    // Restart the host and replay the completed work plan with a fresh grant: the same exact result returns and the
    // durable target state still holds one work note, with no second commit handler application.
    const traceLengthBeforeRestart = host.readTrace().length
    await host.close()
    host = await openHost(scratch, { access: "ask-changes" })
    const restartSession = await host.session()
    const restartGrant = signedGrant({ planId, account: "work", manifest: manifestHash })
    assert.notEqual(restartGrant, goodGrant)
    assert.notEqual(restartGrant, freshGrant)
    const restartReplay = await host.call(
      "broker_act_commit",
      { request: commitRequest("work", planId, restartGrant, manifestHash, version) },
      {
        sessionID: restartSession,
        answerAsk: "once",
        onAsk: (ask) => {
          assert.equal(ask.action, "catalog.broker_act_commit")
          assert.deepEqual(ask.resources, ["default:*"])
          assert.equal(host!.readTrace().length, traceLengthBeforeRestart, "no target dispatch before the post-restart approval reply")
          assert.deepEqual(sliceTrace(host!, traceLengthBeforeRestart), [])
          assert.deepEqual(host!.readState(), afterPersonalWrite)
        },
      },
    )
    assert.deepEqual(restartReplay, approved)
    assert.deepEqual(host.readState(), afterPersonalWrite)
    assert.equal(host.readState().notes.work.length, 1)
    assert.deepEqual(sliceTrace(host, traceLengthBeforeRestart), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "save_note", envelope: saveEnvelope(planId, restartGrant) },
    ])
    assert.equal(actionAsks().length, 1, "the restarted host asks a fresh decision for the restarted commit")
  } finally {
    await host?.close()
    rmSync(scratch.root, { recursive: true, force: true })
  }
})

test("the packed catalogue fixture reports exact uncertainty after an applied write whose response is lost and never retries or re-dispatches automatically", async () => {
  const scratch = freshScratch()
  let host: SyntheticHost | undefined
  try {
    host = await openHost(scratch, { access: "ask-changes" })
    const installed = host.targetInstalled
    const manifestHash = installed.hash
    const version = installed.version
    const initial = createFixtureState()
    assert.deepEqual(host.readState(), initial)
    assert.deepEqual(host.readTrace(), [], "setup and activation dispatch nothing to the target")
    const sessionID = await host.session()
    const traceBeforePreview = host.readTrace().length
    assert.equal(traceBeforePreview, 0)
    const preview = await host.call(
      "broker_act",
      { request: previewRequest("work", "Uncertain fixture note.", manifestHash, version) },
      { sessionID },
    )
    assert.ok(preview.ok)
    const previewBody = preview.output as { readonly phase: string; readonly preview: { readonly planId: string } }
    assert.equal(previewBody.phase, "preview")
    const planId = previewBody.preview.planId
    assert.deepEqual(preview, {
      ok: true,
      output: {
        phase: "preview",
        preview: {
          planId,
          method: "save_note",
          output: { text: "Uncertain fixture note.", account: "work" },
          changes: ["Write a note to the synthetic work account."],
          trust: "untrusted",
        },
      },
    })
    assert.deepEqual(sliceTrace(host, 0), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "plan_note", envelope: planEnvelope("work", "Uncertain fixture note.") },
    ])
    assert.deepEqual(host.readState(), initial)

    // The disposable target applies the write and then loses its response once.
    const faultFile = `${scratch.stateFile}.fault.json`
    writeFileSync(faultFile, `${JSON.stringify({ method: "save_note", afterWrite: true })}\n`)
    const grant = signedGrant({ planId, account: "work", manifest: manifestHash })
    const traceBeforeFault = host.readTrace().length
    assert.equal(traceBeforeFault, 2)
    const lost = await host.call(
      "broker_act_commit",
      { request: commitRequest("work", planId, grant, manifestHash, version) },
      {
        sessionID,
        answerAsk: "once",
        onAsk: (ask) => {
          assert.equal(ask.action, "catalog.broker_act_commit")
          assert.deepEqual(ask.resources, ["default:*"])
          assert.equal(host!.readTrace().length, traceBeforeFault, "no target dispatch before the approval reply")
          assert.deepEqual(sliceTrace(host!, 0), [
            { method: "status", envelope: STATUS_ENVELOPE },
            { method: "plan_note", envelope: planEnvelope("work", "Uncertain fixture note.") },
          ])
          assert.deepEqual(host!.readState(), initial)
        },
      },
    )
    assert.deepEqual(lost, {
      ok: false,
      code: "UNAVAILABLE",
      message:
        "UNAVAILABLE: broker_act_commit was dispatched, but its outcome could not be confirmed: save_note was dispatched, but its outcome could not be confirmed: the synthetic target. Next step: Do not retry automatically. Reconcile the outcome from the provider, then use an authorised status lookup before deciding.",
    })
    const afterLostWrite = clone(initial)
    ;(afterLostWrite.notes.work as string[]).push("Uncertain fixture note.")
    assert.deepEqual(host.readState(), afterLostWrite, "the write was applied before the response was lost")
    assert.deepEqual(sliceTrace(host, 0), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "plan_note", envelope: planEnvelope("work", "Uncertain fixture note.") },
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "save_note", envelope: saveEnvelope(planId, grant) },
    ])
    assert.deepEqual(sliceTrace(host, traceBeforeFault), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "save_note", envelope: saveEnvelope(planId, grant) },
    ])
    assert.equal(existsSync(faultFile), false)

    // A replay with a fresh grant is refused as already uncertain and neither retries nor applies a second write.
    const freshGrant = signedGrant({ planId, account: "work", manifest: manifestHash })
    const traceBeforeReplay = host.readTrace().length
    assert.equal(traceBeforeReplay, 4)
    const replay = await host.call(
      "broker_act_commit",
      { request: commitRequest("work", planId, freshGrant, manifestHash, version) },
      {
        sessionID,
        answerAsk: "once",
        onAsk: (ask) => {
          assert.equal(ask.action, "catalog.broker_act_commit")
          assert.deepEqual(ask.resources, ["default:*"])
          assert.equal(host!.readTrace().length, traceBeforeReplay)
          assert.deepEqual(host!.readState(), afterLostWrite)
        },
      },
    )
    assert.deepEqual(replay, {
      ok: false,
      code: "PLAN_USED",
      message:
        "PLAN_USED: broker_act_commit was dispatched, but its outcome could not be confirmed. Next step: Do not retry automatically. Reconcile the outcome from the provider, then use an authorised status lookup before deciding.",
    })
    assert.deepEqual(host.readState(), afterLostWrite)
    assert.equal(host.readState().notes.work.length, 1)
    const fullTrace = [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "plan_note", envelope: planEnvelope("work", "Uncertain fixture note.") },
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "save_note", envelope: saveEnvelope(planId, grant) },
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "save_note", envelope: saveEnvelope(planId, freshGrant) },
    ]
    assert.deepEqual(sliceTrace(host, 0), fullTrace)
    assert.deepEqual(sliceTrace(host, traceBeforeReplay), [
      { method: "status", envelope: STATUS_ENVELOPE },
      { method: "save_note", envelope: saveEnvelope(planId, freshGrant) },
    ])

    // Disposal performs no extra target attempt and leaves the complete target state unchanged.
    const traceBeforeClose = host.readTrace().length
    const closingHost = host
    await closingHost.close()
    assert.equal(closingHost.readTrace().length, traceBeforeClose)
    assert.deepEqual(sliceTrace(closingHost, 0), fullTrace)
    assert.deepEqual(closingHost.readState(), afterLostWrite)
    host = undefined
  } finally {
    await host?.close()
    rmSync(scratch.root, { recursive: true, force: true })
  }
})
