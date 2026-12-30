---
name: catalog
description: >
  Discover the installed plugins' manifests and status and broker reads or confirmed actions through the catalogue
  when you cannot read plugin packages. Not for calling an installed plugin directly or for Decisions queues.
---

# Catalogue

Use the catalogue when you need what apps cannot get on their own: the installed plugins' validated manifests and
status, a read of one plugin's source for a named consumer, or a preview and commit of one plugin's action that the
person confirms. Do not use it to call an installed plugin's tools directly or for the Decisions attention queue:
those belong to the plugin's own methods or skill. When you run beside OpenCode and can call a plugin's tools directly,
call them; the catalogue exists for the remote door, not as a replacement for a plugin's own methods.

## What it looks like

- `tools.catalog.status`: the catalogue's own version, OpenCode host, state, unguarded agents and next step; takes `{}`
  and reads no installed plugin.
- `tools.catalog.list`: every installed package: its manifest, its `sha256` hash and its own status. Re-read it after
  `rpc.catalog.changed`. The listing omits local directories and redacts problem lines.
- `tools.catalog.broker_read`: one source read for `consumer`, inside `request`: `consumer`, `package`,
  `version`, `manifestHash`, `source` and optional `account`, `scope`, snapshot `params` and `pick`, or events `cursor`,
  `since`, `limit` and `thumbnails`. On stock OpenCode the grant is the person's `options.grants`. It answers `{ offered: true, ok: true, value }` or `{ offered: true, ok: false, code, message, next }`; a
  refusal never throws and never falls back to an embedded read. With a host authority
  installed, the request also carries `grantId`, `selection` and `cacheKey`, and the rest of this item applies. Grants are bound to the verified principal and tenant; an unverified caller, empty or partial
  selections, missing required params, a stale grant id or a stale manifest is refused before any target status or
  session. The current grant store is rechecked at every checkpoint, feed parameters are included in authority and
  binding hashes, a supplied cache key must match the plan, events cursors use the host cursor store and
  `verifyCursorCommit` with bound expiry and explicit restart on missing state, and typed `$me` conditions resolve only
  the verified caller or an affirmatively verified owner.
- `tools.catalog.broker_act`: the preview of one action; it answers the target's `planId`, which the commit spends. A
  preview writes nothing. With a host authority installed, a target action whose `effects` include `spend` needs the trusted host's
  current spending `ceiling` and a positive structured USD `cost` bound (`{ "usd_micros": n }` or exact `{ "usd": n }`)
  within that ceiling; otherwise it refuses as `BUDGET_EXCEEDED` and must not be committed. Free actions need no
  spending authority.
- `tools.catalog.broker_act_commit`: the commit of that `planId`. On stock OpenCode leave out `grant`: the catalogue
  forwards the commit under the person's access level and OpenCode rules, and the target plugin's own access and rules
  apply too. A host with its own authority passes its signed grant for exactly `{ planId }`. A denial writes nothing. With a host authority, a paid commit also needs the host-approved
  `bound` for the plan within the current `ceiling` before dispatch
  and structured measured USD usage in `result.cost` within both; missing or over-limit accounting refuses as
  `SCHEMA_VIOLATION` or `BUDGET_EXCEEDED` and says not to retry automatically. Reconcile with the target and provider
  before any new paid commit. The target and executing host own the plan, confirmation, replay protection and
  authoritative measurement.

## Accounts

The catalogue itself has no account, no sign-in and no provider credential; its status lists no accounts. The account
in a broker request is the **target plugin's** alias, read from its own status, not the catalogue's. Name it inside the
broker request. A target with several aliases and no `account` is `ACCOUNT_REQUIRED`; an alias it does not serve is
`ACCOUNT_UNKNOWN`.

## Access levels

`tools.catalog.list`, `tools.catalog.broker_read` and `tools.catalog.broker_act` are reads and run at every level.
`tools.catalog.broker_act_commit` is a write. Permissions are allowed by default under `all`; `ask-changes` asks first
and `read-only` is off. A method with `effect: deny` is off at every level, and user OpenCode rules always apply. The
target plugin's own access setting is final on top.

## Errors

- `INPUT_INVALID`: the request is not the broker request or act request shape, or carries a principal, agent, actor,
  grant or other unknown key; pass only the keys the method names.
- `PERMISSION_DENIED`: the request's version or manifest hash is not the installed one, the consumer has no grant, the
  grant is for another consumer, account or manifest, the scope is wider than the grant, the commit has no grant, or the
  access level is `read-only`. Consent again; do not widen it yourself.
- `SOURCE_DISABLED`: the person turned this grant off.
- `ACCOUNT_REQUIRED`, `ACCOUNT_UNKNOWN`: pick an alias from the target's status next step.
- `GRANT_INVALID`: the target refused the grant: forged, revoked, replayed, expired, for another plan, account or
  manifest. Preview again and confirm a fresh one. Nothing was written.
- `PLAN_INVALID`, `PLAN_USED`: the target's plan expired, belongs to another method, or is in flight from an earlier
  commit. Preview again; a commit that already finished answers its first result.
- `SOURCE_UNKNOWN`, `UNAVAILABLE`: the target declares no such source or action, the source or action identity is
  foreign to the target, or the package is not installed. Re-read `tools.catalog.list`.
- `BUDGET_EXCEEDED`: a paid target action lacks a finite host spending ceiling, an approved bound, a positive structured
  preview bound within the ceiling, or measured commit usage within the bound and ceiling. Supply the host authority or
  target structured evidence; never invent a price, bound or usage, and do not retry a post-dispatch refusal
  automatically.

A supervisor should trust `offered: true, ok: false` as final for that read and must not retry through another route.
Return that refusal to the person or caller; do not fall back to an embedded read or to another plugin's tools.
