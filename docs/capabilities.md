# Capabilities

The catalogue declares five methods, no source and no action. The action an app offers to a person is the target
plugin's own `actions` entry, read from the manifest `tools.catalog.list` returns; the catalogue's `broker_act` and
`broker_act_commit` are the transport pair that runs that action through the contract's `act` module. The catalogue
declares no action of its own: the broker carries the target's plan id and grant inside the request, so it cannot also
be a contract action without replacing that protocol.

plugin-contract's docs name the broker calls `broker.read` and `broker.act`. A method name is `[a-z][a-z0-9_]*`
(contract §4), so the dot cannot be part of it: the RPC methods are `broker_read`, `broker_act` and
`broker_act_commit`, at `/api/rpc/catalog/broker_read`, `/api/rpc/catalog/broker_act` and
`/api/rpc/catalog/broker_act_commit`.

<!-- generated:capabilities -->
### Methods

| Method | Class | Accounts | Operations |
|---|---|---|---|
| `status` | read | none | none |
| `list` | read | none | none |
| `broker_read` | read | none | none |
| `broker_act` | read | none | none |
| `broker_act_commit` | write | none | none |

### Sources

| Source | Kind | Reads or output | Method | Category | Private | Operations | Cost |
|---|---|---|---|---|---|---|---|

### Actions

None.

### Bus events

`rpc.catalog.changed`
<!-- /generated:capabilities -->

## `status`

The plugin's own state: its version, the OpenCode release and range, an empty account list, the agents that lack the
generated access rules, and a next step. It reads no installed plugin and no content.

## `list`

The contract's `CatalogListing`, from `listInstalledPlugins` (contract §14): every package the host reports, its
manifest read from the package on disk, validated and hashed, and each plugin's own `status` answer. A package that
cannot be read is reported in redacted `problems` beside the ones that were; a plugin whose status cannot be read
carries `status.ok: false` rather than failing the list. Relayed status answers keep the exact contract shape with no
unknown keys, and the listing exposes no local package directory.

The hash is the same `sha256:…` value a grant stores. A changed manifest changes the hash, so an app asks the person
again before it reads or acts under the new one.

Each source the manifest declares is listed as the installed package states it, including its optional `category`. That
value is one of the contract's closed, vendor-neutral set (`email`, `chat`, `meeting`, `calendar`, `session`,
`document`, `file`, `web`, `work`, `code`, `social`), and an app maps it to its own kind without knowing which plugin
supplied the source. The catalogue does not name a vendor, a package or a category of its own: it carries the
declaration through, so a source that declares `category: document` reaches an app as `document`, whether the package
was installed today or after this release. A source that declares no category keeps none, and the app applies the
contract's own resolution if it needs one.

## `broker_read`

One read of a named plugin's source for a consumer, through the contract's `read` module and frozen v2 read policy. The
request is the contract's v2 `BrokerRequest` (contract §14): `consumer` is the grant key, `package`, `version` and
`manifestHash` describe the installed manifest, and `grantId`, the canonical `selection`, `cacheKey` and any resolved
`params`, `pick`, `since`, `limit`, `thumbnails` or `cursor` describe the read. The catalogue compares the manifest with
the installed copy, refuses a foreign source identity before any grant lookup, and refuses another declaration with
`PERMISSION_DENIED`.

On stock OpenCode the grants are the person's `options.grants`. With a host authority, the catalogue supplies the trusted server-side read policy through its private host authority provider, installed on the
plugin context before setup and consulted afresh for each actual invocation and authority checkpoint. It supplies the
verified host principal, current grants, authenticated destination, feed parameters, optional host capabilities and
durable cursor store. No authority comes from plugin options, permission rules, manifest metadata or caller JSON; a
missing, malformed or unavailable provider refuses closed with `PERMISSION_DENIED`. When it is installed, `options.grants` is not used.

Its authority resolver binds the grant to the verified host principal and tenant, the requested consumer, source,
account, manifest hash and `grantId`, with its revision, enabled state and exact canonical UTC ISO expiry. Feed
parameters are included consistently in authority evidence, the binding id and cursor/cache hashes. A missing, stale,
expired or dropped selection is `PERMISSION_DENIED`; a disabled grant is `SOURCE_DISABLED`; malformed, empty or partial
selections and missing required snapshot params are `SCHEMA_VIOLATION`; invalid shapes are `INPUT_INVALID`. All of these
are refused before any target `status` or session is opened. Empty `{}`, empty lists, unknown keys, dropped restrictions
and wider values never widen or inherit a grant.

Declared snapshot parameters are preserved, including relative windows and typed `$me` conditions: non-`$me` params are
validated before any status lookup, and `$me` resolves only against the verified caller, or an affirmative
`verified: true` target account owner when the verified caller has no person id. The request can never supply a
principal, tenant, grant or context. The supplied `cacheKey` must equal the plan's partition key. Events cursors use the
contract's stored cursor record and `verifyCursorCommit`, carry expiry bound to the grant, persist only in the trusted
host cursor store, and refuse missing or changed state with an explicit restart; a caller's cursor is never restamped.
After preflight, the catalogue reads the target's `status` for its account aliases (one granted alias is named by the
plan; an unknown alias is `ACCOUNT_UNKNOWN`) and runs the target in a session whose rules are exactly the grant's. The
catalogue never adds an operation and never substitutes an account.

