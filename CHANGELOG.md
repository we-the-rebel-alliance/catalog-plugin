# Changelog

## 0.0.9 (2026-12-30)

- Upgrade `plugin-contract` to v0.8.3 at commit `cccf84a31421717b335bde9f7d06bf86e5a863ec`, rebuild `dist/index.js` and update `NOTICE` for `plugin-contract` 0.8.3.
- Move to allow-by-default permissions: under `options.access: "all"` every method runs, `ask-changes` asks for mutating methods, and `read-only` denies mutating methods. Remove the stale `effect: ask` narrowing from `broker_act_commit`; user OpenCode rules and `effect: deny` always apply.
- Audit `sources` and `actions` against the contract: keep both empty because `catalog.list` is the contract's local `CatalogListing` rather than a provider snapshot source, and the broker preview and commit forward the target's own plan protocol rather than declaring a catalogue action.
- Update the docs, skill, conformance fixture and tests for plain `v0.0.9` release tags and the access changes.

## 0.0.0-beta.8 (2026-12-28)

- Upgrade `plugin-contract` to v0.8.2. The catalogue accepts manifests that declare `accounts.dynamicProfile`.
- Validate `accounts[].disabledSources` against each installed manifest. The listing preserves per-account choices.
- Refuse reads of disabled sources at each status check, including when a grant exists or the account is implicit. Other sources remain available.

## 0.0.0-beta.7 (2026-12-28)

### Changes

- **Cost-only auto-grant consent:** replaces whole-manifest `consentHash` pausing with per-source cost facts (`class`, unit prices in exact USD micros, and `dailyLimit`). Non-cost updates (category, options, descriptions, action inputs, and newly added sources) never pause a connected source.
- **Per-source pause on cost increases only:** only free-to-paid transitions, price increases, newly uncertain or newly added unit prices, and removed/raised/loosened/unit-changed daily limits pause the single affected source while sibling sources continue. Lower prices, moving to free, and adding or lowering a daily limit continue immediately.
- **Clear status and recovery:** `catalog.status` reports paused services/sources, plain reasons, and a `nextStep` to reconnect. An observed `needs_sign_in` to `ready` transition or a changed active `credentialID` ends the pause for that account only; short failures (`error` state or unreachable `status()`) do not.
- **Migration from v6 stores:** upgrades stored v1/v2 ledgers to version 3; previously paused free sources resume automatically, while previously paused paid sources stay paused with a plain status notice until reconnected. Corrupt stores stay closed and are never overwritten.
- **Release metadata:** updates version and install pins to `0.0.0-beta.7` and rebuilds `dist/index.js` (stays on `plugin-contract` `v0.0.0-beta.8`).

## 0.0.0-beta.6 (2026-12-28)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.8, commit `e8a2dbce6b531a683e8015b1d7c0f1b91029b831`, accepting `failed[].kept: true` and `refused[].reason: "unreadable"` on `events` pages and `dailyLimit` (`{ limit, unit }` and `{ required: true, unit, fields }`) on source manifests in `catalog.list` and `catalog.broker_read`.
- **Broker read session marker:** passes `metadata: { ephemeral: true }` when opening fenced `broker_read` sessions on both the `options.grants` / auto-grant path and the trusted host authority path, keeping the marker on `status` probe sessions while leaving `broker_act` and `broker_act_commit` sessions without forced `metadata`.
- **Bundle and notices:** rebuilds `dist/index.js` and updates `NOTICE` for `@we-the-rebel-alliance/plugin-contract` 0.0.0-beta.8.
- **Release metadata:** updates the version, install pins, conformance fixture and tests to `0.0.0-beta.6`.

## 0.0.0-beta.5 (2026-12-28)

