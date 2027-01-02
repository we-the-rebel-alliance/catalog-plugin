# Grant a consumer

On stock OpenCode a grant is an entry in the catalogue's `options.grants`; see [Configuration](../configuration.md).
The rest of this page describes a host that supplies its own authority. There, a grant is the person's consent, held by
the trusted host's authority store. It is bound to one verified host principal and tenant, one consumer, one source or one action, one account, the
confirmed scope and the installed manifest hash. A broker request names only its consumer; the catalogue asks its
private trusted host authority provider for the current grant on each actual invocation and checkpoint before it opens a
fence, and the request can never supply or widen one.

A trusted host loader installs the private provider on the plugin context before setup with
`createHostAuthorityRegistration(provider).install(ctx)` from the same bundle copy. The provider's `authorize(invocation)`
returns the verified `principal`, current `grants`, authenticated `destination`, optional `feedParameters` and
`authorities`, for events a durable `cursors` store, and for paid target actions a host-owned `spend` authority. The provider must
not read authority from options, permission rules, manifest metadata or caller JSON.

`spend` is required only for a target action whose manifest `effects` include `spend`; it has a `ceiling` structured USD
amount (`{ "usd_micros": n }` or `{ "usd": n }` convertible exactly to whole micros). On a commit invocation the provider
also returns `bound`, the host-approved positive bound for `invocation.planId`, no greater than the current ceiling; the
invocation names `phase` as `preview` or `commit`. Missing, malformed, changed or zero authority for a paid action refuses
before any target status, session, plan or dispatch. Paid commits also need a private
[`measureAction()` ledger lookup](commit-an-action.md#paid-actions). Free actions and reads need no `spend` field.

## The fields

| Field | Required | Meaning |
|---|---|---|
| `principal` | yes | The verified host principal (actor, or person asker on behalf) this grant belongs to. |
| `tenant` | yes | The verified tenant (owner account or organisation, project, or org) this grant belongs to. |
| `consumer` | yes | The app's name for itself. It is the grant key a broker request names. |
| `source` | one of the two | The target's source, such as `acme.notes`, for a read. |
| `action` | one of the two | The target's action, such as `acme.note`, for a preview and a commit. |
| `account` | yes | One alias the target's own `status.accounts` lists. A plugin with no accounts has `default`. |
| `scope` | one of the two | The confirmed read scope as a non-empty map of keys to non-empty lists, such as `{ "spaces": ["space-research"] }`. |
| `selection` | one of the two | The discriminated read selection: `{ "kind": "whole" }` or `{ "kind": "restricted", "values": { … } }`. Preserve every granted filter and its declared type. |
| `manifestHash` | yes | The installed target's `sha256:…` value from `tools.catalog.list`. |
| `grantId` | no | The active grant identity; a stable digest of the grant record is derived when omitted. |
| `revision` | no | The grant revision, a non-negative integer, default 1. |
| `expiresAt` | no | The exact canonical UTC ISO date-time written by `Date.prototype.toISOString()` (for example `2026-12-22T12:00:00.000Z`), after which the grant is stale for reads and actions. |
| `disabled` | no | `true` turns this grant off without deleting it. |

A grant names exactly one of `source` and `action`. A malformed grant refuses setup with `OPTIONS_INVALID`, so the
plugin does not start with a half-read consent record.

## Add one

```ts
// Trusted host loader, in the same bundle copy the plugin uses, before setup(ctx):
import { createHostAuthorityRegistration } from "@we-the-rebel-alliance/catalog-plugin/server"

createHostAuthorityRegistration({
  authorize(invocation) {
    // Resolve current authenticated principal and grants from host state for this invocation.
    return {
      principal,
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
      ],
      destination: { id: "personal", kind: "personal", authorized: true },
      cursors, // durable HostCursorStore for events reads
      spend: {
        ceiling: { usd_micros: 50000 },
        ...(invocation.phase === "commit" ? { bound: { usd_micros: 20000 } } : {}),
      }, // host-owned spending authority for target actions with effects spend
    }
  },
}).install(ctx)
```

Read the target's `package`, `version`, `hash` and account aliases from `tools.catalog.list`; never copy them from a request
or from memory. The hash is the one the installed copy reports.

## How a request uses it

1. The trusted host provider must return a verified caller with a principal and tenant. A missing provider, malformed
   answer or call without one is refused before any target status or session. The request names a consumer and `grantId`,
   and the catalogue filters the provider's current grants to that verified principal and tenant, consumer, requested
   source and active grant identity. The provider is consulted afresh at every checkpoint; unavailable or changed
   authority refuses.
2. The requested source or action must belong to the target's own installed manifest in its namespace; a foreign
   identity is refused before the grant lookup.
3. The installed copy decides the manifest: a request for another version or hash is `PERMISSION_DENIED`, so no consumer
   reads under a declaration the person did not consent to.
4. The grant must exist, match the installed hash, be enabled and unexpired; a stale `grantId`, disabled or expired
   grant is refused before the target's status or any session. The request's discriminated `selection` must keep every
   granted restriction and stay within any independent dimension; empty objects, empty lists, unknown keys and dropped
   keys are refused. Only a grant covering every declared filter allows implicit inheritance. The pinned contract
   requires that coverage. With a contract that accepts fewer filters, the caller must explicitly repeat the exact
   selection on every request under such a grant. The supplied `cacheKey` must equal the plan's key, and
   an events cursor uses the contract's stored cursor record and `verifyCursorCommit`: it keeps its actual prior
   binding, carries expiry bound to the grant, persists only in the trusted host cursor store, and missing state or a
   changed binding refuses with an explicit restart.
5. The account alias is resolved against the target's own `status.accounts`. The broker request must name the granted
   alias; an alias the target does not serve is `ACCOUNT_UNKNOWN`.
6. Declared snapshot `params` are preserved and resolved only with the host context. Top-level `$me` is resolved
   through typed source declarations against the verified caller or an affirmative `verified: true` target account
   owner; non-`$me` params are validated before any status lookup. Missing required params, unknown params and empty
   values refuse before any session.
7. The call runs in a session whose rules are exactly the grant's. A denial writes nothing. For actions, both preview and
   commit enforce the same grant binding, enabled state and expiry before any target status or session.

On stock OpenCode, `options.grants` accepts exact strings and non-empty lists of strings in `scope`.
One grant without a scope covers the whole source. A restricted request may inherit omitted keys from
one matching grant covering every declared filter. For a grant with fewer keys, supply exactly those keys
and values. A bare string key requires the same set. Only an explicitly independent static set allows
a subset under a complete grant. The broker never combines filters from two grants.

## Refusals

| What happened | Code |
|---|---|
| No grant for this consumer and source or action | `PERMISSION_DENIED` |
| The grant is for another manifest hash | `PERMISSION_DENIED` |
| The grant is for another account | `PERMISSION_DENIED` |
| The read asks for more scope than the grant | `PERMISSION_DENIED` |
| The grant exists and is disabled | `SOURCE_DISABLED` |
| The grant expired for a read or action | `PERMISSION_DENIED` |
| The grant is malformed | `OPTIONS_INVALID` at setup |
| A paid action has no host spending authority, preview bound or approved commit bound within the ceiling | `BUDGET_EXCEEDED` |
| A managed paid action lacks a preview bound or independent commit measurement | `BUDGET_EXCEEDED` or `SCHEMA_VIOLATION` |

A changed target manifest changes its hash, so the person grants it again. That is deliberate: a new manifest is new
code, and consent for the old declaration does not carry over.

## Access is separate

A grant says what a consumer may reach. The catalogue's `access` option and the target plugin's own `access` say what may
run at all. Both are final on top of the grant. See [Configuration](../configuration.md) for the three levels and
[Commit an action](commit-an-action.md) for the ask.
