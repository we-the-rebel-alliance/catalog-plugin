# Testing

The tests use Node 24's own runner and need no account and no network.

## The commands

```sh
npm ci --ignore-scripts
npm test
```

`npm test` runs the unit tests and the host tests. The pack test needs the OpenCode 2.6.7 CLI on `PATH`:

```sh
npm install --prefix "$RUNNER_TEMP/opencode-cli" --no-save @opencode/cli@2.6.7
export PATH="$RUNNER_TEMP/opencode-cli/node_modules/.bin:$PATH"
npm run test:pack
```

The whole gate, as CI runs it:

```sh
npm run check
```

That runs the lint gate, typechecks, bundles `dist/index.js`, fails when the committed bundle differs from a fresh one,
runs the unit, host and pack tests, then runs `plugin-kit check` and `plugin-kit docs --check`.

## What proves what

| Suite | Proves |
|---|---|
| `test/unit/` | The manifest, the package and the handler table name the same methods; the v2 read requests and the relayed strict status shape; a failure keeps its contract code and redacts secrets; the private trusted host authority registration is private and missing providers fail closed for reads and actions; exact canonical UTC ISO expiry; empty, partial, dropped and wider scopes, required and optional snapshot params, typed `$me` conditions against the verified caller or affirmative verified owner, unverified callers, stale/expired/disabled grants, revocation and unavailable current authority, expired action grants, supplied cache keys, feed parameters in authority/binding/cache hashes, trusted host cursor store requirements, bound cursor expiry, `verifyCursorCommit` and changed or missing cursors are refused or resolved at the right boundary with zero host calls on denial; foreign identities are refused, `sourceReader` never falls back after a denial, and complete and partial listings redact; paid target actions require a host spending ceiling and approved commit bound, a positive structured preview bound and structured measured commit usage, refuse missing, malformed, zero, over-limit and changed evidence with zero target calls before dispatch and without retry advice after dispatch, while free actions keep working; the fixture replays; the programmatic fixture in `test/conformance/synthetic-fixture.ts` keeps its immutable reference, factory identity, opt-in newer-kit controls, five positive inputs, target effect, permission answers and fail-closed network adapter; the notices are current; the skill loader parses YAML; the repository's docs read clean. |
| `test/host/` | The built bundle and the extracted packed tarball run on the real OpenCode 2.6.7 host, over the real RPC door, with the trusted loader installing the private host authority provider before setup: the listing, a brokered read with a v2 grant identity and selection, cursor paging through the host cursor store, a preview and a commit with a valid grant and its refusals, a compatible dynamic-account package discovered with its version, account aliases and action id, a packed-broker preview and commit for its action and selected alias on the actual installation while the older strict reader visibly refuses only that dynamic-account package and still lists the matching installed packages, wrong-version and changed-between-preview-and-commit refusals with zero target dispatch, a declined ask, an approved commit and a replayed grant with zero, one and no additional synthetic provider effects, a target action with `effects` including `spend` that requires a structured preview bound and measured commit usage while an unpriced paid preview refuses, revoked and forged grants with no write effect, a spoofed acting principal, a stock host with no provider failing closed, the access ceiling, the grants boundary, the skills, and `rpc.catalog.changed` when a plugin is added. `test/host/synthetic-fixture.test.ts` drives all five methods from the byte-checked packed entry against only a disposable generated synthetic target with two synthetic profiles: exact complete status, list and all seven broker-read responses, two-page cursor paging across restarts, final cursor continuation, wrong-alias and wrong-grant refusals, fresh permission asks for each commit, no dispatch before approval, one approved write, full ordered target boundary envelopes with grant identity and exact attempt counts, a wrong-plan target refusal with raw exact RPC error payloads including `_tag`, `name`, `type`, `message`, `data.code`, `data.next` and metadata without fallback substitution or ignored extras, same-plan replay before and after restart returning the first result without a second commit application, and an applied write whose response is lost returning exact `UNAVAILABLE` uncertainty with full ordered attempts and state from empty setup through preview, fault, replay and shutdown for every path, injected setup, disposal-duplicate and extra-field negatives checked before trace normalization, no automatic retry or re-dispatch, and a later `PLAN_USED` refusal. |
| `test/pack/` | The packed tarball installs with `opencode plugin add` and starts. |