- **Status session rules:** allows exact `<pluginID>_<operation>` tool actions declared under a plugin's `methods.status.operations` inside the fenced status session, keeping `DENY_ALL` as rule 0 and `<pluginID>.status` as rule 1. Scopes bare operations strictly to the exact `default` server `<pluginID>` (non-default aliases are not guessed from `mcp.list()`), validates bare names against `/^[A-Za-z][A-Za-z0-9_-]{0,199}$/`, skips duplicates, and never emits wildcard rules for dotted operations.
- **Status probe session marker:** passes `metadata: { ephemeral: true }` when creating short-lived status probe sessions.
- **Event-driven auto-grant reconciliation:** increases the periodic safety-net interval (`AUTO_GRANTS_RECONCILE_INTERVAL_MS`) from 30 s to 5 minutes (`300_000` ms), bounds `reconcileAll` status probes to at most 4 concurrent calls (`AUTO_GRANTS_RECONCILE_CONCURRENCY = 4`) while preserving result order and epoch checks (and skipping unstarted candidates after `abortAll()`), subscribes to `integration.updated`, `mcp.status.changed`, `credential.updated` and `credential.switched` to trigger reconciliation without emitting a false `catalog.list` `installed` nudge, and coalesces/debounces (250 ms, single-flight with one follow-up on mid-sweep events, clean timer and stream teardown on dispose).
- **Release metadata:** updates the version, install pins, conformance fixture and `dist/index.js` bundle to `0.0.0-beta.5`.

## 0.0.0-beta.4 (2026-12-28)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.6, commit `c8fbd1b6d9af4bdb8459ef82f6979051c16aed23`, picking up the contract updates since v0.0.0-beta.3 (including `retryAfterSec` preservation on refusals, the `mcp-guard` dynamic-account write-ask fix, guard teardown ordering and redundant-`allow` elimination in `withRules`).
- **Broker read timeout:** adds configurable `options.brokerReadTimeoutMs` (default `300000` ms / five minutes) for `broker_read`. Combines any caller `AbortSignal` with a timeout signal, races target read, session setup and `status` RPC calls against a shared monotonic per-read deadline (and short-circuits or cancels promptly on caller abort without misleading timeout text) so targets ignoring `AbortSignal` still fail cleanly with `UNAVAILABLE` (naming the target and timeout duration), clears and unrefs timers, avoids unhandled rejections on late settlement, avoids caching aborted or rejected status promises and bounds ephemeral session closes so they never block.
- **Bundle and notices:** rebuilds `dist/index.js` and updates `NOTICE` for `@we-the-rebel-alliance/plugin-contract` 0.0.0-beta.6.
- **Release metadata:** updates the version, install pins and conformance fixture to `0.0.0-beta.4`.

## 0.0.0-beta.3 (2026-12-27)

- **Owner-keyed auto-grants:** stores each account's lasting `owner.id` beside its alias in the durable auto-grant ledger while staying backwards-compatible with existing v2 entries lacking `ownerId`. Adds `readyAccountStatesFromStatus` (keeping `readyAccountsFromStatus` derived from it) and fails closed on conflicting duplicate states, conflicting duplicate `owner.id` values, malformed values, or forbidden prototype keys.
- **Owner-swap revocation:** when live status reports a different or vanished `owner.id` for an alias, `reconcileTarget` deletes the old entry, aborts in-flight reads, and issues a fresh entry while keeping plugin `consentState` intact. `checkout` and `broker_read` return `ACCOUNT_MISMATCH`, abort in-flight reads, and revoke stale entries (via `revokeAccount`) without returning the wrong owner's data.
- **Authority and cursor hooks:** adds optional `ownerId` to `HostInvocation` and `HostCursorKey` (threaded through `cursorKey` when known) and checks returned `owner.id` against a pinned `$me` verified owner in `broker_read`.
- **Ledger hardening:** guards `persist()` itself when the ledger is marked corrupt, calls `abortAll()` inside `runExclusive` when clearing entries after a listing failure, and preserves earlier `reconsentConsentHash` values across three or more duplicate `consentState` records.

## 0.0.0-beta.2 (2026-12-27)

- **Automatic read grants:** adds `options.autoGrants` (default `{ "enabled": true, "consumers": ["memory", "decisions", "artifacts"] }`) backed by a durable `context.storage` ledger for declared read-only `events` and `snapshot` sources (never actions). No plugin is named or exempted.
- **Worker-only access:** auto-grants require `call.door === "rpc"` (never model tool or Code Mode calls), strict last-match-wins `DENY_ALL` read-only session rules, and matching consumer role metadata (`memory.role === "source-sync"`, `decisions.role === "source-broker"`, `artifacts.role === "source-sync"`).
- **Safe upgrades and disconnect:** display-only upgrades (unchanged `consentHash`) continue without asking; widening upgrades pause as `needs_reconsent`. Disconnecting removes the durable entry, aborts in-flight reads, and reconciles on startup and every 30 seconds. Explicit `options.grants` entries always take precedence (`disabled: true` wins).

