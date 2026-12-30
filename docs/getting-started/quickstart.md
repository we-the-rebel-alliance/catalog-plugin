# Quickstart

This walk-through reads and changes a target plugin installed beside OpenCode. The target here is
`@acme/notes-plugin`, with the source `acme.notes` and the action `acme.note`; use the package, source, action and hash
that `tools.catalog.list` reports for your target.

## 1. List the installed set

Start OpenCode and ask the session to list the installed plugins with `catalog`. The agent calls `tools.catalog.list`,
and an app can call the same method over RPC with an empty input:

```json
{ "sessionID": "<session>", "input": {} }
```

The answer is the contract's `CatalogListing`: every installed package with its `package`, `version`, `hash`, validated
`manifest` and its own `status`. A package that could not be read is reported in `problems`; a plugin whose status
fails is still listed, with `status.ok: false`.

The `hash` is the `sha256:…` value a grant stores. Note it for the next step.

## 2. Authorise through the trusted host

On stock OpenCode, add the grant to the plugin's `options.grants`; [Configuration](../configuration.md) lists the fields,
and the rest of this step is not needed. A host that keeps its own grants installs an authority instead. Before setup, a trusted host loader installs the provider on the plugin context in the same bundle copy the plugin uses:

```ts
import { createHostAuthorityRegistration } from "@we-the-rebel-alliance/catalog-plugin/server"

createHostAuthorityRegistration({
  authorize(invocation) {
    return {
      principal, // host-authenticated principal and tenant
      grants: [
        {
          consumer: "notes",
          principal: "mailto:person@example.com",
          tenant: "acc_person",
          source: "acme.notes",
          account: "work",
          grantId: "grn_notes_read",
          scope: { spaces: ["space-research"] },
          manifestHash: "sha256:…",
        },
        {
          consumer: "notes",
          principal: "mailto:person@example.com",
          tenant: "acc_person",
          action: "acme.note",
          account: "work",
          grantId: "grn_notes_act",
          manifestHash: "sha256:…",
        },
      ],
      destination: { id: "personal", kind: "personal", authorized: true },
      cursors, // durable host cursor store for events reads
    }
  },
}).install(ctx)
```

The provider is consulted afresh for each actual invocation and checkpoint. A grant names one source or one action, one account, the installed manifest hash and, for a read, the scope the
person confirmed; `expiresAt` must be the exact canonical UTC ISO date-time written by `Date.prototype.toISOString()`.
The manifest wire version is 2 and the supported host is OpenCode 2.6.7; v1 manifests are refused. [Grant a consumer](../guides/grant-a-consumer.md) covers every field and the refusals.

## 3. Read the source

An app calls the `broker_read` RPC method of the `catalog` id with the contract's `BrokerRequest` inside `request`:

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
      "limit": 20
    }
  }
}
```

The answer is the contract's `BrokerAnswer`: `{ "offered": true, "ok": true, "value": … }` with the target's page or
snapshot untransformed, or `{ "offered": true, "ok": false, "code": "…", "message": "…", "next": "…" }`. The read runs in
a session whose rules are exactly the grant's under the contract's v2 read policy. A refusal, including a missing
trusted host authority provider, a disabled, expired or stale grant, a bad or partial selection, a missing required
snapshot param, a mismatched cache key, a missing or stale cursor record, a stale manifest or a foreign source identity,
is always that `ok: false` answer with redacted fields and never falls through to an embedded read. The catalogue takes
no sign-in and no provider credential.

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

Commit with that `planId`. On stock OpenCode leave out `grant`: the catalogue forwards the commit under the
person's access level and OpenCode rules, and the target plugin's own access and rules apply too. Switch the catalogue
to `access: ask-changes` or add an OpenCode rule to ask the person. A host with its own authority adds its signed grant
for exactly that plan:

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

The commit is class `write`. Permissions are allowed by default under `access: all`, `ask-changes` asks the person
before forwarding, and `read-only` refuses the commit; user OpenCode rules and `effect: deny` always apply. The target
plugin's `register` verifies the grant, spends the plan and the grant's `jti`, and runs the write. The answer carries
`phase: "commit"` and the target's `result`.

## Next

- [Read a plugin](../guides/read-a-plugin.md): cursors, accounts and every refusal.
- [Commit an action](../guides/commit-an-action.md): the preview, the grant and the access levels.
- [Errors](../reference/errors.md): the codes and what to do.
