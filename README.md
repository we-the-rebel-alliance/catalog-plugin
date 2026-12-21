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

Catalogue is one trusted door for apps that cannot read the disk. It is an OpenCode plugin on
[plugin-contract](https://github.com/we-the-rebel-alliance/plugin-contract) v0 that lists the plugins installed beside
OpenCode with their validated manifests and status, reads one plugin's source for a named consumer, and previews and
commits one plugin's action under the host-signed grant. An app trusts one pinned RPC id instead of every plugin's
manifest.

Catalogue signs in to nothing, names no provider and makes no network call. Every target call runs in a session fenced by
the person's grant, and the target plugin's own `access` setting stays final.

## What it does

- List every plugin installed beside OpenCode, with its validated manifest, its `sha256` hash and its own status.
- Read one plugin's source for a named consumer, through the contract's `read` module.
- Preview one plugin's action and see what it would do, without writing anything.
- Commit the previewed action with the target's plan id and the host-signed grant, once the person has confirmed.
- Follow `rpc.catalog.changed` when the installed set changes, then re-read the listing.

## Contract

- **For:** apps and agents that need another installed plugin's data or action, and must not read the disk or hold
  that plugin's credential. A person writes the grant; an app asks for one by its consumer name and can only narrow it.
- **Not for:** a plugin runtime, a provider connector or a grant verifier. OpenCode hosts and loads the plugins,
  [plugin-contract](https://github.com/we-the-rebel-alliance/plugin-contract) holds the protocol, the conformance suite
  and the fence, and each provider's plugin holds its own integration with its vendor's API or MCP server.
- **Publishes:** the tag `v<version>` and its GitHub Release, carrying the packed npm tarball of
  `@we-the-rebel-alliance/catalog-plugin`, the plugin-kit conformance report `conformance.json` and `SHA256SUMS`. The
  tag installs the committed `dist/index.js`, whose manifest is at `capabilities.version` 1 on plugin-contract v0.
  Nothing is published to npm.
- **Consumes:** plugin-contract at `v0.0.0-beta`, pinned in `package.json` by tag and in `package-lock.json` by commit
  `06404083bb6a9f201e05c95410afefcbee0ca570`, and OpenCode's plugin API and SDK 2.5.1, pinned by version and `sha512`
  integrity. It reaches no vendor API and no MCP server.
- **Run by:** the OpenCode hosts that install it, a person's OpenCode and the host an app builds; not `deploy`.

### Connection display

Hosts can load `./package.json` and `./presentation.v1.json` from the installed package without starting the plugin.
Use `./icon.svg`, `./icon-128.png` or `./icon-256.png` for the plugin. Supply your own product name, logo and theme through
[the presentation API](https://github.com/we-the-rebel-alliance/plugin-contract/blob/v0.0.0-beta/docs/reference/presentation.md).
This plugin declares no separate account flow. Check service and local prerequisites before showing it as ready.

## Highlights

- **One door, not every manifest.** An app asks for a plugin by its package, version and manifest hash, all read from
  `catalog.list`.
- **The person's grant is the fence.** Catalogue looks the consumer's grant up itself; a request can never supply or widen
  one.
- **The target's rules stay final.** The target plugin's own `access` setting and its method rules apply on top of the
  catalogue's, so a method the target turned off is refused even in a fenced read or an ask.
- **Preview, then commit.** A preview writes nothing, and the commit carries the grant signed for exactly that plan.
- **No accounts, no credentials, no network.** The catalogue signs in to nothing and names no URL.
- **Nothing kept beyond a call.** No grant, plan or session survives the call that used it.

## 30-second start

```sh
# Install the published tag, then start OpenCode and ask the session: "List the installed plugins with catalog."
opencode plugin add github:we-the-rebel-alliance/catalog-plugin#v0.0.8
opencode
```

The default options need no configuration file. To read or act on a target plugin, add a grant for the consumer, as
[Grant a consumer](docs/guides/grant-a-consumer.md) shows.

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

| Source | Kind | Reads or output | Method | Cost |
|---|---|---|---|---|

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

`npm run check` runs the lint gate, typechecks, bundles the committed `dist/index.js`, runs the unit and host tests and
the pack test, then runs `plugin-kit check` and `plugin-kit docs --check`. See [CONTRIBUTING.md](CONTRIBUTING.md) and
[Testing](docs/development/testing.md).

## Release

A release is a tag `v<version>` on a master commit whose `ci` check passed. The release workflow checks that the tag is
on `master` and names the committed version, writes bare-filename `SHA256SUMS` over the tarball and the conformance
report, and creates a non-draft GitHub Release. Nothing is published to npm, and only the owner pushes the tag. See
[Release](docs/development/release.md).

## Licence

MIT. See [LICENSE](LICENSE).
