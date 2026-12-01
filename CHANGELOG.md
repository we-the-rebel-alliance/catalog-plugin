# Changelog

## 0.0.2 (2026-12-01)

The plugin writes its events in plugin-contract v0.1.1's envelope, and a release download verifies.

- `cross-spawn` resolves 7.1.2, past GHSA-ghv9-86vm-4v8m (critical); a unit test fails when any copy in the lockfile is
  below 7.1.0.
- `plugin-contract` moves to v0.1.1, so `plugin.read`, `plugin.refused` and the rest of the catalogue reach the host's
  local log in the contract's one envelope.
- `SHA256SUMS` names its files by bare name, so `sha256sum -c SHA256SUMS` passes in the folder a person downloads.
- `README.md` and `docs/`: every install line pins `v0.0.2`.

## 0.0.1 (2026-11-30)

The plugin's code is unchanged.

- `README.md`: states the repository's contract, the catalog's highlights and a 30-second start, and pins `v0.0.1` in
  the install line.

## 0.0.0 (2026-11-25)

The first release: one trusted door for apps on plugin-contract v0. This is the first catalog plugin — the repository has
no earlier release tag and there is no prior catalog plugin to carry over — so no capability is removed since an earlier
version.

- `catalog.list`: the installed plugins' validated manifests, their `sha256` hashes and each plugin's own status.
- `broker_read`: a consumer's read of a named plugin's source, through the contract's `read` module and a session fenced
  by exactly the grant's rules. The request is keyed on `consumer`.
- `broker_act` and `broker_act_commit`: the preview and the commit of a named plugin's action, through the contract's
  `act` module. The commit carries the target plugin's plan id and the host-signed grant for `{ planId }`; the target's
  `register` verifies it and the catalog never does.
- `rpc.catalog.changed`: one nudge when the installed set changes.
- No accounts, no source, no action and no provider of its own; the catalog signs in to nothing and makes no network
  call.
