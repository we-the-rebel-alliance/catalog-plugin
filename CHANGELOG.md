# Changelog

## 0.0.5 (2026-12-14)

The move to OpenCode 2.5.1 and plugin-contract v0.6.0, and the repository standards the whole organisation now shares.

- The tested OpenCode release moves to 2.5.1: `@opencode/plugin` and `@opencode/sdk` are `2.5.1`, and the manifest's
  tested list is `["2.5.1"]`. The supported range becomes `>=2.4.5 <2.6.0`, the contract's one-release 2.4.5 floor, so a
  2.4.5 host still starts untested while 2.5.1 is the release the host tests and the pack test run on. `assertHost`
  refuses 2.6.0 and later.
- The contract pin moves to `plugin-contract` v0.6.0. `package.json`, the lockfile, `NOTICE` and the contract page name
  the tag and commit `b3af392c48abf670a85706b13230af0db119d63e`, and `dist/index.js`, the conformance fixture and the
  generated docs are rebuilt from it.
- The contract's two examples are copied again at v0.6.0 and are now verbatim: the example handlers carry the `since`
  window in their own cursor, so this repository's local cursor patch is gone. The host tests install the contract's own
  code into the temporary OpenCode 2.5.1 cache, and the listing, the manifest hash, the grant fence, the source read and
  the action preview and commit all pass against it.
- `PLAN_USED` keeps the contract's v0.6.0 meaning: the plan is in flight from an earlier commit, or that commit failed
  after starting. A commit of a plan that finished answers its first result without re-executing, so a retry is safe.
- Decision 0058, the shared repository standards: the MIT copyright is `Copyright (c) 2026 we-the-rebel-alliance`, the
  agent guide is 120 lines or fewer and names no 2.4.x release, and this repository carries no fork of the
  organisation's repository-style test, because the reusable check runs it once for every repository.
- `ci.yml` calls `reusable-plugin-ci.yml@master` with `install: true` and `opencode-version: "2.5.1"`,
  `reusable-docs.yml@master`, `reusable-actionlint.yml@master` and `reusable-repository-check.yml@master` with
  `kind: plugin`, and keeps the repository's own `brand` job. `docs.yml` calls `reusable-docs-publish.yml@master`, so
  the build, the deploy and the deploy's condition are the organisation's, and the caller holds no `pages` concurrency
  group that the called workflow also holds.
- The install pins in the README and the docs move to `v0.0.5`.

## 0.0.4 (2026-12-08)

The move to OpenCode 2.4.5 and plugin-contract v0.4.3.

- The tested OpenCode release moves to 2.4.5: `@opencode/plugin` and `@opencode/sdk` are `2.4.5`, and the manifest's
  tested list is `["2.4.5"]`. The supported range stays `>=2.4.1 <2.5.0`, so a 2.4.5 host is tested and 2.4.2 to 2.4.4
  stay in range but untested. The host tests and the pack test run on 2.4.5.
- The contract pin moves to `plugin-contract` v0.4.3. `package.json`, the lockfile and the contract pages name the tag
  and commit `a1c2ddc6f4337d061285081cb70a884ce8891f90`, and `dist/index.js`, `NOTICE`, the conformance fixture and the
  generated docs are rebuilt from it.
- `ci.yml`, `docs.yml` and `release.yml` call the organisation's reusable workflows at the reviewed `.github` commit
  `9845d9676dc7424f09171cec82ebefa97e77b88a`, whose install smoke test runs OpenCode 2.4.5 and whose jobs trust the
  runner's CA bundle.
- `docs.yml` no longer sets its own `pages` concurrency group. The called workflow holds that group, and a caller
  that holds it too is cancelled at startup as a deadlock, so the last run on `master` built and published no site.
- The install pins in the README and the docs move to `v0.0.4`.

## 0.0.3 (2026-12-07)

The first release above the `v0.0.0` wave, cut from the merged wave work.

- The package resets to `0.0.3`, so the release tag sits above the `v0.0.2` line while the wave work, which landed
  on `0.0.0`, publishes for the first time.
- `catalog.list`: the installed plugins' validated manifests, their `sha256` hashes and each plugin's own status.
- `broker_read`: a consumer's read of a named plugin's source, through the contract's `read` module and a session fenced
  by exactly the grant's rules. The request is keyed on `consumer`.
- `broker_act` and `broker_act_commit`: the preview and the commit of a named plugin's action, through the contract's
  `act` module. The commit carries the target plugin's plan id and the host-signed grant for `{ planId }`; the target's
  `register` verifies it and the catalogue never does.
- `rpc.catalog.changed`: one nudge when the installed set changes.
- No accounts, no source, no action and no provider of its own; the catalogue signs in to nothing and makes no network
  call.
- The docs site carries OpenMono 1.001 for code and Inter 4.1 for text, both self-hosted in `docs/fonts/` and pinned by
  SHA-256. The theme's font loader is off, so no page asks a font host.
- The release workflow calls the organisation's reusable plugin release, and `SHA256SUMS` names its files by bare name.
- The contract pin moves to `plugin-contract` v0.4.1, with the action metadata and the release checks, and the plugin
  declares no action, so its manifest is unchanged. `package.json`, the lockfile and the contract pages name the tag and
  commit `ae5b758c92cc6652d8738ce130b766026cfbbabd`.

## 0.0.0 (2026-12-06)

The first release: one trusted door for apps on plugin-contract v0.4.1, with a fenced broker, self-hosted typefaces
and a release checked by its sums.

- `catalog.list`: the installed plugins' validated manifests, their `sha256` hashes and each plugin's own status.
- `broker_read`: a consumer's read of a named plugin's source, through the contract's `read` module and a session fenced
  by exactly the grant's rules. The request is keyed on `consumer`.
- `broker_act` and `broker_act_commit`: the preview and the commit of a named plugin's action, through the contract's
  `act` module. The commit carries the target plugin's plan id and the host-signed grant for `{ planId }`; the target's
  `register` verifies it and the catalogue never does.
- `rpc.catalog.changed`: one nudge when the installed set changes.
- No accounts, no source, no action and no provider of its own; the catalogue signs in to nothing and makes no network call.
- The docs site carries OpenMono 1.001 for code and Inter 4.1 for text, both self-hosted in `docs/fonts/` and pinned by
  SHA-256.
- The release workflow calls the organisation's reusable plugin release, and `SHA256SUMS` names its files by bare name.
- The contract pin moves to `plugin-contract` v0.4.1, with the action metadata and the release checks, and the plugin
  declares no action, so its manifest is unchanged. `package.json`, the lockfile and the contract pages name the tag and
  commit `ae5b758c92cc6652d8738ce130b766026cfbbabd`.
