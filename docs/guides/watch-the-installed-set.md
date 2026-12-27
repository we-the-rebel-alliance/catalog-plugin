# Watch the installed set

The catalogue has one bus event, `rpc.catalog.changed`, and it fires when the installed set changes. It carries no
manifest and no content:

```json
{ "capability": "catalog.list", "account": "default", "reason": "installed" }
```

An app that watches the installed set subscribes to the event, then re-reads `catalog.list`. The event is a nudge, not
the answer: treat the listing as the truth, because the event may arrive after another change has already happened.

## An automation

The catalogue has no events source, so it has no timer recipe of its own and no catalogue-owned cursor an app must keep.
A brokered read belongs to the app's own cadence: call `broker_read` with the target source's cursor exactly as you
would read the target plugin embedded.

For the installed set, subscribe to `rpc.catalog.changed` and re-read on each nudge. A missed nudge costs one re-read,
never data. A completed `broker_act_commit` does not fire this event; the target's own `changed` names the source it
wrote.

## What the event does not say

- It does not name a plugin, a package or a manifest. Read the listing.
- It does not say whether a plugin was added, removed or updated. Compare the new listing with the one you held.
- It does not carry a grant, a token or a person's data.

See [Automations](../automations.md) for the manifest's one event and [Capabilities](../capabilities.md) for
`catalog.list`.
