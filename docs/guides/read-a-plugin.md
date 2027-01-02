# Read a plugin

`tools.catalog.broker_read` (RPC method `broker_read`) runs one read of an installed plugin's source for a consumer,
through the contract's `read` module. On stock OpenCode the read runs under the person's `options.grants`, and
the request carries no `grantId`, `selection` or `cacheKey`. A host can install its own authority provider instead;
it supplies the verified caller, current grants, authenticated destination, feed parameters and durable cursor store for
the actual invocation. The catalogue never
reads the target's private files itself: it calls the target's declared method in a session fenced by the person's
grant.

## Stock OpenCode

With `options.grants`, pass `consumer`, `package`, `version`, `manifestHash`, `source` and the target
`account` when needed. Omit the managed `grantId`, `selection`, `sourceInput`, `invocationId` and `cacheKey`.
For example, `scope: { query: "label:work", order: "newest" }` passes two exact strings to a source that
declares those filters. A set of identifiers uses a list. A query keeps its whitespace and an opaque list
keeps its order. Snapshot parameters bound to an inherited filter must match it.

Start a historical feed with `since`. Save the returned cursor with the accepted data, then send only the
cursor on subsequent calls. Poll again from the last cursor after `more: false`. If any failed item lacks
`kept: true`, retain the previous cursor. This route uses local source consent and target permissions.
It supplies no managed usage proof or durable cursor store.

## The request

With a trusted host, put the contract's `BrokerRequest` inside `request`. This example is the RPC envelope.
An HTTP client sends the envelope as the value of the outer `input` field.

```json
{
  "sessionID": "<session>",
  "input": {
    "request": {
      "consumer": "notes",
      "package": "@acme/notes-plugin",
      "version": "1.2.3",
      "manifestHash": "sha256:…",
      "source": "acme.notes",
      "account": "work",
      "grantId": "grn_notes_read",
      "selection": { "kind": "restricted", "values": { "spaces": ["space-research"] } },
      "cacheKey": "sha256:…",
      "since": "2026-12-01T00:00:00.000Z",
      "limit": 20
    }
  }
}
```

| Field | Required | Meaning |
|---|---|---|
| `consumer` | yes | The grant key. A request without one is `INPUT_INVALID`. |
| `package` | yes | The target's package name, from `tools.catalog.list`. |
| `version` | yes | The installed version. |
| `manifestHash` | yes | The installed manifest's `sha256:…` value. |
| `source` | yes | The target source, such as `acme.notes`. |
| `account` | yes | The granted alias the target's own status lists; the default alias for an account-free target. |
| `grantId` | yes | The active grant identity; a stale or unknown id is `PERMISSION_DENIED`. |
| `selection` | yes | The canonical `{ "kind": "whole" }` or `{ "kind": "restricted", "values": … }` selection; it must stay inside the grant and keep every restriction. |
| `cacheKey` | yes | The `sha256:…` cache partition key the current plan derives; a mismatched key or cached answer refuses. |
| `invocationId` | paid reads | The consumer's correlation id. The catalogue creates a separate target invocation for each dispatch. |
| `sourceInput` | when supplied | The fixed selector from the installed manifest, such as `{ "source": "notes" }`. |
| `params`, `pick` | snapshot only | Declared snapshot parameters (including resolved `$me` and relative values) and selected output paths. |
| `cursor`, `since`, `limit`, `thumbnails` | events only | The events read inputs; `since` is a resolved instant. A cursor uses the contract's stored record and `verifyCursorCommit`, carries expiry bound to the grant, and persists only in the trusted host cursor store; missing or changed state is `CURSOR_INVALID` with an explicit restart. |

No key outside the request is allowed. A typo, or a principal, agent, actor, grant or context field, is `INPUT_INVALID`,
not a silently ignored field. The call needs the private trusted host authority provider and a verified host principal
and tenant; a missing provider or unverified caller is `PERMISSION_DENIED` before any target status or session. `source`
must be a source the target's own installed manifest declares in its namespace; a foreign or stale source is refused
before any grant lookup or session. Empty or wider selections, dropped grant keys, legacy `scope` and missing
required params are refused before any target status or session. The pinned contract requires a grant covering
every declared filter. With a contract that supports a grant for just some filters, repeat its exact `selection`
on every read and continuation. Never fill in the other filters on the caller's behalf.

