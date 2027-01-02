# Commit an action

An action is a change the target plugin declares, such as sending a message or saving a note. The catalogue never invents
one: it previews the target's action, then commits the plan the target minted, after the person has confirmed it.

## 1. Preview

The preview writes nothing. Put the request inside `request`. These examples show RPC envelopes. HTTP
clients send each envelope as the value of the outer `input` field and read the outer response's `output`.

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
- the target preview answers a positive structured `cost` bound no greater than the current ceiling. Target bounds
  can include `currency: "USD"` and `kind: "bound"`, `"estimate"` or `"estimated"` as the contract permits.
  For example, `{ "usd_micros": 61036, "kind": "bound" }` is valid. A missing, unknown, zero, malformed or
  over-ceiling bound refuses as `BUDGET_EXCEEDED` and is never committed;
- on the commit invocation the host authority provider returns the current `spend.ceiling` and the host-approved
  `spend.bound` for the plan, positive and no greater than the ceiling. The provider sees `invocation.phase` and
  `invocation.planId`. A missing, changed or over-ceiling authority refuses before any target status, session or
  dispatch;
- the trusted host supplies a private `measureAction()` callback for the verified caller, account and action. After
  dispatch it returns `{ callID, planId, usd_micros }` from the host ledger for the exact call and target plan.
  The catalogue checks the measured amount and any optional target `result.cost` against both limits.
  The target can report a bound or, with a contract that supports it, label a commit amount `measured`, `actual`
  or `usage`. The host supplies plain amounts for its own limits and the
  exact three fields above for the measurement.
  A target report alone cannot prove usage. Missing or malformed measurement after dispatch refuses as
  `SCHEMA_VIOLATION`; over-limit usage refuses as `BUDGET_EXCEEDED`. Both say not to retry automatically and to
  reconcile the measured usage with the target and provider before a new paid commit.

Managed previews and commits resolve the account before the second grant check. The host sees the target session
at dispatch and delivery. A change of caller, account, grant coverage or spending limits stops the call or
withholds the result. If the commit was dispatched, reconcile it before taking further action.

The catalogue declares no price of its own and converts only exact USD amounts. The target plugin and executing host
own the plan, the person's confirmation, the provider call, duplicate-dispatch protection and authoritative measurement;
the catalogue requires and checks the evidence and forwards the target's plan and host-signed grant unchanged. Actions
without `spend` need no action spending authority. Paid reads use the [source policy](read-a-plugin.md).

## 2. Commit

Send the preview's `planId`. On stock OpenCode leave out `grant`: the catalogue forwards the commit under the
person's access level and OpenCode rules, and the target plugin's own access and rules apply too. A host with its own
authority adds its signed grant for exactly that plan:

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

## Access and asks

The commit is class `write`. Permissions are allowed by default under `access: all`. `ask-changes` asks the person
before every mutating method, so the app answers that ask in the session and signs the target's grant for the same
confirmation. `read-only` refuses the commit with `PERMISSION_DENIED` before any target call. A method with
`effect: deny` is off at every level, and a user OpenCode `ask` or `deny` rule always applies.

| Level | `tools.catalog.list`, `tools.catalog.broker_read`, `tools.catalog.broker_act` | `tools.catalog.broker_act_commit` |
|---|---|---|
| `all` | runs | runs |
| `ask-changes` | runs | asks first |
| `read-only` | runs | off |

The target plugin's own `access` setting is final on top of the catalogue's: a target set to `read-only` refuses its own
writes even when the catalogue would forward one.

## No catalogue event

A completed commit does not emit `rpc.catalog.changed`: the installed set did not change. The target plugin's own
`register` emits the `changed` for the source the commit changed, and that is the nudge an app follows. Pull through
the target's read is the truth.

## Next

- [Grant a consumer](grant-a-consumer.md): the action grant this commit needs.
- [Watch the installed set](watch-the-installed-set.md): the event the target emits.
- [Errors](../reference/errors.md): the codes and what to do.
