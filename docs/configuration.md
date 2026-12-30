# Configuration

The catalogue has five options. It declares no account.

<!-- generated:configuration -->
| Option | Type | Default | Description |
|---|---|---|---|
| `access` | `all` \| `ask-changes` \| `read-only` | `"all"` | How much the plugin's methods may do. |
| `allowUntestedHost` | boolean | `false` | No effect: the plugin supports OpenCode 2.6.7 and starts on other releases as untested. |
| `brokerReadTimeoutMs` | integer | `300000` | Maximum duration in milliseconds for one broker_read call, including target status checks. |
| `autoGrants` | object | `{"enabled":true,"consumers":["memory","decisions","artifacts"]}` | Automatic read-only grants for connected accounts, usable only by allowed consumer background workers over RPC. |
| `grants` | array | `[]` | The consumer grants this person consented to: one consumer, one source or action, one account, one scope, the installed manifest hash and an optional expiry. |
<!-- /generated:configuration -->

## Broker read timeout

`brokerReadTimeoutMs` sets the per-read timeout for `broker_read` in milliseconds. It defaults to `300000` (five minutes) and applies to the target `status` RPC, ephemeral session setup and target read RPC.

The catalogue passes an `AbortSignal` combining any caller signal with a timeout signal and also races each step against a timer, so a target that ignores `AbortSignal` still fails cleanly with `UNAVAILABLE` naming the target and timeout duration. Ephemeral session closes are bounded and do not block the return after timeout, abort or a hung close.

## Automatic read grants

When `autoGrants` is omitted, it defaults to `{ "enabled": true, "consumers": ["memory", "decisions", "artifacts"] }`. Connecting an account on any installed plugin grants read-only access on declared `events` and `snapshot` sources (never actions) to the listed consumer background workers over RPC. No plugin is named or exempted. Tool and Code Mode calls, and sessions that are not strictly fenced with `DENY_ALL` and read-only rules, are refused.

Explicit `options.grants` entries always take precedence over automatic grants (including `disabled: true`). When a plugin upgrades with an unchanged `consentHash` (display-only changes), access continues without asking; when `consentHash` changes, every source of that plugin (including newly added sources) pauses as `needs_reconsent`, and disconnecting or reconnecting does not clear that pause.

On OpenCode 2.6.x, `ctx.rpc` does not carry cryptographic caller plugin identity, so session rules and role metadata act as defence-in-depth; hosts that need cryptographic caller attestation should install a trusted host authority.

Set them under the plugin's entry in `opencode.json`.

## Access

`access` narrows what the catalogue's own door allows. It never widens a consumer's grant or a target's own access level.

| Level | `tools.catalog.list`, `tools.catalog.broker_read`, `tools.catalog.broker_act` | `tools.catalog.broker_act_commit` |
|---|---|---|
| `all` | runs | runs |
| `ask-changes` | runs | asks first |
| `read-only` | runs | off |

Permissions are allowed by default under `all`. `ask-changes` asks for every mutating method, so the commit asks the
person first, and `read-only` denies mutating methods, so the commit is refused with `PERMISSION_DENIED` before any
target call. A method with `effect: deny` is off at every level, and a user OpenCode `ask` or `deny` rule always applies.

The target plugin's own `access` setting is final on top of this one: a target set to `read-only` refuses its own writes
even when the catalogue would forward one.

## Examples

The defaults, in `opencode.json`:

```json
{
  "plugins": [
    { "package": "github:we-the-rebel-alliance/catalog-plugin#v0.0.9", "options": { "access": "all" } }
  ]
}
```

A person who wants every brokered write to ask, and no other change:

```json
{
  "plugins": [
    { "package": "github:we-the-rebel-alliance/catalog-plugin#v0.0.9", "options": { "access": "ask-changes" } }
  ]
}
```

`allowUntestedHost` changes nothing. The plugin starts on any release that has the APIs it needs; status reports a release other than 2.6.7 as untested.

A read-only catalogue: `tools.catalog.list`, `tools.catalog.broker_read` and `tools.catalog.broker_act` still run, and `tools.catalog.broker_act_commit` is refused with
`PERMISSION_DENIED` before any target call.

## Trusted host authority

On stock OpenCode, `broker_read`, `broker_act` and `broker_act_commit` take the person's grants from `options.grants`:
one entry per consumer and source or action, with `consumer`, `source` or `action`, `account`, `manifestHash`, and
optionally `scope`, `expiresAt` and `disabled`. A changed manifest or an expired entry is refused. They take no
authority from permission rules, manifest metadata or caller JSON.

A host can supply live authority instead of `options.grants`, with a provider installed on the plugin context before
setup by a trusted host loader through `createHostAuthorityRegistration(provider).install(ctx)` from the same bundle
copy. The provider's `authorize(invocation)` is called afresh for each actual invocation and authority checkpoint; it
returns the verified host `principal`, the current `grants`, the authenticated `destination`, optional
`feedParameters` and `authorities`, and (for events) a durable host `cursors` store. A missing, malformed or unavailable
provider refuses closed with `PERMISSION_DENIED` before any target status or session.

When a provider is installed, `options.grants` is not used.

A provider's grant record names `principal` and `tenant`, the `consumer`, one `source` or `action`, `account`, `manifestHash`,
`grantId`, `revision`, optional `disabled` and optional `expiresAt`. `expiresAt` must be the exact canonical UTC ISO
date-time written by `Date.prototype.toISOString()`, such as `2026-12-22T12:00:00.000Z`, and applies to reads and
actions. A read grant names a non-empty `scope` map or a discriminated `selection` (`{ "kind": "whole" }` or
`{ "kind": "restricted", "values": { … } }`), never both. Empty maps, empty arrays and partial restrictions are refused.
See [Grant a consumer](guides/grant-a-consumer.md) for every field and the refusals.
