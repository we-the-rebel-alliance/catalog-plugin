# Grant a consumer

A grant is the person's consent, kept in the catalogue's own `grants` option. It names one consumer, one source or one
action, one account, the confirmed scope and the installed manifest hash. A broker request names only its consumer; the
catalogue looks that consumer's grant up before it opens a fence, and the request can never supply or widen one.

## The fields

| Field | Required | Meaning |
|---|---|---|
| `consumer` | yes | The app's name for itself. It is the grant key a broker request names. |
| `source` | one of the two | The target's source, such as `acme.notes`, for a read. |
| `action` | one of the two | The target's action, such as `acme.note`, for a preview and a commit. |
| `account` | yes | One alias the target's own `status.accounts` lists. A plugin with no accounts has `default`. |
| `scope` | for a read | The part of the source the person confirmed, such as `{ "spaces": ["space-research"] }`. Absent means the whole source. |
| `manifestHash` | yes | The installed target's `sha256:…` value from `catalog.list`. |
| `disabled` | no | `true` turns this grant off without deleting it. |

A grant names exactly one of `source` and `action`. A malformed grant refuses setup with `OPTIONS_INVALID`, so the
plugin does not start with a half-read consent record.

## Add one

```json
{
  "plugins": [
    {
      "package": "github:we-the-rebel-alliance/catalog-plugin#v0.0.4",
      "options": {
        "grants": [
          {
            "consumer": "notes",
            "source": "acme.notes",
            "account": "work",
            "scope": { "spaces": ["space-research"] },
            "manifestHash": "sha256:…"
          }
        ]
      }
    }
  ]
}
```

Read the target's `package`, `version`, `hash` and account aliases from `catalog.list`; never copy them from a request
or from memory. The hash is the one the installed copy reports.

## How a request uses it

1. The request names a consumer, and the catalogue filters the grants to that consumer and the requested source or action.
2. The installed copy decides the manifest: a request for another version or hash is `PERMISSION_DENIED`, so no consumer
   reads under a declaration the person did not consent to.
3. The account alias is resolved against the target's own `status.accounts`. One alias may be omitted; several make it
   required (`ACCOUNT_REQUIRED`); an alias the target does not serve is `ACCOUNT_UNKNOWN`.
4. The grant must name that account and that hash. It must also be enabled: a disabled grant is `SOURCE_DISABLED`.
5. For a read, the request's `scope` must stay inside the grant's. A request can narrow the grant, never widen it.
6. The call runs in a session whose rules are exactly the grant's.

Several grants for one consumer and source are merged for the fence. One grant with no scope covers the whole source.

## Refusals

| What happened | Code |
|---|---|
| No grant for this consumer and source or action | `PERMISSION_DENIED` |
| The grant is for another manifest hash | `PERMISSION_DENIED` |
| The grant is for another account | `PERMISSION_DENIED` |
| The read asks for more scope than the grant | `PERMISSION_DENIED` |
| The grant exists and is disabled | `SOURCE_DISABLED` |
| The grant is malformed | `OPTIONS_INVALID` at setup |

A changed target manifest changes its hash, so the person grants it again. That is deliberate: a new manifest is new
code, and consent for the old declaration does not carry over.

## Access is separate

A grant says what a consumer may reach. The catalogue's `access` option and the target plugin's own `access` say what may
run at all. Both are final on top of the grant. See [Configuration](../configuration.md) for the three levels and
[Commit an action](commit-an-action.md) for the ask.
