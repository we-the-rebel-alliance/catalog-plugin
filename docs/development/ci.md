# CI

Every job runs on the organisation's own runners. This repository is public, so its jobs use `boxd-public`. The CI,
docs and release workflows are thin callers of the organisation's reusable workflows in
[`we-the-rebel-alliance/.github`](https://github.com/we-the-rebel-alliance/.github); the CI and docs workflows follow
its reviewed `master`, and the release workflow is pinned to the commit this repository reviewed. The plugin caller
passes OpenCode 2.6.7. They run the same steps locally: `npm ci --ignore-scripts && npm run check`.

## `ci.yml`

Four calls to the organisation's reusable workflows, the repository's own `brand` job and the one check the branch
rule requires.

| Job | What it runs |
|---|---|
| `plugin` | Calls `reusable-plugin-ci.yml` with `install: true` and `opencode-version: "2.6.7"`. Its `check` job runs `npm ci --ignore-scripts`, lint, typecheck, the bundle and the committed-bundle diff, `npm test`, `npm run test:pack`, `plugin-kit check` and `plugin-kit docs --check`; its `docs` job builds the site; its `actionlint` job lints every workflow; its `install` job installs the pushed commit with OpenCode 2.6.7 in an isolated `HOME`. |
| `docs` | Calls `reusable-docs.yml`: a Python virtual environment from `docs/requirements.txt`, `mkdocs build --strict`, then proves the built site carries the four OpenMono faces and `OFL.txt` and names no font host. |
| `actionlint` | Calls `reusable-actionlint.yml`: every workflow, with the organisation's runner labels. |
| `repo-check` | Calls `reusable-repository-check.yml` with `kind: plugin`: the organisation's repository standards. |
| `brand` | `node scripts/brand-guard.ts`: no runtime file names a product brand outside its empty allowlist. |
| `ci` | The required aggregate. It runs with `if: always()` and fails unless `plugin`, `docs`, `actionlint`, `repo-check` and `brand` all succeeded. |

The calling job is `plugin`, never `ci`: a called workflow reports its checks as `<caller> / <callee>` (`plugin / check`,
`plugin / ci`). The top-level `ci` job is the check the organisation's ruleset requires, and it needs every other job in
this workflow.

The workflow runs on every pull request, on a push to `master` and in the merge queue. A pull request from a fork waits
for approval before its jobs run.

## `docs.yml`

A push to `master`, or a manual run, calls `reusable-docs-publish.yml` with `runner: boxd-public` and the `pages` and
`id-token` scopes. The called workflow builds the site with `mkdocs build --strict`, uploads it as the Pages artefact and
publishes it from a push to `master` only, so a manual run from another branch builds the site and stops.

The called workflow holds the `pages` concurrency group with `cancel-in-progress: false`, so one deploy runs at a time
and a queued one waits rather than cancelling the run in flight. The caller holds no group of its own: two workflows that
hold the same group cancel each other as a deadlock. Publishing needs Pages turned on for the repository, which is the
master's setting.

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

The pack test needs `opencode` 2.6.7 on `PATH`; [Testing](testing.md) shows the install command CI uses. The
organisation's repository check runs locally too: `python3 scripts/repo-check --local --root . --kind plugin`, from a
checkout of `we-the-rebel-alliance/.github`.
