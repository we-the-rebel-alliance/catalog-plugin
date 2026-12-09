# Testing

The tests use Node 24's own runner and need no account and no network.

## The commands

```sh
npm ci --ignore-scripts
npm test
```

`npm test` runs the unit tests and the host tests. The pack test needs the OpenCode 2.4.5 CLI on `PATH`:

```sh
npm install --prefix "$RUNNER_TEMP/opencode-cli" --no-save @opencode/cli@2.4.5
export PATH="$RUNNER_TEMP/opencode-cli/node_modules/.bin:$PATH"
npm run test:pack
```

The whole gate, as CI runs it:

```sh
npm run check
```

That typechecks, bundles `dist/index.js`, fails when the committed bundle differs from a fresh one, runs every test,
then runs `plugin-kit check` and `plugin-kit docs --check`.

## What proves what

| Suite | Proves |
|---|---|
| `test/unit/` | The manifest, the package and the handler table name the same methods; the two wire requests and the relayed status shape; a failure keeps its contract code; the fixture replays; the notices are current; the skill loader parses YAML; the lockfile resolves past its advisory; one version runs through every install line and the changelog; the brand guard finds a planted name; the template baseline holds; the repository's docs read clean. |
| `test/host/` | The built bundle runs on the real OpenCode 2.4.5 host, over the real RPC door: the listing, a brokered read with and without a consumer, a preview and a commit with a valid grant and its refusals, the access ceiling, the grants boundary, the skills, and `rpc.catalog.changed` when a plugin is added. |
| `test/pack/` | The packed tarball installs with `opencode plugin add` and starts. |

The host tests lay the contract's two example packages and the Brass test target into a temporary `XDG_CACHE_HOME` and
start the embedded `@opencode/sdk` 2.4.5 host. They need no key, no account and no provider.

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