## The answer

The answer is the contract's `BrokerAnswer`:

```json
{
  "offered": true,
  "ok": true,
  "value": {
    "source": "notes",
    "account": "work",
    "owner": { "id": "acme:example" },
    "events": [],
    "cursor": "opaque-cursor",
    "more": false,
    "trust": "untrusted"
  }
}
```

The `value` is the target's page or snapshot. For a snapshot with `pick`, the broker validates the full
answer and returns only the selected fields in `data`. A refusal keeps the contract's shape:

```json
{ "offered": true, "ok": false, "code": "PERMISSION_DENIED", "message": "…", "next": "…" }
```

A consumer's broker transport can pass that straight through without reading a second shape. A cached answer must echo
the matching `cacheKey` and pass fresh authority checks. Every catalogue refusal, including a malformed request, missing,
disabled, expired or stale grant, bad selection or params, and foreign source, is this `offered: true, ok: false`
answer, never a thrown transport error; `sourceReader` never treats a refusal as "no broker" and never reads embedded
behind it. The refusal's `message` and `next` are redacted.

## What fences the read

- The request's `version` and `manifestHash` must be the installed copy. Another declaration is `PERMISSION_DENIED`.
- The source must be declared by the target's own manifest; a foreign identity is `UNAVAILABLE`.
- The account is the target's own alias, never a list the caller supplies.
- The trusted host provider is re-read at every checkpoint and supplies the authenticated destination, feed parameters,
  optional host capabilities and durable cursor store. No authority comes from plugin options, permission rules,
  manifest metadata or caller JSON; a missing, malformed or unavailable provider refuses closed.
- The consumer's grant must be bound to the verified principal and tenant and name the source, the resolved account, the
  installed hash and the active `grantId`, and the request selection, params and cache key must stay inside the current
  plan. Missing, stale, disabled, expired, wider, empty or incomplete grant matches are refused before the target's
  status or any session; changed or revoked authority refuses. Feed parameters are included consistently in authority
  evidence, binding and cache hashes. A declared snapshot `$me` uses typed source conditions: non-`$me` params are
  validated before status, and `$me` resolves only the verified caller's host context (or an affirmative
  `verified: true` target account owner when the caller has no person id), never a value from request JSON.
- The session's rules are exactly the grant's: everything is denied, then the source's method and its declared
  operations are allowed for the granted account. The catalogue adds no operation and substitutes no account.
- The target plugin's own `access` setting is final on top of this. A method the target turned off is refused with
  `PERMISSION_DENIED`, a read included, even though the fence allows it.

## Snapshot parameters with a trusted host

The host sees the requested values in `requestedParams`. For each parameter bound to an authority, it must
independently approve the exact value in `authorisedParams` and supply the matching capability in `authorities`.
Compare the values with the current grant. Never echo requested values as proof. A changed or missing approval
refuses the read. The fixed `sourceInput`, when sent, must match the installed manifest.

## Metered sources with a trusted host

The private provider returns `readCost: { bound, ceiling }` for a paid source. Both amounts must convert to
whole USD micros. The provider can also bind `readOwnerId` to the verified account owner. A change to the
partition between preflight and target dispatch stops the read. The consumer's `brokerInvocationId` is for
correlation only. The final dispatch check supplies the target `invocationId` and `targetSessionID` to the host.
They stay outside the target method input.

At delivery and cursor verification the host supplies `readUsage: { invocationId, usd_micros }` for the
requested `usageInvocationId`. Only the target dispatch has a measurement. A missing proof, wrong invocation
or exceeded limit prevents cursor storage. If a target reports only counts without declared prices, a contract
with `unitPrices` support also needs trusted `readUnitPrices: { invocationId, units: [{ per, usd }] }`.
Earlier contract builds refuse those count-only reports. Reconcile any uncertain paid call before another
dispatch. The stock option grant route uses its own source consent rules.

## Next

- [Grant a consumer](grant-a-consumer.md): the consent this read needs.
- [Errors](../reference/errors.md): every code and what to do.
- [Accounts](../accounts.md): how a target's aliases are resolved.
