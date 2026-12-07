# Quickstart

This walk-through reads and changes a target plugin installed beside OpenCode. The target here is
`@acme/notes-plugin`, with the source `acme.notes` and the action `acme.note`; use the package, source, action and hash
that `catalog.list` reports for your target.

## 1. List the installed set

Start OpenCode and ask the session to list the installed plugins with `catalog`. The agent calls `catalog_list`, and an
app can call the same method over RPC with an empty input:

```json
{ "sessionID": "<session>", "input": {} }
```

The answer is the contract's `CatalogListing`: every installed package with its `package`, `version`, `hash`, validated
`manifest` and its own `status`. A package that could not be read is reported in `problems`; a plugin whose status
fails is still listed, with `status.ok: false`.

The `hash` is the `sha256:…` value a grant stores. Note it for the next step.

## 2. Grant the consumer

A grant is the person's consent, kept in the plugin's own options. Put one grant per consumer and target in
`opencode.json`:

```json
{
  "plugins": [
    {
      "package": "github:we-the-rebel-alliance/catalog-plugin#v0.0.3",
      "options": {
        "access": "all",
        "grants": [
          {
            "consumer": "notes",
            "source": "acme.notes",
            "account": "work",
            "scope": { "spaces": ["space-research"] },
            "manifestHash": "sha256:…"
          },
          {
            "consumer": "notes",
            "action": "acme.note",
            "account": "work",
            "manifestHash": "sha256:…"
          }
        ]
      }
    }
  ]
}
```

A grant names one source or one action, one account, the installed manifest hash and, for a read, the scope the person
confirmed. [Grant a consumer](../guides/grant-a-consumer.md) covers every field and the refusals.

## 3. Read the source

An app calls `catalog.broker_read` with the contract's `BrokerRequest` inside `request`:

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
      "limit": 20
    }
  }
}
```

The answer is the contract's `BrokerAnswer`: `{ "offered": true, "ok": true, "value": … }` with the target's page or
snapshot untransformed, or `{ "offered": true, "ok": false, "code": "…", "message": "…", "next": "…" }`. The read runs in
a session whose rules are exactly the grant's.

## 4. Preview and commit the action

Preview the action first. It writes nothing:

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

The answer carries `phase: "preview"`, the target's `output`, the fields the person confirms, and the `planId` and
`method` the commit takes. Nothing has changed yet.

Commit with that `planId` and the host-signed grant for exactly that plan:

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
      "planId": "<plan from the preview>",
      "grant": "<host-signed grant>"
    }
  }
}
```

The commit is class `write` with `effect: ask`, so the catalogue asks the person before it forwards. The target plugin's
`register` verifies the grant, spends the plan and the grant's `jti`, and runs the write. The answer carries
`phase: "commit"` and the target's `result`.

## Next

- [Read a plugin](../guides/read-a-plugin.md): cursors, accounts and every refusal.
- [Commit an action](../guides/commit-an-action.md): the preview, the grant and the access levels.
- [Errors](../reference/errors.md): the codes and what to do.
