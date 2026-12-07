# Configuration

The catalogue has three options. It declares no account.

<!-- generated:configuration -->
| Option | Type | Default | Description |
|---|---|---|---|
| `access` | `all` \| `ask-changes` \| `read-only` | `"all"` | How much the plugin's methods may do. |
| `allowUntestedHost` | boolean | `false` | Start outside the tested OpenCode range. |
| `grants` | array | `[]` | The consumer grants this person consented to: one consumer, one source or action, one account, one scope and the installed manifest hash. |
<!-- /generated:configuration -->

Set them under the plugin's entry in `opencode.json`.

## Access

`access` narrows what the catalogue's own door allows. It never widens a consumer's grant or a target's own access level.

| Level | `catalog.list`, `broker_read`, `broker_act` | `broker_act_commit` |
|---|---|---|
| `all` | runs | asks first |
| `ask-changes` | runs | asks first |
| `read-only` | runs | off |

The commit asks under `all` too, because the catalogue cannot know how risky the target's action is. A commit under
`read-only` is refused with `PERMISSION_DENIED` before any target call.

The target plugin's own `access` setting is final on top of this one: a target set to `read-only` refuses its own writes
even when the catalogue would forward one.

## Examples

The defaults, in `opencode.json`:

```json
{
  "plugins": [
    { "package": "github:we-the-rebel-alliance/catalog-plugin#v0.0.3", "options": { "access": "all" } }
  ]
}
```

A person who wants every brokered write to ask, and no other change:

```json
{
  "plugins": [
    { "package": "github:we-the-rebel-alliance/catalog-plugin#v0.0.3", "options": { "access": "ask-changes" } }
  ]
}
```

`allowUntestedHost` starts the plugin on an OpenCode release outside `>=2.4.1 <2.5.0`. It does not make that release
tested, and status still reports the release it runs on.

A read-only catalogue: `catalog.list`, `broker_read` and `broker_act` still run, and `broker_act_commit` is refused with
`PERMISSION_DENIED` before any target call.

`grants` is the person's consent: one entry per consumer and source or action. The `manifestHash` is the installed
target's `sha256:…` value from `catalog.list`; a changed manifest changes the hash, so the person grants it again. A
grant is read only from this configuration; a broker request can never supply or widen one.

```json
{
  "plugins": [
    {
      "package": "github:we-the-rebel-alliance/catalog-plugin#v0.0.3",
      "options": {
        "access": "all",
        "grants": [
          { "consumer": "notes", "source": "acme.notes", "account": "work", "scope": { "spaces": ["space-research"] }, "manifestHash": "sha256:…" },
          { "consumer": "notes", "action": "acme.note", "account": "work", "manifestHash": "sha256:…" }
        ]
      }
    }
  ]
}
```

See [Grant a consumer](guides/grant-a-consumer.md) for every field and the refusals.
