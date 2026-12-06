# Capabilities

The catalogue declares five methods, no source and one action. The action an app offers to a person is the target
plugin's own `actions` entry, read from the manifest `catalog.list` returns; the catalogue's `broker_act` and
`broker_act_commit` are the transport pair that runs that action through the contract's `act` module. The catalogue's
own `catalog.action` declares that pair as a contract action, so an app can preview and commit it through the same
door.

plugin-contract's docs name the broker calls `broker.read` and `broker.act`. A method name is `[a-z][a-z0-9_]*`
(contract §4), so the dot cannot be part of it: the RPC methods are `broker_read`, `broker_act` and
`broker_act_commit`, at `/api/rpc/catalog/broker_read`, `/api/rpc/catalog/broker_act` and
`/api/rpc/catalog/broker_act_commit`.

<!-- generated:capabilities -->
### Methods

| Method | Class | Accounts | Operations |
|---|---|---|---|
| `status` | read | none | — |
| `list` | read | none | — |
| `broker_read` | read | none | — |
| `broker_act` | read | none | — |
| `broker_act_commit` | write | none | — |

### Sources

| Source | Kind | Reads or output | Method | Cost |
|---|---|---|---|---|

### Actions

| Action | Effect | Preview | Commit |
|---|---|---|---|
| `catalog.action` | local | `broker_act` | `broker_act_commit` |

### Bus events

`rpc.catalog.changed`
<!-- /generated:capabilities -->

## `status`

The plugin's own state: its version, the OpenCode release and range, an empty account list, the agents that lack the
generated access rules, and a next step. It reads no installed plugin and no content.

## `list`

The contract's `CatalogListing`, from `listInstalledPlugins` (contract §14): every package the host reports, its
manifest read from the package on disk, validated and hashed, and each plugin's own `status` answer. A package that
cannot be read is reported in `problems` beside the ones that were; a plugin whose status cannot be read carries
`status.ok: false` rather than failing the list.

The hash is the same `sha256:…` value a grant stores. A changed manifest changes the hash, so an app asks the person
again before it reads or acts under the new one.

## `broker_read`

One read of a named plugin's source for a consumer, through the contract's `read` module. The request is the contract's
`BrokerRequest` (issue #8): `consumer` is the grant key, and `package`, `version` and `manifestHash` describe the
source's installed manifest. The catalogue compares them with the installed copy and refuses another declaration with
`PERMISSION_DENIED`.

Before the target is called, the catalogue reads the target's `status` for its account aliases and resolves `account`:
one account may be omitted, several make it required (`ACCOUNT_REQUIRED`), and an alias the target does not have is
`ACCOUNT_UNKNOWN`. It then looks the **person's grant** up from `options.grants` by `consumer`: the grant must name the
source, the resolved account and the installed manifest hash, and its scope must cover the request. An ungranted
consumer, another consumer's grant, another account, another manifest or a scope outside the grant is `PERMISSION_DENIED`;
a disabled grant is `SOURCE_DISABLED`. The request can never supply or widen a grant. The read then runs in a session
whose rules are exactly the grant's: deny everything, allow the source's method and its declared operations for the
granted account. The catalogue never adds an operation and never substitutes an account.

The answer is the contract's `BrokerAnswer`. A refused read keeps its contract code in `ok: false`, so a consumer's
`sourceReader` transport passes it through without reading a second shape.

## `broker_act`

The preview of a named plugin's action for a consumer, through the contract's `act` module. The request names the
target action and carries the caller's input, which the target's preview method checks. The answer is the target's
preview: `output`, the optional confirm fields, and the `planId` and `method` the commit will use. A preview writes
nothing.

The plan id is the target plugin's: its own `register` minted it and holds the plan. The catalogue keeps no plan of its
own, so a preview and its commit may be separated by a reload of the catalogue without losing the target's plan.

## `broker_act_commit`

The commit of the previewed action, through the contract's `act` module. It takes the target's `planId` and the
host-signed grant for exactly `{ planId }`, and passes them to the target's commit method in the target's RPC envelope
(`{ sessionID, input: { planId }, grant, consumer }`).

The catalogue does not verify the grant, does not read its claims and keeps no copy. The target plugin's `register`
verifies the audience, consumer, capability, action, account, manifest hash, input digest, lifetime, confirmation and
single use, and spends the plan. A commit without a grant is refused before any target call; a replayed grant and a
grant signed for another plan are `GRANT_INVALID` from the target.

The method is class `write` with `effect: ask`: it changes the target, and it always asks the person before forwarding.
Under `access: read-only` it is off even with a valid grant. The call needs a session whose agent exists: the
contract's register refuses a session that names no agent, before this handler runs. Any OpenCode client can answer the
ask in that session; there is no catalogue-level grant verifier, and the target's grant is the confirmation of the actual
write.

The catalogue declares `changed` for the installed set: the watcher emits it with `capability` `catalog.list`,
`account` `default` and `reason` `installed` when the listing changes. A completed `broker_act_commit` does not emit a
catalogue nudge. The bus names a capability as `<name>.<segment>` with lowercase letters, digits and hyphens, so this method's
underscored id (`broker_act_commit`) cannot be named; `catalog.list` is the only declared, bus-legal capability, and the
installed set it lists did not change. The target plugin's own `register` emits the `changed` for the source the commit
changed, and that is the nudge an app follows. Pull through the target's read is the truth.

## `catalog.action`

The catalogue's declared action, previewed by `broker_act` and committed by `broker_act_commit`. Its input schema is the
preview request: the target package, version and manifest hash, the consumer, the target action and its input, and the
target account where it serves several. Every property carries a `title`, so an app can show the action and its fields
before anyone commits.

The action is declared `local`: the catalogue forwards to a plugin installed beside OpenCode and holds no provider
connection of its own. The target's action keeps its own effect, and the target's `register` and grant enforce it.

## See also

- [Grant a consumer](guides/grant-a-consumer.md): the grant a read or an action needs.
- [Read a plugin](guides/read-a-plugin.md) and [Commit an action](guides/commit-an-action.md): the tasks.
- [Errors](reference/errors.md): every code and what to do.
