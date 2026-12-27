# Automations

The catalogue has no events source, so it has no timer recipe of its own and no catalogue-owned cursor an app must keep.
A brokered read belongs to the app's own cadence: it calls `broker_read` with the target source's cursor, exactly as it
would read the target plugin embedded.

The one nudge the catalogue sends is `rpc.catalog.changed`, emitted when the installed set changes:

```json
{ "capability": "catalog.list", "account": "default", "reason": "installed" }
```

An automation that watches the installed set subscribes to that event, then re-reads `catalog.list`; the event carries
no manifest and no content. A missed nudge costs one re-read, never data. A completed `broker_act_commit` does not emit
this event: the installed set did not change, and the target plugin's own `changed` names the source it wrote.

See [Watch the installed set](guides/watch-the-installed-set.md) for the task.