## 0.0.0-beta.1 (2026-12-27)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.3, commit `adf52f959f68bab604d8a28c457f7d60a1517986`.
- **Release workflow:** pins `reusable-plugin-release.yml` to commit `676c58ee37ae4d3661ffca68150f37bfe84adabc` so every packed file in the release tarball is readable.
- **Tests:** verifies that `broker_act` and `broker_act_commit` refuse requests naming a different plugin version than the installed version with `PERMISSION_DENIED` and zero target calls.

## 0.0.0-beta (2026-12-27)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.1, commit `db6f0b6c3d407022e0ec8527df9063589a33fc10`.
- Beta baseline targets OpenCode 2.6.7 with `@opencode/plugin` and `@opencode/sdk` pinned to 2.6.7 and `tested: []`.
- Supports `options.grants` (with optional `expiresAt`) for `broker_read`, `broker_act` and `broker_act_commit` on plain OpenCode alongside the optional host authority provider; `broker_act_commit` keeps `effect: "ask"`.

- Manifest wire version 2, package version `0.0.0-beta`, presentation sidecar v1, supported host exactly OpenCode
  2.6.6 with `tested: []` pending stock binary evidence, and exact `@opencode/plugin` and `@opencode/sdk` 2.6.6 pins.
  Every method declares its live description and input schema, the catalogue declares `toolList: { stable: true }`, and
  `allowUntestedHost` changes nothing: other releases start and are reported as untested.
- `broker_read` uses the contract's read policy and broker identity fields (`grantId`, canonical
  `selection`, `cacheKey`, resolved `params`, `pick`, `since`, `limit`, `thumbnails` and `cursor`). With a host authority, it comes only
  from a private trusted host-supplied provider installed on the plugin context before setup and called afresh for each
  actual invocation and checkpoint; no authority is read from readonly `Context.options`, permission rules, manifest
  metadata, `call.principal` or caller JSON. The provider returns the verified principal, current grants, authenticated
  destination, feed parameters, host capabilities and durable cursor store; a malformed answer
  fails closed. Grant records require the exact canonical UTC ISO expiry written by
  `Date.prototype.toISOString()`, and actions enforce expiry and principal/tenant binding for preview and commit.
- The authority evidence includes the host destination, feed parameters and capabilities, with feed parameters included
  consistently in evidence, binding id and cursor/cache hashes. Empty objects, empty lists, dropped keys, wider values,
  malformed or partial grants and selections, stale grant ids, expired or disabled grants, missing required snapshot
  params and unknown or empty params are refused before any target status or session. Snapshot params are preserved;
  typed `$me` conditions validate non-`$me` params before any status lookup and resolve `$me` only against the verified
  caller or an affirmative `verified: true` target account owner, never request JSON. The supplied `cacheKey` must equal
  the plan's key. Events cursors use the contract's stored record and `verifyCursorCommit`, carry expiry bound to the
  grant, persist only in the trusted host cursor store, refuse missing/changed state with an explicit restart, and are
  never restamped.
- `broker_read` returns every refusal as a contract `BrokerAnswer` with `offered: true, ok: false` and redacted fields,
  never a thrown transport error, so a consumer's `sourceReader` cannot fall back to a more permissive embedded read.
  Malformed requests, unknown packages, stale versions or hashes, foreign source identities, bad selections or params,
  stale, missing or disabled grants and account refusals keep their contract code in the answer.
- A foreign source or action identity is refused before any grant lookup or target status or session. Grant preflight
  refuses missing, stale, expired, disabled and wider or empty-selection authority before touching the target; a commit
  with no grant token is refused before any target call. Denied previews and commits have zero target effects.
- Brokered target actions whose installed manifest `effects` include `spend` are gated on host-owned spending
  authority: a finite current `ceiling`, a positive host-approved commit `bound` within it, a positive structured USD
  preview `cost` within the ceiling, and structured measured commit usage in `result.cost` within the bound and
  ceiling. Missing, malformed, zero, changed or over-limit evidence refuses before dispatch as `BUDGET_EXCEEDED` or
  `SCHEMA_VIOLATION`, and a post-dispatch refusal says not to retry automatically. Free actions and reads need no
  spending authority.
