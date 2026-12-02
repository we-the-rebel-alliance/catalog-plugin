# CI

Every job runs on the organisation's own runners. This repository is public, so its jobs use `boxd-public`. The
workflows are thin callers of the organisation's reusable workflows in
[`we-the-rebel-alliance/.github`](https://github.com/we-the-rebel-alliance/.github), each pinned to the commit this
repository reviewed. They run the same steps locally: `npm ci --ignore-scripts && npm run check`.

## `ci.yml`

One call to `reusable-plugin-ci.yml`, and the one check the branch rule requires. The called workflow runs the code gate,
the docs build, actionlint over every workflow, and the OpenCode install smoke test:

| Called job | What it runs |
|---|---|
| `check` | `npm ci --ignore-scripts`, lint, typecheck, the bundle and the committed-bundle diff, `npm test`, `plugin-kit check` and `plugin-kit docs --check`. |
| `docs` | A Python virtual environment from `docs/requirements.txt`, then `mkdocs build --strict`. |
| `actionlint` | actionlint 1.7.12 over every workflow, with the organisation's runner labels. |
| `install` | Installs the pushed commit with OpenCode 2.4.1 in an isolated `HOME`. |

The calling job is `plugin`, never `ci`: a called workflow reports its checks as `<caller> / <callee>` (`plugin / check`,
`plugin / ci`). The top-level `ci` job is the check the organisation's ruleset requires. It runs even when the called
workflow failed or was cancelled, and fails unless it succeeded.

The workflow runs on every pull request, on a push to `master` and in the merge queue. A pull request from a fork waits
for approval before its jobs run.

## `docs.yml`

A push to `master`, or a manual run, calls `reusable-docs-publish.yml`:

1. `mkdocs build --strict` with the pinned requirements.
2. `actions/configure-pages`, then the site is uploaded as the Pages artefact.
3. The deploy job publishes it, with `pages: write` and `id-token: write`.

The calling job grants those two permissions and names `boxd-public`. The deploy job inside the reusable workflow
carries the push-to-master condition, so a manual run from another branch builds the site and stops. Publishing needs
Pages turned on for the repository, which is the master's setting.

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

The pack test needs `opencode` 2.4.1 on `PATH`; [Testing](testing.md) shows the install command CI uses.
