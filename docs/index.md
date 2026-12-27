# Catalogue

One trusted door for apps that cannot read the disk.

Catalogue is an OpenCode plugin on [plugin-contract](https://github.com/we-the-rebel-alliance/plugin-contract) v0.0.0-beta.3. It
lists the plugins installed beside OpenCode with their validated manifests and status, brokers an app's read of one
plugin's source, and previews and commits one plugin's action under the host-signed grant. An app trusts one pinned RPC
id instead of every installed plugin's manifest.

It signs in to nothing, names no provider and makes no network call. Every target call runs in a session fenced by the
person's grant, and the target plugin's own `access` setting stays final. Brokered reads and actions need
a grant: on stock OpenCode an entry in `options.grants`, or one from a host that installs its own authority.

## For whom

Apps and agents that need another installed plugin's data or action but must not read the disk or hold that plugin's
credential. A person writes the grants; an app asks for one by its consumer name and can only narrow it.

## Where to start

| I want to | Read |
|---|---|
| Install it and list the installed plugins | [Installation](getting-started/installation.md), [Quickstart](getting-started/quickstart.md) |
| Let an app read another plugin | [Grant a consumer](guides/grant-a-consumer.md), [Read a plugin](guides/read-a-plugin.md) |
| Let an app change something through another plugin | [Commit an action](guides/commit-an-action.md) |
| Follow the installed set | [Watch the installed set](guides/watch-the-installed-set.md) |
| Look up a method, an option or an error | [Capabilities](capabilities.md), [Configuration](configuration.md), [Errors](reference/errors.md) |
| Build or release it | [Architecture](development/architecture.md), [Testing](development/testing.md), [Release](development/release.md) |
