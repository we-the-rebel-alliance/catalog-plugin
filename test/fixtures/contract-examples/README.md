# Contract examples (test data)

These three directories are the `examples/integration`, `examples/tools` and `examples/mcp` packages of
[plugin-contract](https://github.com/we-the-rebel-alliance/plugin-contract) at release `v0.0.0-beta`
(`06404083bb6a9f201e05c95410afefcbee0ca570`), copied verbatim for the host tests.

`examples/mcp` is the Trellis package, and it is here because its events source declares `category: chat`: the one
declaration the catalogue has to carry through unchanged, proved on the real host.

They exist for one reason: the catalog's host tests install real package plugins into a temporary OpenCode cache and
prove `catalog.list`, `broker_read` and `rpc.catalog.changed` against them. The installed `plugin-contract` devDependency
ships only `dist`, `bin`, `LICENSE` and `README.md` (its `files` field), so the examples are not available from
`node_modules`; copying them here keeps the tests offline and deterministic.

- They are never imported by `src/`, never bundled into `dist/`, and never published (`files` excludes `test/`).
- They import `../../dist/<module>.js`, exactly as they do in the contract's own repository. The test harness lays the
  installed contract's `dist` beside each temporary generation so those imports resolve.
- They arrive with no local change: the v0.8.0 examples carry the `since` window in their own cursor, so a page boundary
  keeps the filter that shaped the first page, and the boundary test reads the contract's own code.
- When the contract pin moves, copy the same three directories from the new commit.

The Brass test target in `../brass-plugin/` is this repository's own: the contract's examples have no action, so the
action-broker tests need a target with a preview, a commit and the host-signed grant verified by its own register.
