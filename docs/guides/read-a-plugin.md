# Read a plugin

`catalog.broker_read` runs one read of an installed plugin's source for a consumer, through the contract's `read`
module. The catalogue never reads the target's private files itself: it calls the target's declared method in a session
fenced by the person's grant.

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
      "scope": { "spaces": ["space-research"] },
      "since": "<optional instant>",
      "limit": 20
    }
  }
}
```

An events read takes `cursor`, `since` and `limit`. A snapshot read takes `params` and `pick` instead. The read checks
the inputs against the source's kind.

| Field | Required | Meaning |
|---|---|---|
| `consumer` | yes | The grant key. A request without one is `INPUT_INVALID`. |
| `package` | yes | The target's package name, from `catalog.list`. |
| `version` | yes | The installed version. |
| `manifestHash` | yes | The installed manifest's `sha256:…` value. |
| `source` | yes | The target source, such as `acme.notes`. |
| `account` | for several | One alias the target's own status lists. One alias may be omitted. |
| `scope` | no | The part of the source to read. It must stay inside the grant. |
| `cursor`, `since`, `limit` | no | The read's own options, passed through to the target. |
| `pick` | no | The paths to keep in a snapshot's answer. |
| `params` | no | A snapshot read's declared params, passed through to the target. |

No key outside the request is allowed. A typo is `INPUT_INVALID`, not a silently ignored field.

## The answer

The answer is the contract's `BrokerAnswer`:

```json
{ "offered": true, "ok": true, "value": { "events": [], "cursor": "…", "more": false } }
```

The `value` is the target's page or snapshot, untransformed. A refusal keeps the contract's shape:

```json
{ "offered": true, "ok": false, "code": "PERMISSION_DENIED", "message": "…", "next": "…" }
```

A consumer's broker transport can pass that straight through without reading a second shape.

## What fences the read

- The request's `version` and `manifestHash` must be the installed copy. Another declaration is `PERMISSION_DENIED`.
- The account is the target's own alias, never a list the caller supplies.
- The consumer's grant must name the source, the resolved account and the installed hash, and its scope must cover the
  request.
- The session's rules are exactly the grant's: everything is denied, then the source's method and its declared
  operations are allowed for the granted account. The catalogue adds no operation and substitutes no account.
- The target plugin's own `access` setting is final on top of this. A method the target turned off is refused with
  `PERMISSION_DENIED`, a read included, even though the fence allows it.

## Next

- [Grant a consumer](grant-a-consumer.md): the consent this read needs.
- [Errors](../reference/errors.md): every code and what to do.
- [Accounts](../accounts.md): how a target's aliases are resolved.
