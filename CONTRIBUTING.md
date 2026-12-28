# Contributing

This repository is an OpenCode plugin on [plugin-contract](https://github.com/we-the-rebel-alliance/plugin-contract) v0.0.0-beta.6.
The contract is [docs/reference/contract.md](https://github.com/we-the-rebel-alliance/plugin-contract/blob/master/docs/reference/contract.md),
the bar for every plugin repository is
[docs/reference/plugin-standard.md](https://github.com/we-the-rebel-alliance/plugin-contract/blob/master/docs/reference/plugin-standard.md),
and [AGENTS.md](AGENTS.md) is the working guide.

## Set up and check

You need Node 24.

```sh
npm ci --ignore-scripts
npm run check
```

`npm run check` runs the whole gate:

| Step | What it proves |
|---|---|
| `npm run lint` | biome's recommended rules pass |
| `npm run typecheck` | the sources and tests typecheck under strict settings |
| `npm run bundle` | the committed `dist/index.js` is bundled from `src/index.ts` with esbuild |
| `git diff --exit-code dist/` | the committed bundle matches a fresh build |
| `npm test` | the presentation check, unit tests and real-host tests pass |
| `npm run test:pack` | the packed tarball installs with `opencode plugin add` and starts |
| `plugin-kit check` | conformance T0 and T1, the doc file set, the forbidden patterns and no bundled kit |
| `plugin-kit docs --check` | every generated doc section matches the manifest |

CI calls the organisation's reusable plugin workflow, whose `check` job runs the same steps and fails when the
committed `dist/` differs from a fresh `npm run bundle`. The required check is the top-level `ci` job, which aggregates
that call.

The host tests install the contract's three v2 example packages and the Brass test target into a temporary
`XDG_CACHE_HOME` and start the embedded `@opencode/sdk` 2.6.7 host. They need no network and no account.

## The contract pin

`package.json` pins the contract to the v2 beta interface,
`git+https://github.com/we-the-rebel-alliance/plugin-contract.git#v0.0.0-beta.6`. Never copy a contract module into this repository.

The committed `package-lock.json` records the contract's repository over `git+https`, so a fresh `npm ci` needs no SSH
key.

## Pull requests

One change per pull request, based on `master`, with a conventional commit (`feat:`, `fix:`, `docs:`, `chore:`). The
pull request says what changed and why, the contract section it implements, and the exact `npm run check` result.

A new method starts in `package.json` `capabilities`, then its handler in `src/handlers/`, then its tests, then
`npx plugin-kit docs`, then `npx plugin-kit check`. Every capability has tests, including its negative cases.

## Fixtures

`fixtures/conformance.json` is the plugin's evidence to the conformance kit. The catalogue has no accounts and no
provider, so its recording is its declaration: the status answer, the one bus event, the namespace line, and one valid
non-read input for the RPC confirmation. `npm run fixtures` rebuilds it from the manifest; `test/unit/fixture.test.ts`
replays it so it cannot drift.

The three directories under `test/fixtures/contract-examples/` are the contract's own example plugins, copied verbatim
from the contract at the pinned commit and used only as host-test packages. They are never bundled or published, and
`plugin-kit check` does not read them as this plugin's docs.

## Releases

Releases are tags, not npm packages. A release is prepared in one pull request,
`chore(release): prepare vX.Y.Z`: the version in `package.json` and `package-lock.json`, the `CHANGELOG.md` section, and
`npx plugin-kit docs` if the manifest changed. An annotated tag `v<version>` on a green commit of `master` starts
`release.yml`, which checks the tag and the committed bundle, then creates the GitHub release with the packed tarball,
the conformance report and `SHA256SUMS`.
