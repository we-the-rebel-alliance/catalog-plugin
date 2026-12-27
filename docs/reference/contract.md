# Contract

Catalogue is the one trusted door for apps that cannot read the disk. This page states its contract in full: what it is
for, what it is not for, what it publishes, what it consumes and who runs it. The
[README](https://github.com/we-the-rebel-alliance/catalog-plugin#readme) states the same in brief.

## For

Apps and agents that need another installed plugin's data or action, and must not read the disk or hold that plugin's
credential. A person writes the grant: one consumer, one source or action, one account, the confirmed scope and the
installed manifest hash. An app asks for one by its consumer name and can only narrow it; it can never supply or widen
one.

## Not for

Catalogue is not a plugin runtime, a provider connector or a grant verifier. It does not load or install plugins, reach a
vendor's API or MCP server, hold a credential, verify a grant or spend a plan on the target's behalf.

[OpenCode](https://github.com/sst/opencode) hosts and loads the plugins and supplies the session, RPC and tool surfaces.
[plugin-contract](https://github.com/we-the-rebel-alliance/plugin-contract) holds the protocol, the conformance suite
and the fence that binds a call to the grant. Each provider's plugin holds its own integration with its vendor's API or
MCP server.

## Publishes

An annotated tag `v<version>` on a green commit of `master` starts `.github/workflows/release.yml`, which creates the
GitHub Release. The Release carries three files:

| File | What it is |
|---|---|
| the packed tarball of `@we-the-rebel-alliance/catalog-plugin` | the package at the tag's version, with its committed `dist/index.js`, skills and assets |
| `conformance.json` | the plugin-kit conformance report, in the kit's JSON |
| `SHA256SUMS` | the SHA-256 digest of the tarball and the report |

A consumer pins the tag, `github:we-the-rebel-alliance/catalog-plugin#v0.0.0-beta.2`, and installs it with
`opencode plugin add`. The tag runs with no build and no runtime dependency. Its manifest is at `capabilities.version`
2 with presentation v1, under the RPC id `catalog`, the tool namespace `catalog` and the bus event
`rpc.catalog.changed`. Nothing is published to npm.

## Consumes

| What | Pin |
|---|---|
| [plugin-contract](https://github.com/we-the-rebel-alliance/plugin-contract) v0.0.0-beta.3 | the v2 beta interface pinned in `package.json` and `package-lock.json` |
| OpenCode's plugin API and SDK 2.6.7 | the version and `sha512` integrity in `package-lock.json`; the supported host is exactly 2.6.7 and `tested` is empty pending stock binary evidence |

It reaches no vendor API and no MCP server, and it names no provider endpoint.

## Run by

The OpenCode hosts that install it: a person's own OpenCode and the host an app builds. `deploy` does not run it,
because it is installed by the host that wants it, not deployed as a service.

## Plugin artwork

The four tiles in `assets/icon.svg` identify the Catalogue plugin.
The original artwork and its 128 and 256 pixel PNGs ship under the repository's MIT licence.
Hosts can resolve these files through `presentation.v1.json` as plugin artwork.