The host tests lay the contract's three example packages, the Brass test target and the synthetic Slate dynamic-account target into a temporary `XDG_CACHE_HOME` and
start the embedded `@opencode/sdk` 2.6.7 host. They need no key, no account and no provider.

## The programmatic conformance fixture

`test/conformance/synthetic-fixture.ts` exports `createFixture(factory = syntheticProviderFixture)` and
`catalogSyntheticFixture`. It freezes the complete spec, including callbacks and controls, and the immutable reference
before invoking the supplied factory once with the spec as its sole argument. The returned fixture is compared with the
reference using exact own data descriptors and recursively frozen public contents, including the absence of `uncertain`,
hidden fields, symbols and unexpected options. The pinned public factory omits the newer `options` and `mcpStatus`
fields, each of which defaults to `{}` when a newer factory returns them; an injected local wrapper factory returning a
local-trusted fixture is refused because its hidden callbacks cannot be observed. A supplied or separately loaded
public factory keeps its own trust identity and the caller checks trust with its matching public verifier. Unit tests
also load a disposable copy of the exact distribution with test-only observer exports to compare the returned
`answerAsk` and `fetch` adapter identities and exercise those callbacks. Newer-kit `options` and `mcpStatus` controls
are opt-in and read once through own data descriptors without invoking getters, as a frozen deep snapshot passed to the
factory; recursive authority overrides such as `grants`, `autoGrants`, `access`, `accounts`, `permissions` and
`execution` are refused. Catalogue declares no provider, no account and no network call, so the fixture declares no
plugin accounts and its fetch adapter refuses every request without touching state or recording an effect. It models the
disposable synthetic target `synth` with two synthetic account profiles, a note action and an events source, and gives
positive inputs for all five Catalogue methods and the one target-bearing expected effect of `broker_act_commit`.

The native tests use `test/support/synthetic-target.ts` to generate that disposable target only inside a private
temporary OpenCode cache and `test/support/synthetic-host.ts` to run the byte-checked packed bundle on the embedded
2.6.7 host. Activation queues one prompt with `resume: false`, activation errors propagate and the harness asserts that
no model turn wrote session context or left the session busy. No user configuration, shared dependency, external
service, real provider or model is used.

Limitations of the generic kit path: pinned `plugin-contract` 0.8.3 has no target-plugin installation hook for generic
conformance, ignores the newer optional `options` and `mcpStatus` fields and lacks model-free activation. Its generic
`runConformance` and `t1` workers are not invoked here, and the fixture is not a substitute for them. The historical
`rpc-confirmation` gap for `broker_act_commit` is proved by the direct packed host tests with a disposable synthetic
target and real host-signed grants, not by a generic conformance run. These synthetic results are not real provider
results, workflow qualification or release qualification.

## The docs test

`test/unit/docs.test.ts` holds the repository style in place: the README's sections and their order, every relative
link in the README and `docs/`, the Material theme, a pinned `docs/requirements.txt`, every nav page, and the `ci`
aggregate that fails unless every job passed. It is the local twin of the organisation's `scripts/repository-check`.

## Run the docs site

```sh
python3 -m venv /tmp/catalog-docs
/tmp/catalog-docs/bin/pip install -r docs/requirements.txt
/tmp/catalog-docs/bin/mkdocs build --strict --site-dir /tmp/catalog-site
/tmp/catalog-docs/bin/mkdocs serve
```

`mkdocs build --strict` treats a broken link, a missing nav page and a warning as an error. CI runs it on every pull
request. The virtual environment and the built site live outside the repository, so `plugin-kit check` scans only the
files this repository commits.

## Next

- [CI](ci.md): the workflows and their jobs.
- [Release](release.md): how a tag becomes a GitHub Release.
