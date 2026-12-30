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
| `test/unit/` | The manifest, the package and the handler table name the same methods; the v2 read requests and the relayed strict status shape; a failure keeps its contract code and redacts secrets; the private trusted host authority registration is private and missing providers fail closed for reads and actions; exact canonical UTC ISO expiry; empty, partial, dropped and wider scopes, required and optional snapshot params, typed `$me` conditions against the verified caller or affirmative verified owner, unverified callers, stale/expired/disabled grants, revocation and unavailable current authority, expired action grants, supplied cache keys, feed parameters in authority/binding/cache hashes, trusted host cursor store requirements, bound cursor expiry, `verifyCursorCommit` and changed or missing cursors are refused or resolved at the right boundary with zero host calls on denial; foreign identities are refused, `sourceReader` never falls back after a denial, and complete and partial listings redact; paid target actions require a host spending ceiling and approved commit bound, a positive structured preview bound and structured measured commit usage, refuse missing, malformed, zero, over-limit and changed evidence with zero target calls before dispatch and without retry advice after dispatch, while free actions keep working; the fixture replays; the notices are current; the skill loader parses YAML; the repository's docs read clean. |
| `test/host/` | The built bundle and the extracted packed tarball run on the real OpenCode 2.6.7 host, over the real RPC door, with the trusted loader installing the private host authority provider before setup: the listing, a brokered read with a v2 grant identity and selection, cursor paging through the host cursor store, a preview and a commit with a valid grant and its refusals, a compatible dynamic-account package discovered with its version, account aliases and action id, a packed-broker preview and commit for its action and selected alias on the actual installation while the older strict reader visibly refuses only that dynamic-account package and still lists the matching installed packages, wrong-version and changed-between-preview-and-commit refusals with zero target dispatch, a declined ask, an approved commit and a replayed grant with zero, one and no additional synthetic provider effects, a target action with `effects` including `spend` that requires a structured preview bound and measured commit usage while an unpriced paid preview refuses, revoked and forged grants with no write effect, a spoofed acting principal, a stock host with no provider failing closed, the access ceiling, the grants boundary, the skills, and `rpc.catalog.changed` when a plugin is added. |
| `test/pack/` | The packed tarball installs with `opencode plugin add` and starts. |

The host tests lay the contract's three example packages, the Brass test target and the synthetic Slate dynamic-account target into a temporary `XDG_CACHE_HOME` and
start the embedded `@opencode/sdk` 2.6.7 host. They need no key, no account and no provider.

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
