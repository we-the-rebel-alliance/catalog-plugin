# Architecture

## Layers

| Layer | Files | Does |
|---|---|---|
| Entry | `src/index.ts` | `Plugin.define({ id, setup })`, the host gate, the one `register` call and the installed-set watcher |
| Manifest | `src/manifest.ts` | reads `package.json` `capabilities` and checks it with the contract's validator |
| Requests | `src/requests.ts` | the two wire requests and the relayed status shape, checked strictly |
| Grants | `src/grants.ts` | validation and lookup of the current grants returned by the trusted host authority provider, before a fence |
| Spending | `src/spend.ts` | combined action effects, host spending authority, structured preview bounds and measured commit usage |
| Handlers | `src/handlers/` | one handler per method: the input, the answer schema, the description and the work |
| Host | `src/host/` | the contract's `ReadHost` over OpenCode, the target resolution and the account resolution |
| Skills | `src/skills.ts` | reads `skills/*/SKILL.md`, parses its YAML frontmatter, and registers each with `ctx.skill.transform` |
| Watch | `src/watch.ts` | the installed-set signature and the one `changed` nudge |
| Failures | `src/failure.ts` | a contract failure reported in the contract's form, and a redacted unknown one |

`register` from the contract wires doors 1 to 3: one agent tool per method in the `catalog` namespace, the same tools in
Code Mode, one RPC registration under `catalog`, the permission assertions, and the access rules inserted into every
agent. This repository never calls `ctx.tool`, `ctx.rpc.register` or `ctx.permission` itself. `src/host/` is the one
place that opens a session or calls another plugin's RPC.

## The call path

1. OpenCode loads `dist/index.js` through the package's `./server` export and calls `setup(ctx)`.
2. `assertHost` refuses a host that lacks a required API; another release than 2.6.7 starts and is reported as untested.
3. `register` checks the handler table against `capabilities.methods`, generates the access rules into every agent,
   registers the tools and the single RPC id, and builds the typed bus from that one registration.
4. `src/skills.ts` reads `skills/*/SKILL.md`, parses each frontmatter as YAML (the bundled `yaml` parser), checks the
   name, description and body, and registers each with `ctx.skill.transform`, because the contract's `register` wires
   methods, not skills.
5. The installed-set watcher records the host's plugin inventory and subscribes to `plugin.updated`; it emits through
   `registration.bus`.
6. A call passes the register's one gate (`catalog.<method>` on the method's resources), is validated against the
   handler's schema, and runs the handler.
7. Without a host authority, a broker handler uses `options.grants`. With one, it asks its private trusted host authority provider for the actual invocation; the provider supplies
   the verified host principal, current grants, authenticated destination, feed parameters, host capabilities and
   durable cursor store. A malformed answer is refused before any target status or session. The handler
   refuses a source or action the target does not declare in its own namespace; resolves the active grant in
   `src/grants.ts` by verified principal and tenant, consumer, account, manifest and `grantId`; compiles the source and
   runs the contract v2 read-policy preflight with `src/host/policy.ts` (a missing, stale, expired, disabled, empty,
   partial or wider selection, an unverified caller, or a missing or unknown param, is refused before any target status
   or session); verifies the supplied `cacheKey` against the plan; and checks events cursors with the contract's stored
   record and `verifyCursorCommit`, bound expiry, the trusted host cursor store and an explicit restart on missing state.
   Typed `$me` conditions validate non-`$me` params before any status lookup, then resolve `$me` against the verified
   caller or an affirmative `verified: true` target account owner. It reads the target's `status` for its account
   aliases and calls the contract's `read` or `act` module with a `ReadHost` bound to the calling session's agent and
   policy. For an action whose combined manifest effects include `spend`, the same pre-dispatch path refuses without a
   trusted host spending ceiling and approved plan bound, requires a positive structured USD preview bound within the
   ceiling and checks structured measured commit usage within the approved bound and current ceiling.
8. `read`/`act` opens a session whose rules are exactly the grant's, calls the target's `status` and its method over RPC,
   checks the answer, and closes the session in a `finally`. `broker_read` returns every refusal as a `BrokerAnswer`
   with `offered: true, ok: false` and redacted fields, never a thrown transport error, so a consumer cannot fall through
   to an embedded read.