The answer is the contract's `BrokerAnswer`. Every refusal, including a malformed request, unknown package, stale
version, hash or grant, foreign source, bad selection or params, and an account refusal, keeps its contract code in
`ok: false` with `offered: true`; the method never throws a transport error for a denial. A consumer's `sourceReader`
therefore passes the refusal through without falling back to a more permissive embedded read. The refusal's `message`
and `next` are redacted. The catalogue keeps no result cache; a cached broker answer must echo the matching `cacheKey`
and pass fresh authority checks.

## `broker_act`

The preview of a named plugin's action for a consumer, through the contract's `act` module. The request names the
target action and carries the caller's input, which the target's preview method checks. On stock OpenCode the grant comes
from `options.grants`. With a host authority, the call needs a verified host principal and tenant bound to the action
grant; an unverifiable caller is refused before any target status or session. A foreign action identity, a stale manifest and
a missing, expired, disabled or foreign-caller grant are refused before the target's status or a session. The answer is
the target's preview: `output`, the optional confirm fields, and the `planId` and `method` the commit will use. A
preview writes nothing.

The catalogue checks the target action's combined `effects` from the installed, validated manifest before any target
status, session or plan. With a host authority, an action whose effects include `spend` is brokered only when the
provider supplies a finite current spending ceiling and the target's preview answers a positive structured USD cost
bound, either `{ "usd_micros": n }` or `{ "usd": n }` convertible exactly to whole micros, no greater than that ceiling.
A missing, prose, zero, malformed or over-ceiling bound refuses as `BUDGET_EXCEEDED`; the catalogue never invents a
bound, ceiling or price. Actions without `spend` keep their ordinary path and need no spending authority. The target
plugin and executing host own the later plan, confirmation, provider call and measured usage; the catalogue only requires
and checks the evidence.

The plan id is the target plugin's: its own `register` minted it and holds the plan. The catalogue keeps no plan of its
own, so a preview and its commit may be separated by a reload of the catalogue without losing the target's plan.

## `broker_act_commit`

The commit of the previewed action, through the contract's `act` module. It takes the target's `planId` and, from a host
with its own authority, the signed grant for exactly `{ planId }`, and passes them to the target's commit method in the target's RPC envelope
(`{ sessionID, input: { planId }, grant, consumer }`).

The catalogue does not verify the grant, does not read its claims and keeps no copy. The target plugin's `register`
verifies the audience, consumer, capability, action, account, manifest hash, input digest, lifetime, confirmation, key
revocation state and single use, and spends the plan. On stock OpenCode there is no signed grant: the catalogue
forwards the commit under the person's access level and OpenCode rules, and the target plugin's own access and rules
apply too. With a host authority, a commit without a verified caller or a signed
grant is refused. A stale manifest, a foreign action or a missing, expired or disabled grant is always refused before any
target method call. A forged, revoked, replayed or
wrong-plan grant is `GRANT_INVALID` from the target and writes nothing. A plan that already committed answers its first
result without re-executing, so a repeated commit is replay-safe; `PLAN_USED` covers only a commit in flight or one that
failed after starting.

With a host authority, the commit of an action whose effects include `spend` is dispatched only after the provider
supplies the current ceiling and the host-approved bound for that plan, with the bound positive and no greater than the
ceiling. The host ledger must independently return `{ callID, planId, usd_micros }` for this dispatch. The
target's optional `result.cost` cannot replace that measurement. Both amounts must fit the approved bound and
current ceiling. The catalogue rechecks the caller, account, grant and limits for the target session before
dispatch and at delivery. Missing or
unconvertible usage refuses as `SCHEMA_VIOLATION`; usage over the bound or ceiling refuses as `BUDGET_EXCEEDED`. Those
post-dispatch refusals say not to retry automatically and to reconcile with the provider, because the outcome may be
uncertain. The target plugin and executing host own the plan, confirmation, provider call, replay protection and
authoritative measurement; the catalogue keeps no plan, approves no bound of its own and never invents usage.

The method is class `write`: it changes the target. Permissions are allowed by default under `access: all`;
`ask-changes` asks the person before forwarding the commit, and `read-only` turns it off even with a valid grant. A
method with `effect: deny` is off at every level, and a user OpenCode `ask` or `deny` rule always applies. The call
needs a session whose agent exists: the contract's register refuses a session that names no agent, before this handler
runs. Any OpenCode client can answer an ask in that session; there is no catalogue-level grant verifier, and the
target's grant is the confirmation of the actual write.

The catalogue declares `changed` for the installed set: the watcher emits it with `capability` `catalog.list`,
`account` `default` and `reason` `installed` when the listing changes. A completed `broker_act_commit` does not emit a
catalogue nudge. The bus names a capability as `<name>.<segment>` with lowercase letters, digits and hyphens, so this method's
underscored id (`broker_act_commit`) cannot be named; `catalog.list` is the only declared, bus-legal capability, and the
installed set it lists did not change. The target plugin's own `register` emits the `changed` for the source the commit
changed, and that is the nudge an app follows. Pull through the target's read is the truth.

## See also

- [Grant a consumer](guides/grant-a-consumer.md): the grant a read or an action needs.
- [Read a plugin](guides/read-a-plugin.md) and [Commit an action](guides/commit-an-action.md): the tasks.
- [Errors](reference/errors.md): every code and what to do.
