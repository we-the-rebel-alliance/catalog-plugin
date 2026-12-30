# Catalogue

<!-- header:start -->
<!-- header:meta {"title":"Catalog Plugin","tagline_1":"One trusted door for apps to installed OpenCode plugins.","tagline_2":"Validated manifests, fenced source reads and host-signed commits.","strip":"`catalog.list` \u00b7 `broker_read` \u00b7 `broker_act` \u00b7 `broker_act_commit`","licence":"MIT","lang":"TypeScript","has_release":true} -->

<div align="center">

[![ci](https://github.com/we-the-rebel-alliance/catalog-plugin/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/we-the-rebel-alliance/catalog-plugin/actions/workflows/ci.yml)
[![docs](https://img.shields.io/badge/docs-mkdocs%20material-blue.svg)](https://we-the-rebel-alliance.github.io/catalog-plugin/)
[![release](https://img.shields.io/github/v/release/we-the-rebel-alliance/catalog-plugin?include_prereleases&label=release&logo=github)](https://github.com/we-the-rebel-alliance/catalog-plugin/releases)
[![licence](https://img.shields.io/badge/licence-MIT-yellow.svg)](LICENSE)
[![runtime](https://img.shields.io/badge/runtime-TypeScript-orange.svg)](#development)

</div>

```text
  ____      _        _               ____  _             _
 / ___|__ _| |_ __ _| | ___   __ _  |  _ \| |_   _  __ _(_)_ __
| |   / _` | __/ _` | |/ _ \ / _` | | |_) | | | | |/ _` | | '_ \
| |__| (_| | || (_| | | (_) | (_| | |  __/| | |_| | (_| | | | | |
 \____\__,_|\__\__,_|_|\___/ \__, | |_|   |_|\__,_|\__, |_|_| |_|
                             |___/                 |___/

   One trusted door for apps to installed OpenCode plugins.
   Validated manifests, fenced source reads and host-signed commits.
```

<div align="center">

**One trusted door for apps to installed OpenCode plugins. Validated manifests, fenced source reads and host-signed commits.**
`catalog.list` · `broker_read` · `broker_act` · `broker_act_commit`

[Docs](https://we-the-rebel-alliance.github.io/catalog-plugin/) · [Quickstart](#30-second-start) · [Contract](docs/reference/contract.md) · [Development](#development) · [Security](https://github.com/we-the-rebel-alliance/catalog-plugin/security/policy)

</div>

<!-- header:end -->

Catalogue is one trusted door for apps that cannot read the disk. It is an OpenCode plugin targeting the supported
host 2.6.7 on manifest wire version 2 of [plugin-contract](https://github.com/we-the-rebel-alliance/plugin-contract) that lists the plugins installed
beside OpenCode with their validated manifests and status, reads one plugin's source for a named consumer, and previews
and commits one plugin's action after the person has confirmed it. An app trusts one pinned RPC id instead of every plugin's
manifest.

Catalogue signs in to nothing, names no provider and makes no network call. Every target call runs in a session fenced by
the person's grant, and the target plugin's own `access` setting stays final. A refused read is a `BrokerAnswer` and
never falls through to an embedded read.

## What it does

- List every plugin installed beside OpenCode, with its validated manifest, its `sha256` hash and its own status.
- Read one plugin's source for a named consumer, through the contract's `read` module.
- Preview one plugin's action and see what it would do, without writing anything.
- Commit the previewed action with the target's plan id. A host with its own authority passes a signed grant, and `access: ask-changes` or a user OpenCode rule asks the person first.
- Follow `rpc.catalog.changed` when the installed set changes, then re-read the listing.

## Contract

- **For:** apps and agents that need another installed plugin's data or action, and must not read the disk or hold
  that plugin's credential. A person writes the grant; an app asks for one by its consumer name and can only narrow it.
- **Not for:** a plugin runtime, a provider connector or a grant verifier. OpenCode hosts and loads the plugins,
  [plugin-contract](https://github.com/we-the-rebel-alliance/plugin-contract) holds the protocol, the conformance suite
  and the fence, and each provider's plugin holds its own integration with its vendor's API or MCP server.
- **Publishes:** the tag `v0.0.9` and its GitHub Release, carrying the packed npm tarball of
  `@we-the-rebel-alliance/catalog-plugin`, the plugin-kit conformance report `conformance.json` and `SHA256SUMS`. The
  tag installs the committed `dist/index.js`, whose manifest is at `capabilities.version` 2 and pins presentation v1.
  Nothing is published to npm.
- **Consumes:** the contract kit `@we-the-rebel-alliance/plugin-contract` v0.8.3, at commit `cccf84a31421717b335bde9f7d06bf86e5a863ec` (`package-lock.json` resolves the same commit), and OpenCode's plugin API and SDK 2.6.7, pinned by version and `sha512`
  integrity. OpenCode 2.6.7 is the supported target with `tested` empty pending release qualification; other
  versions start and report themselves as untested, refusing only when a required API is missing. It reaches no
  vendor API and no MCP server.
- **Run by:** the OpenCode hosts that install it, a person's OpenCode and the host an app builds; not `deploy`.

### Connection display

Hosts can load `./package.json` and `./presentation.v1.json` from the installed package without starting the plugin.
Use `./icon.svg`, `./icon-128.png` or `./icon-256.png` for the plugin. Supply your own product name, logo and theme through
[the presentation API](https://github.com/we-the-rebel-alliance/plugin-contract/blob/v0.8.3/docs/reference/presentation.md).
This plugin declares no account flow, no provider sign-in and no connection setup; an account-free installation shows
it as ready without credentials.

## Highlights

- **One door, not every manifest.** An app asks for a plugin by its package, version and manifest hash, all read from
  `tools.catalog.list`.
- **The person's grant is the fence.** On stock OpenCode the grants are the person's own `options.grants`. A host that
  installs its own authority supplies the principal, grants, destination and cursor store instead, and `options.grants`
  is then not used. Nothing comes from permission rules, metadata or caller JSON. A request can never supply or widen a grant, drop a restriction,
  supply a principal, reuse a stale cursor or bypass the typed `$me` check. `broker_act_commit` is the one write: it runs
  at `access: all`, asks first at `ask-changes`, and is off at `read-only`; a user OpenCode rule and `effect: deny` always apply.
- **The target's rules stay final.** The target plugin's own `access` setting and its method rules apply on top of the
  catalogue's. A grant cannot turn on a disabled method or a source listed in that account's `disabledSources`.
- **Preview, then commit.** A preview writes nothing. Permissions are allowed by default under `access: all`; `ask-changes` asks first and `read-only` refuses the commit, while user OpenCode rules and `effect: deny` always apply. With a
  host authority installed, a target action whose declared effects include `spend` also needs a finite host spending ceiling, a structured USD
  preview bound within it and structured measured commit usage within the approved bound; absent or over-limit evidence
  refuses before paid dispatch, or is reported as uncertain without advice to retry.
- **No accounts, no credentials, no network.** The catalogue signs in to nothing and names no URL.
- **Nothing kept beyond a call.** No grant, plan or session survives the call that used it.
- **No local paths or secrets exposed.** The listing omits package directories, status answers keep their strict shape,
  and broker failures and listing problems are redacted before they leave the catalogue.

## 30-second start

`v0.0.9` is a release for OpenCode 2.6.7.

```sh
opencode plugin add github:we-the-rebel-alliance/catalog-plugin#v0.0.9
opencode
```

The default options need no configuration file. Brokered reads and actions need a grant in
`options.grants`: [Grant a consumer](docs/guides/grant-a-consumer.md) shows the fields and the refusals.

## Documentation

| Section | Pages |
|---|---|
| Getting started | [Installation](docs/getting-started/installation.md), [Quickstart](docs/getting-started/quickstart.md) |
| Guides | [Grant a consumer](docs/guides/grant-a-consumer.md), [Read a plugin](docs/guides/read-a-plugin.md), [Commit an action](docs/guides/commit-an-action.md), [Watch the installed set](docs/guides/watch-the-installed-set.md) |
| Reference | [Contract](docs/reference/contract.md), [Capabilities](docs/capabilities.md), [Configuration](docs/configuration.md), [Accounts](docs/accounts.md), [Errors](docs/reference/errors.md), [Automations](docs/automations.md) |
| Development | [Architecture](docs/development/architecture.md), [Security](docs/development/security.md), [Testing](docs/development/testing.md), [CI](docs/development/ci.md), [Release](docs/development/release.md) |

The site is published at <https://we-the-rebel-alliance.github.io/catalog-plugin/>.

## Capabilities

<!-- generated:capabilities -->
### Methods

| Method | Class | Accounts | Operations |
|---|---|---|---|
| `status` | read | none | none |
| `list` | read | none | none |
| `broker_read` | read | none | none |
| `broker_act` | read | none | none |
| `broker_act_commit` | write | none | none |

### Sources

| Source | Kind | Reads or output | Method | Category | Private | Operations | Cost |
|---|---|---|---|---|---|---|---|

### Actions

None.

### Bus events

`rpc.catalog.changed`
<!-- /generated:capabilities -->

## Errors

<!-- generated:errors -->
| Code | Meaning |
|---|---|
| `NEEDS_SIGN_IN` | the account is not signed in |
| `SCOPE_MISSING` | the call needs a scope the person has not confirmed |
| `ACCOUNT_REQUIRED` | the plugin serves several accounts and the call names none |
| `ACCOUNT_UNKNOWN` | the call names an alias the plugin does not serve |
| `ACCOUNT_MISMATCH` | the item belongs to another account |
| `CURSOR_INVALID` | the cursor is malformed, or belongs to another source, account or scope |
| `CURSOR_EXPIRED` | the provider no longer keeps the history the cursor names |
| `RATE_LIMITED` | the provider asked the plugin to slow down |
| `BUDGET_EXCEEDED` | the read would cost more than the person allows |
| `SOURCE_DISABLED` | the person turned this source or action off |
| `TOO_LARGE` | the answer is larger than the source's maxBytes |
| `INPUT_INVALID` | the input does not match the method's schema |
| `SOURCE_UNKNOWN` | the plugin declares no such source |
| `NOT_FOUND` | the requested item does not exist |
| `SCHEMA_VIOLATION` | an answer does not keep the contract's shape |
| `PERMISSION_DENIED` | the person's grant does not cover the call, or the person declined the change |
| `PLAN_INVALID` | the plan is missing, or belongs to another method |
| `PLAN_USED` | the plan is already in flight or failed after starting |
| `GRANT_INVALID` | the action grant did not verify, or was already spent |
| `HOST_UNTESTED` | OpenCode is outside the plugin's tested range |
| `OPTIONS_INVALID` | the plugin's options do not match their schema |
| `UNAVAILABLE` | the provider could not be reached |
<!-- /generated:errors -->

## Development

You need Node 24. Run the whole gate, exactly as CI runs it:

```sh
npm ci --ignore-scripts
npm run check
```

The docs site builds with Python 3:

```sh
python3 -m venv /tmp/catalog-docs
/tmp/catalog-docs/bin/pip install -r docs/requirements.txt
/tmp/catalog-docs/bin/mkdocs build --strict --site-dir /tmp/catalog-site
```

The virtual environment and the built site live outside the repository, so `plugin-kit check` reads only the files this
repository commits.

`npm run check` runs the lint gate, typechecks, bundles `dist/index.js`, fails when the committed bundle differs from
the fresh build, runs the unit and host tests and the pack test, then runs `plugin-kit check` and
`plugin-kit docs --check`. See [CONTRIBUTING.md](CONTRIBUTING.md) and [Testing](docs/development/testing.md).

## Release

A release is an annotated tag `v<version>` on a `master` commit whose `ci` check passed.
The release workflow checks that the tag is on `master` and names the committed version, writes bare-filename
`SHA256SUMS` over the tarball and the conformance report, and creates a non-draft GitHub Release. Nothing is published
to npm, and only the owner pushes the tag. See [Release](docs/development/release.md).

## Licence

MIT. See [LICENSE](LICENSE).
