# CI

Every job runs on the organisation's own runners. This repository is public, so its jobs use `boxd-public`. Every action
is pinned by commit, and every checkout sets `persist-credentials: false`.

## `ci.yml`

One required check, named exactly `ci`. It is an aggregate: it runs even when a job it needs failed or was cancelled,
and it fails unless every job succeeded. A skipped job therefore never passes the required check.

| Job | Runner | What it runs |
|---|---|---|
| `check` | `boxd-public` | `npm ci --ignore-scripts`, typecheck, bundle and the committed-bundle diff, `npm test`, the pack test with the OpenCode 2.4.1 CLI, `plugin-kit check` and `plugin-kit docs --check`. |
| `docs` | `boxd-public` | A Python virtual environment from `docs/requirements.txt`, then `mkdocs build --strict`. |
| `ci` | `boxd-public` | The aggregate: `if: always()`, `needs: [check, docs]`, and one step that fails unless both results are `success`. |

`check` and `docs` run in parallel. The workflow runs on every pull request and on a push to `master`. A pull request
from a fork waits for approval before its jobs run.

## `docs.yml`

A push to `master` builds the site and publishes it to GitHub Pages:

1. `mkdocs build --strict` with the pinned requirements.
2. `actions/configure-pages`, then the site is uploaded as the Pages artefact.
3. The `deploy` job publishes it, with `pages: write` and `id-token: write`.

The job runs on `boxd-public` too. The `deploy` job carries `if: github.event_name == 'push' && github.ref == 'refs/heads/master'`, so a manual run from another branch builds the site and stops. Publishing needs Pages turned on for the repository, which is the master's setting.

## `release.yml`

A tag `v*` runs the whole gate, checks that the tag names `package.json`'s version, packs the tarball, the conformance
report and `SHA256SUMS`, and creates the GitHub Release. See [Release](release.md).

## Run it locally

```sh
npm ci --ignore-scripts
npm run check
python3 -m venv /tmp/catalog-docs
/tmp/catalog-docs/bin/pip install -r docs/requirements.txt
/tmp/catalog-docs/bin/mkdocs build --strict --site-dir /tmp/catalog-site
```

The pack test needs `opencode` 2.4.1 on `PATH`; [Testing](testing.md) shows the install command CI uses.
