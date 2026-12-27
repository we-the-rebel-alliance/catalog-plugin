# Read a plugin

`tools.catalog.broker_read` (RPC method `broker_read`) runs one read of an installed plugin's source for a consumer,
through the contract's `read` module. On stock OpenCode the read runs under the person's `options.grants`, and
the request carries no `grantId`, `selection` or `cacheKey`. A host can install its own authority provider instead;
it supplies the verified caller, current grants, authenticated destination, feed parameters and durable cursor store for
the actual invocation. The catalogue never
reads the target's private files itself: it calls the target's declared method in a session fenced by the person's
grant.

## The request

Put the contract's `BrokerRequest` inside `request`:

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
      "cursor": "<optional cursor>",
      "since": "<optional instant>",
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
| `params`, `pick` | snapshot only | Declared snapshot parameters (including resolved `$me` and relative values) and selected output paths. |
| `cursor`, `since`, `limit`, `thumbnails` | events only | The events read inputs; `since` is a resolved instant. A cursor uses the contract's stored record and `verifyCursorCommit`, carries expiry bound to the grant, and persists only in the trusted host cursor store; missing or changed state is `CURSOR_INVALID` with an explicit restart. |

No key outside the request is allowed. A typo, or a principal, agent, actor, grant or context field, is `INPUT_INVALID`,
not a silently ignored field. The call needs the private trusted host authority provider and a verified host principal
and tenant; a missing provider or unverified caller is `PERMISSION_DENIED` before any target status or session. `source`
must be a source the target's own installed manifest declares in its namespace; a foreign or stale source is refused
before any grant lookup or session. Empty, dropped, wider, legacy `scope` or partial selections and missing required
params are refused before any target status or session.

## The answer

The answer is the contract's `BrokerAnswer`:

```json
{ "offered": true, "ok": true, "value": { "items": [], "cursor": null } }
```

The `value` is the target's page or snapshot, untransformed. A refusal keeps the contract's shape:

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
  plan. Missing, stale, disabled, expired, wider, empty or partial grants and selections are refused before the target's
  status or any session; changed or revoked authority refuses. Feed parameters are included consistently in authority
  evidence, binding and cache hashes. A declared snapshot `$me` uses typed source conditions: non-`$me` params are
  validated before status, and `$me` resolves only the verified caller's host context (or an affirmative
  `verified: true` target account owner when the caller has no person id), never a value from request JSON.
- The session's rules are exactly the grant's: everything is denied, then the source's method and its declared
  operations are allowed for the granted account. The catalogue adds no operation and substitutes no account.
- The target plugin's own `access` setting is final on top of this. A method the target turned off is refused with
  `PERMISSION_DENIED`, a read included, even though the fence allows it.

## Next

- [Grant a consumer](grant-a-consumer.md): the consent this read needs.
- [Errors](../reference/errors.md): every code and what to do.
- [Accounts](../accounts.md): how a target's aliases are resolved.
