# Installation

## What you need

- OpenCode 2.4.5. The tested range is `>=2.4.1 <2.5.0`; another release refuses to start the plugin with
  `HOST_UNTESTED`, unless you set `allowUntestedHost`.
- At least one other plugin installed beside OpenCode, if you want to read or act on a target.

There is nothing else to install: the tag carries its committed `dist/index.js`, and the contract's modules and the YAML
parser are bundled into it. A Git install needs no build step and no runtime dependency.

## Install the release

```sh
opencode plugin add github:we-the-rebel-alliance/catalog-plugin#v0.0.4
```

The same spec in `opencode.json`:

```json
{
  "plugins": [
    { "package": "github:we-the-rebel-alliance/catalog-plugin#v0.0.4", "options": { "access": "all" } }
  ]
}
```

Pin the tag. A Git install does not update by itself, and a release is a fixed tag.

## Check that it started

Start OpenCode and ask the session to list the installed plugins with `catalog`. The agent calls `catalog_list`, and
the answer names every installed package with its manifest hash and its own status. The plugin's own `status` method
also reports its version, the OpenCode release and range, and the agents that still lack the generated access rules.

A plugin whose `status` is `ok: false` failed on its own; the listing is still valid, and its `code` and `message` name
the fault and its next step.

## The host gate

`assertHost` runs first and refuses an OpenCode release outside `>=2.4.1 <2.5.0` with `HOST_UNTESTED`, unless
`allowUntestedHost` is true. That option starts the plugin, and it does not make the release tested; `status` still
reports the release it runs on. Leave it `false` outside a test.

## Next

- [Quickstart](quickstart.md): list, read and commit in one session.
- [Grant a consumer](../guides/grant-a-consumer.md): the consent a read or a commit needs.
- [Configuration](../configuration.md): every option.
