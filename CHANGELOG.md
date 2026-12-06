# Changelog

## 0.0.0 (2026-12-06)

The first release: one trusted door for apps on plugin-contract v0.3.0, with a declared action, self-hosted typefaces
and a release checked by its sums.

- `catalog.list`: the installed plugins' validated manifests, their `sha256` hashes and each plugin's own status.
- `broker_read`: a consumer's read of a named plugin's source, through the contract's `read` module and a session fenced
  by exactly the grant's rules. The request is keyed on `consumer`.
- `broker_act` and `broker_act_commit`: the preview and the commit of a named plugin's action, through the contract's
  `act` module. The commit carries the target plugin's plan id and the host-signed grant for `{ planId }`; the target's
  `register` verifies it and the catalogue never does.
- `catalog.action`: the write the catalogue offers as a declared action, previewed by `broker_act` and committed by
  `broker_act_commit`, with a titled input schema.
- `rpc.catalog.changed`: one nudge when the installed set changes.
- No accounts, no source and no provider of its own; the catalogue signs in to nothing and makes no network call.
- The docs site carries OpenMono 1.001 for code and Inter 4.1 for text, both self-hosted in `docs/fonts/` and pinned by
  SHA-256.
- The release workflow calls the organisation's reusable plugin release, and `SHA256SUMS` names its files by bare name.
