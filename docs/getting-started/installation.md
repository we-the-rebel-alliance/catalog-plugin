# Installation

## What you need

- OpenCode 2.6.7. The plugin starts on another release that has the APIs it needs, and status reports it as untested.
  The manifest leaves `tested` empty pending stock binary evidence.
- At least one other plugin installed beside OpenCode, if you want to read or act on a target.

There is nothing else to install: the tag carries its committed `dist/index.js`, and the contract's modules and the YAML
parser are bundled into it. A Git install needs no build step and no runtime dependency.

## Install the release

```sh
opencode plugin add github:we-the-rebel-alliance/catalog-plugin#v0.0.0-beta.4
```

The same spec in `opencode.json`:

```json
{
  "plugins": [
    { "package": "github:we-the-rebel-alliance/catalog-plugin#v0.0.0-beta.4", "options": { "access": "all" } }
  ]
}
```

Pin the tag. A Git install does not update by itself, and a release is a fixed tag.

## Check that it started

Start OpenCode and ask the session to list the installed plugins with `catalog`. The agent calls
`tools.catalog.list`, and the answer names every installed package with its manifest hash and its own status. The
plugin's own `status` method also reports its version, the OpenCode 2.6.7 host, and the agents that still lack the
generated access rules. The catalogue is account-free, so status is ready without a provider sign-in or credential.

A plugin whose `status` is `ok: false` failed on its own; the listing is still valid, and its `nextStep` names what to
do for that plugin.

## The host gate

`assertHost` runs first and refuses a host that lacks an API the plugin needs. The plugin starts on any release that has the APIs it needs; status reports a release other than 2.6.7 as untested.
`allowUntestedHost` changes nothing.

## Next

- [Quickstart](quickstart.md): list, read and commit in one session.
- [Grant a consumer](../guides/grant-a-consumer.md): the consent a read or a commit needs.
- [Configuration](../configuration.md): every option.