9. An act commit sends `{ sessionID, input: { planId }, grant, consumer }` to the target; the target's `register`
   verifies the grant, its key revocation state and single use, and spends the plan. A refusal writes nothing.

## The host

`src/host/broker.ts` implements the contract's three `ReadHost` calls over `@opencode/plugin` 2.6.7:

| `ReadHost` call | OpenCode call |
|---|---|
| `openSession({ rules, title })` | `ctx.session.create({ agent, title, permissions })`; `close` is `ctx.session.remove` |
| `status({ package })` | a session that allows only `<id>.status`, then that method over RPC |
| `call({ package, method, sessionID, input, grant?, consumer? })` | `ctx.rpc({ id, methods, events })` and the method, with the envelope OpenCode's RPC door takes |

The target's RPC id is its validated manifest's `plugin.name`, read from the package on disk. The request's `package`
is a lookup key, never an RPC id: a package that is not installed cannot name a plugin.

`src/host/target.ts` compares the request's `version` and `manifestHash` with the installed copy, checks that the
requested source or action is declared by the target in its own namespace, and resolves the account alias against the
target's own `status.accounts` through the contract's `statusAliases`.

`src/host/authority.ts` holds the private trusted host authority capability in a module-local `WeakMap` keyed by the
plugin context. A trusted loader calls `createHostAuthorityRegistration(provider).install(ctx)` from the same bundle
copy before setup; nothing is put in options, permission rules, manifest metadata, caller JSON or a context property.
The provider's `authorize(invocation)` is called for each actual invocation/checkpoint and returns the verified host
principal, current grants, authenticated destination, feed parameters, optional host capabilities, durable cursor store
and, for paid actions, the host-owned spending ceiling and approved plan bound. `src/host/policy.ts` validates that
answer, binds grants to verified principal/tenant/consumer, includes `feedParameters` consistently in authority
evidence and the binding/feed hashes, and returns current evidence to every contract read-policy checkpoint. With no
installed provider, as on stock OpenCode, the handlers use the person's `options.grants`.

## `list`

`list` backs the `catalog.list` capability and event. `listInstalledPlugins(ctx)` reads `ctx.plugin.list()`, resolves
each package through the OpenCode 2.6.7 cache, and reads, validates and hashes its manifest with the contract's
`manifest` module. Each listed plugin's status is read through the
same RPC door an app would use; a status that fails is reported as `status.ok: false`, and the list still answers. The
answer omits package directories and redacts listing problem lines; each relayed status is checked for the exact contract
shape and no unknown keys.

## State and caching

The catalogue keeps no content cache, no result cache, no grant authority and no cursor state of its own in process
memory. Events cursor records live in the trusted host provider's durable cursor store, and current authority is
re-read from the provider on every invocation/checkpoint; nothing is cached from options or setup. Per broker call it
reads the installed list once (a disk read per package), and it opens and closes one session per target call, one more
for the target's status. It holds no grant, no plan and no session after the call returns. The watcher keeps one
inventory signature and one event subscription for the plugin's lifetime; that subscription is not a per-request hook.

## OpenCode APIs

| API | Who calls it |
|---|---|
| `ctx.app.version` | `src/index.ts`, for the host gate and status |
| `ctx.plugin.list` | `list` and the watcher |
| `ctx.session.create`, `ctx.session.remove` | `src/host/broker.ts` |
| `ctx.rpc(definition)` | `src/host/broker.ts` |
| `ctx.event.subscribe` | `src/watch.ts` |
| `ctx.skill.transform` | `src/skills.ts` |
| `ctx.agent.list` | `register`, for `call.unguardedAgents()` |
| `ctx.agent.transform`, `ctx.tool.transform`, `ctx.rpc.register`, `ctx.permission.assert` | `register` only |

## Build

`scripts/build.mjs` bundles `src/index.ts` into `dist/index.js` with esbuild. `@opencode/*` stays external, because
OpenCode provides it; the contract modules and the YAML parser are bundled (with a `createRequire` banner for the
CommonJS parser), so a tag installs and runs with no build and no runtime dependency. `dist/` is committed; `npm run bundle` writes it, and CI fails when the committed copy differs from a fresh
bundle (`npm run bundle && git diff --exit-code dist/`).