- `catalog.list` omits local package directories, redacts listing problem lines, and relays only strict contract-shaped
  status answers with no unknown keys. Broker refusal messages, status failures and listing problems are redacted.
- Tests cover private host authority installation and production fail-closed without it, canonical expiry, feed
  parameters in authority/binding/cache hashes, empty and partial selections, required and optional snapshot params,
  typed `$me` conditions against the verified caller or affirmative verified owner, unverified users, stale, expired and
  disabled grants, revocation and unavailable current authority, expired action grants, trusted host cursor store
  requirements, bound expiry, `verifyCursorCommit`, changed cursors and cache keys, cached result keys and fresh
  authority, spoofed request fields, complete and partial listings, revoked and forged grants with no write effect,
  paid action ceilings, bounds, preview cost and measured usage with zero target calls before dispatch and no retry
  advice after dispatch, v1 vendor manifests refused without coercion, and the v2 example packages.
- The copied contract examples track the v2 beta interface. Docs and skill target OpenCode 2.6.7 and `v0.0.0-beta`.

## 0.0.8 (2026-12-20)

- Export `presentation.v1.json` and the SVG and PNG icons for neutral and branded hosts.
- Pin `plugin-contract` `v0.10.0`, commit `2b82d278d07186852382fba26b51f974f3529466`.
- Check the connection metadata and exported artwork in the packed plugin.

## 0.0.7 (2026-12-19)

- **OpenCode 2.6.4 and contract pin (`v0.9.0`):** upgrades `@opencode/plugin` and `@opencode/sdk` to `2.6.4`, sets `host.opencode` to `>=2.5.1 <2.7.0` (`tested: ["2.6.4", "2.5.1"]`), and pins `@we-the-rebel-alliance/plugin-contract` `v0.9.0` at commit `d4a0d0db5b48e06d883555ab9fb39ba94e6c692a` over `git+https://`.
- **Session parenting:** passes caller `sessionID` as `parentID` when creating ephemeral fenced sessions via `context.session.create`, so session ownership and unattended floors propagate cleanly.

## 0.0.6 (2026-12-18)

The move to plugin-contract v0.8.0, so a source's `category` reaches the listing instead of being refused.

- The contract pin moves to `plugin-contract` v0.8.0 (commit `97fdf34a7deb0aebacf364b94174312a9ed41eff`).
  `package.json`, the lockfile and `NOTICE` name the tag and commit, and `dist/index.js` and the conformance fixture are
  rebuilt from it. `package.json` and `package-lock.json` move to `0.0.6`, and the install pins in the README and the
  docs move to `v0.0.6`.
- A source's optional `category` is accepted and preserved. v0.8.0 added one closed, vendor-neutral value per source
  (contract §7): `email`, `chat`, `meeting`, `calendar`, `session`, `document`, `file`, `web`, `work`, `code` or
  `social`. The manifest schema is strict, so v0.6.0 refused the key as an unknown property, and `catalog.list` reported
  every source that declared one as a problem and left it out of the listing. A host that reads the listing therefore
  lost its mail, calendar, chat and file sources. The catalogue now passes the declaration through as it stands:
  `catalog.list` and `broker_read` name no vendor, no package and no category of their own, so a new category and a new
  plugin both work without a change here.
- The contract's third example, `examples/mcp`, joins the two copied for the host tests, so the Trellis package that
  declares `category: chat` on its events source is installed and listed on the real host.
- Released manifests that declare a category are now regression tested. `test/host/category.test.ts` installs the real
  `gws-plugin` 0.0.8 (`email`, `calendar`, `file`), `slack-plugin` 0.0.9 (`chat`) and `artifacts-plugin` 0.1.8 manifests,
  recorded verbatim in `test/fixtures/vendor-manifests/`, and proves each validates, keeps its category through
  `catalog.list` and reports no problem. The document source the artifacts feed declares is checked against the same
  real manifest. Moving the pin back to v0.6.0 fails those tests.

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
