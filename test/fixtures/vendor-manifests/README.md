# Vendor manifests (test data)

Released v1 plugin manifests, copied from the packages that publish them, for the version-boundary tests in
`test/host/category.test.ts`.

They exist for one reason: a real released v1 package must be refused by the v2 reader with a version problem, never
coerced or read as v2. Each file here is the `capabilities` object of a real released package, recorded with the
repository and ref it was copied from, so the test reads the shape a host really installs on the old line.

| File | Package | From |
|---|---|---|
| `gws-plugin-0.0.8.json` | `@we-the-rebel-alliance/gws-plugin` 0.0.8 | `gws-plugin` tag `v0.0.8` |
| `slack-plugin-0.0.9.json` | `@we-the-rebel-alliance/slack-plugin` 0.0.9 | `slack-plugin` `master` |
| `artifacts-plugin-0.1.8.json` | `@we-the-rebel-alliance/artifacts-plugin` 0.1.8 | `artifacts-plugin` `master` |
| `gws-plugin-0.1.3.json` | `@we-the-rebel-alliance/gws-plugin` 0.1.3 | `gws-plugin` commit `9b437250b4f19ce241e2d1740ad18ee57011e72d` |

`gws-plugin-0.1.3.json` is a v2 declaration carrying `accounts.dynamicProfile`. The current contract reader accepts it;
the older strict reader pinned as `plugin-contract-older-reader` (contract `0.0.0-beta.10`, commit
`6c48f63f9b427b3c12ce24d6d0b32621a3e65b31`) refuses the unknown key. The category test runs both readers' manifest
validation over the fixture, and the packed host test runs both `listInstalledPlugins` readers over the actual host
context with the dynamic-account package installed, making the mixed-version boundary visible.

- Each file holds `name`, `version`, `source` (the repository and ref it came from) and the package's own
  `capabilities`, byte for byte.
- They are test data only: never imported by `src/`, never bundled into `dist/`, and never published, because
  `package.json` `files` excludes `test/`.
- Keep them as v1 evidence. The v2 examples and their categories live in `test/fixtures/contract-examples/` and are
  checked alongside these refusal cases.
