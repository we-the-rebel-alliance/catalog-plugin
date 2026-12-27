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

- Each file holds `name`, `version`, `source` (the repository and ref it came from) and the package's own
  `capabilities`, byte for byte.
- They are test data only: never imported by `src/`, never bundled into `dist/`, and never published, because
  `package.json` `files` excludes `test/`.
- Keep them as v1 evidence. The v2 examples and their categories live in `test/fixtures/contract-examples/` and are
  checked alongside these refusal cases.
