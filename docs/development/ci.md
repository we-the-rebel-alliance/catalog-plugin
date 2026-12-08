# CI

Every job runs on the organisation's own runners. This repository is public, so its jobs use `boxd-public`. The CI and
release workflows are thin callers of the organisation's reusable workflows in
[`we-the-rebel-alliance/.github`](https://github.com/we-the-rebel-alliance/.github), each pinned to the commit this
repository reviewed. The site build and the jobs that publish it are written here, because the organisation's
repository check reads the deploy job's own condition. They run the same steps locally:
`npm ci --ignore-scripts && npm run check`.

## `ci.yml`

One call to `reusable-plugin-ci.yml`, two local jobs and the one check the branch rule requires.

| Job | What it runs |
|---|---|
| `plugin` | Calls `reusable-plugin-ci.yml`. Its `check` job runs `npm ci --ignore-scripts`, lint, typecheck, the bundle and the committed-bundle diff, `npm test`, `plugin-kit check` and `plugin-kit docs --check`; its `docs` job builds the site; its `actionlint` job lints every workflow; its `install` job installs the pushed commit with OpenCode 2.4.5 in an isolated `HOME`. |
| `docs` | A Python virtual environment from `docs/requirements.txt`, `mkdocs build --strict`, then proves the built site carries the four OpenMono faces and `OFL.txt`, sets `--md-code-font: "OpenMono"`, and names no font host. |
| `brand` | `node scripts/brand-guard.ts`: no runtime file names a product brand outside its empty allowlist. |
| `ci` | The required aggregate. It runs with `if: always()` and fails unless `plugin`, `docs` and `brand` all succeeded. |

The calling job is `plugin`, never `ci`: a called workflow reports its checks as `<caller> / <callee>` (`plugin / check`,
`plugin / ci`). The top-level `ci` job is the check the organisation's ruleset requires, and it needs every other job in
this workflow.

The workflow runs on every pull request, on a push to `master` and in the merge queue. A pull request from a fork waits
for approval before its jobs run.

## `docs.yml`

A push to `master`, or a manual run, builds the site and publishes it:

1. `mkdocs build --strict` with the pinned requirements.
2. `actions/configure-pages`, then the site is uploaded as the Pages artefact.
3. The deploy job publishes it, with `pages: write` and `id-token: write`.

The deploy job carries `if: github.event_name == 'push' && github.ref == 'refs/heads/master'`, so a manual run from
another branch builds the site and stops. Publishing needs Pages turned on for the repository, which is the master's
setting.

The workflow holds the `pages` concurrency group with `cancel-in-progress: false`, so one deploy runs at a time and a
queued one waits rather than cancelling the run in flight. It sets `NODE_EXTRA_CA_CERTS` to the runner's CA bundle,
because the `boxd-public` runner intercepts TLS and the Pages actions are Node actions.

## `release.yml`

A tag `v*` calls `reusable-plugin-release.yml` with `contents: write`. It checks that the tag is on the default branch
and names `package.json`'s version, writes `conformance.json` from `plugin-kit check --json`, packs the tarball from the
committed `dist/`, writes bare-filename `SHA256SUMS`, checks the files against it, and creates a non-draft GitHub
Release. It never publishes to npm. See [Release](release.md).

## Run it locally

```sh
npm ci --ignore-scripts
npm run check
python3 -m venv /tmp/catalog-docs
/tmp/catalog-docs/bin/pip install -r docs/requirements.txt
/tmp/catalog-docs/bin/mkdocs build --strict --site-dir /tmp/catalog-site
```

The pack test needs `opencode` 2.4.5 on `PATH`; [Testing](testing.md) shows the install command CI uses.
