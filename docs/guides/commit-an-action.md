# Commit an action

An action is a change the target plugin declares, such as sending a message or saving a note. The catalogue never invents
one: it previews the target's action, then commits the plan the target minted, under the grant the person's host signed
for that plan.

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
    "cost": {},
    "trust": "untrusted"
  }
}
```

`planId` and `method` are the target's: its own `register` minted the plan and holds it. The catalogue keeps no plan, so a
preview and its commit may be separated by a reload of the catalogue without losing it.

## 2. Commit

Send the preview's `planId` and the host-signed grant for exactly that plan:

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

A commit takes the `planId` and the `grant`, never an `input`. The answer is `{ "phase": "commit", "result": … }` with
the target's result.

The catalogue does not verify the grant, read its claims or keep a copy. The target plugin's `register` verifies the
audience, consumer, capability, action, account, manifest hash, input digest, lifetime, confirmation and single use,
and spends the plan and the grant's `jti`. A commit without a grant is `PERMISSION_DENIED`; a replayed grant and a
grant signed for another plan are `GRANT_INVALID` from the target. A commit of a plan that already finished is
replay-safe: the target answers the first result without re-executing, so retrying a commit whose answer was lost cannot
write twice.

## The ask

The commit is class `write` with `effect: ask`, so the catalogue always asks the person before it forwards. The app
answers that ask in the session, and it signs the target's grant for the same confirmation. An `allow` rule in the
caller's session is not a confirmation: a non-read call without an answered ask is `PERMISSION_DENIED`.

`access` narrows what may run:

| Level | `catalog.list`, `broker_read`, `broker_act` | `broker_act_commit` |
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
