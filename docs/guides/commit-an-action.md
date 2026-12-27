# Commit an action

An action is a change the target plugin declares, such as sending a message or saving a note. The catalogue never invents
one: it previews the target's action, then commits the plan the target minted, after the person has confirmed it.

## 1. Preview

The preview writes nothing. Put the request inside `request`:

```json
{
  "sessionID": "<session>",
  "input": {
    "request": {
      "consumer": "notes",
      "package": "@acme/notes-plugin",
      "version": "1.2.3",
      "manifestHash": "sha256:…",
      "action": "acme.note",
      "account": "work",
      "input": { "text": "The person confirmed this note." }
    }
  }
}
```

The target's own preview method checks `input`. The answer is:

```json
{
  "phase": "preview",
  "preview": {
    "planId": "<the target's plan>",
    "method": "<the commit method>",
    "output": {},
    "reaches": [],
    "changes": [],
    "cost": { "usd_micros": 10000 },
    "trust": "untrusted"
  }
}
```

`planId` and `method` are the target's: its own `register` minted the plan and holds it. The catalogue keeps no plan, so a
preview and its commit may be separated by a reload of the catalogue without losing it.

## Paid actions

The catalogue reads the action's combined `effects` from the target's installed, validated manifest before any target
status, session or plan. With a host authority, an action whose effects include `spend` is brokered only with
host-owned spending authority and structured target evidence:

- the trusted host authority provider returns a finite `spend.ceiling` as `{ "usd_micros": n }` or `{ "usd": n }`
  convertible exactly to whole USD micros. Without it both preview and commit refuse as `BUDGET_EXCEEDED` before any
  target status, session or plan;
- the target preview answers a positive structured `cost` bound in the same amount shape, no greater than the current
  ceiling. A missing, prose, zero, malformed or over-ceiling bound refuses as `BUDGET_EXCEEDED` and is never committed;
- on the commit invocation the host authority provider returns the current `spend.ceiling` and the host-approved
  `spend.bound` for the plan, positive and no greater than the ceiling. The provider sees `invocation.phase` and
  `invocation.planId`. A missing, changed or over-ceiling authority refuses before any target status, session or
  dispatch;
- the target commit answer carries structured measured usage in `result.cost`, as `{ "usd_micros": n }` or exact
  `{ "usd": n }`, no greater than the approved bound and current ceiling. Missing or malformed usage refuses as
  `SCHEMA_VIOLATION`; over-limit usage refuses as `BUDGET_EXCEEDED`. Both say not to retry automatically and to
  reconcile the measured usage with the target and provider before a new paid commit.

The catalogue declares no price of its own and converts only exact USD amounts. The target plugin and executing host
own the plan, the person's confirmation, the provider call, duplicate-dispatch protection and authoritative measurement;
the catalogue requires and checks the evidence and forwards the target's plan and host-signed grant unchanged. Actions
without `spend`, and all reads, keep their ordinary path and need no spending authority.

## 2. Commit

Send the preview's `planId`. On stock OpenCode leave out `grant`: the catalogue asks the person, and then the target
plugin asks too. A host with its own authority adds its signed grant for exactly that plan:

```json
{
  "sessionID": "<session>",
  "input": {
    "request": {
      "consumer": "notes",
      "package": "@acme/notes-plugin",
      "version": "1.2.3",
      "manifestHash": "sha256:…",
      "action": "acme.note",
      "account": "work",
      "planId": "<the target's plan>",
      "grant": "<host-signed grant>"
    }
  }
}
```

A commit takes the `planId` and an optional `grant`, never an `input`. The answer is `{ "phase": "commit", "result": … }` with
the target's result.

The catalogue does not verify the grant, read its claims or keep a copy. The target plugin's `register` verifies the
audience, consumer, capability, action, account, manifest hash, input digest, lifetime, confirmation, key revocation
state and single use, and spends the plan and the grant's `jti`. With a host authority, a commit without a signed
grant is `PERMISSION_DENIED`. A foreign action, a stale manifest or a missing or disabled grant is `PERMISSION_DENIED` before any target status, session or method call; a
forged, revoked, replayed or wrong-plan grant is `GRANT_INVALID` from the target. A denial writes nothing. A commit of a
plan that already finished is replay-safe: the target answers the first result without re-executing, so retrying a
commit whose answer was lost cannot write twice.

## The ask

The commit is class `write` with `effect: ask`, so the catalogue always asks the person before it forwards. The app
answers that ask in the session, and it signs the target's grant for the same confirmation. An `allow` rule in the
caller's session is not a confirmation: a non-read call without an answered ask is `PERMISSION_DENIED`.

`access` narrows what may run:

| Level | `tools.catalog.list`, `tools.catalog.broker_read`, `tools.catalog.broker_act` | `tools.catalog.broker_act_commit` |
|---|---|---|
| `all` | runs | asks first |
| `ask-changes` | runs | asks first |
| `read-only` | runs | off |

The commit asks under `all` too, because the catalogue cannot know how risky the target's action is. The target plugin's
own `access` setting is final on top of the catalogue's: a target set to `read-only` refuses its own writes even when the
catalogue would forward one.

## No catalogue event

A completed commit does not emit `rpc.catalog.changed`: the installed set did not change. The target plugin's own
`register` emits the `changed` for the source the commit changed, and that is the nudge an app follows. Pull through
the target's read is the truth.

## Next

- [Grant a consumer](grant-a-consumer.md): the action grant this commit needs.
- [Watch the installed set](watch-the-installed-set.md): the event the target emits.
- [Errors](../reference/errors.md): the codes and what to do.
