# Vendor manifests (test data)

Released plugin manifests, copied from the packages that publish them, for the source `category` tests in
`test/host/category.test.ts`.

They exist for one reason. `plugin-contract` v0.8.0 added an optional `category` to a source (§7, #199), and its
manifest schema is strict, so a contract older than v0.8.0 refuses the key and `catalog.list` drops every source that
declares one. A hand-written fixture could not prove that: it might pass while the plugin a person actually installs
still fails. Each file here is the `capabilities` object of a real released package, recorded with the repository and
ref it was copied from, so the test reads the shape a host really installs.

| File | Package | From |
|---|---|---|
| `gws-plugin-0.0.8.json` | `@we-the-rebel-alliance/gws-plugin` 0.0.8 | `gws-plugin` tag `v0.0.8` |
| `slack-plugin-0.0.9.json` | `@we-the-rebel-alliance/slack-plugin` 0.0.9 | `slack-plugin` `master` |
| `artifacts-plugin-0.1.8.json` | `@we-the-rebel-alliance/artifacts-plugin` 0.1.8 | `artifacts-plugin` `master` |

- Each file holds `name`, `version`, `source` (the repository and ref it came from) and the package's own
  `capabilities`, byte for byte.
- They are test data only: never imported by `src/`, never bundled into `dist/`, and never published, because
  `package.json` `files` excludes `test/`.
- To move one, copy the package's `capabilities` from the new release and update `version` and `source.ref` with it.
  `test/host/category.test.ts` writes the categories it expects, so a fixture replaced with a manifest that dropped its
  categories fails instead of agreeing with itself.
