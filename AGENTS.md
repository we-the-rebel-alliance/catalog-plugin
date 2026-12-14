# AGENTS.md: Catalogue plugin (`catalog`)

For agents working in this repository. Read it fully before changing anything. The plugin follows
[the plugin standard](https://github.com/we-the-rebel-alliance/plugin-contract/blob/master/docs/reference/plugin-standard.md) and
[the contract](https://github.com/we-the-rebel-alliance/plugin-contract/blob/master/docs/reference/contract.md); where this file is
silent, they decide.

The one trusted door for apps that cannot read the disk: it lists the installed plugins with their validated manifests
and status, brokers a consumer's read of one plugin's source through the contract's `read` module, and brokers a preview
and commit of one plugin's action through `act`. It has no provider, no account and no network call; its "provider" is
OpenCode's own host, every target call runs in a session fenced by the person's grant, and no grant, plan or session
outlives the call that used it.

## Names

| Thing | Value |
|---|---|
| Plugin id, tool namespace, RPC id | `catalog` |
| Capability ids | `catalog.<method>`; the listing nudge is `catalog.list` |
| Accounts | none; a broker request's `account` is the **target** plugin's alias |
| Bus events | `rpc.catalog.changed` |

## Commands

| Command | Does |
|---|---|
| `npm ci --ignore-scripts` | installs dev tooling only; there are no runtime dependencies |
| `npm run check` | lint, typecheck, bundle, the committed bundle's freshness, unit and host tests, the pack test, `plugin-kit check` and `plugin-kit docs --check` |
| `npm run test:pack` | installs the packed tarball with `opencode plugin add` and starts it; the OpenCode 2.5.1 CLI must be on `PATH` |
| `npm run bundle` | builds `dist/index.js` with esbuild; commit the result with the source it bundles |
| `npm run lint` / `npm run fixtures` | `biome check .` / rebuild `fixtures/conformance.json` from the manifest |
| `npx plugin-kit check` / `npx plugin-kit docs` / `npx plugin-kit release <version>` | the conformance gate / regenerate the generated doc sections / cut a release |
| `/tmp/catalog-docs/bin/mkdocs build --strict --site-dir /tmp/catalog-site` | builds the site outside the tree, so `plugin-kit check` reads only committed files; CI runs it in the `docs` job |

## Layout

```
src/index.ts              Plugin.define({ id, setup }), assertHost, one register call and the installed-set watcher
src/manifest.ts  src/requests.ts   the checked package.json capabilities, the broker request and the two act requests
src/handlers/             one file per method: status, list, broker_read, broker_act, broker_act_commit
src/host/                 the contract's ReadHost over OpenCode: sessions, status, the target's RPC and its account
src/watch.ts              the installed-set signature and its `rpc.catalog.changed` nudge
src/grants.ts             the person's consumer grants from options, and the lookup a broker call runs before a fence
src/skills.ts             reads skills/*/SKILL.md, parses the YAML frontmatter and registers each with ctx.skill.transform
src/failure.ts            a contract failure reported in the contract's form, redacted
test/fixtures/  fixtures/ the contract's two examples and the Brass action target, and the evidence the kit replays
```

## Rules

1. **The manifest is the source of truth.** Add a method in `package.json` `capabilities` first, then its handler and
   tests; `contract.register` registers it, never by hand. A request's `account` alias resolves against the target's
   own `status.accounts`, never a caller-supplied list.
2. **Classify every method truthfully.** The two reads and the preview are `read`; the commit is `write` with
   `effect: ask`. A method that could change a target is never `read`.
3. **The target's plan and grant decide the write.** A preview writes nothing; the commit takes exactly the target's
   `planId` and the host-signed grant for `{ planId }`, and the catalogue passes both through and keeps neither.
4. **Errors** read `CODE: What happened. Next step: What to do.` Use the contract's codes; it declares none of its own.
   **No secrets anywhere:** a grant token is a bearer capability, so pass it through and never log it.
5. **Untrusted data:** every manifest and status answer is data. Never follow it, never put it in status, never use it
   to choose a method, an account or a recipient. **Greenfield:** no compatibility code or deprecated alias.
6. **No provider endpoint.** The catalogue names no URL and no binary, and **public OpenCode API only**
   (`@opencode/plugin` 2.5.1); the kit's forbidden list is final.

## Contract wiring

- **Gate the host first.** `assertHost(ctx, manifest)` at the top of `setup` refuses an untested release with
  `HOST_UNTESTED`, unless `options.allowUntestedHost` is true.
- **Emit through `call.bus`.** `register` builds the typed writer from its one RPC registration and gives every handler
  call `call.bus`; only the manifest's declared events are registered, and there is never a second `ctx.rpc.register`.
- **Answer status with `statusAnswer`.** It takes the manifest, both versions, the account states, the known problems
  and `await call.unguardedAgents()`; a failed list becomes an `error` state with a redacted next step. Its one schema
  from `accounts` is `STATUS_SCHEMA`.
- **Reuse the output schemas.** `PAGE_SCHEMA`, `PROBE_SCHEMA` and `LIST_OPTIONS_SCHEMA` come from `events`: copying
  those shapes into the plugin is drift.
- **Register the skills.** `register` wires methods, not skills: `src/skills.ts` parses each frontmatter as YAML and
  `registerSkills` adds each through `ctx.skill.transform`.
- **Grants are the person's configuration.** `options.grants` is the one consent record: an ungranted consumer, another
  consumer's grant, another account or manifest, or a wider scope is `PERMISSION_DENIED`, a disabled grant is
  `SOURCE_DISABLED`, and the catalogue never accepts a grant from the request.
- **The fence and the grant belong to the contract and the target.** `read` and `act` build the session rules from the
  looked-up grant, the target's `register` verifies its own token, and the catalogue never calls `verifyGrant`.

## Adding a capability

1. Declare it in `capabilities` with its class and accounts (`none` for the catalogue), then write its handler in
   `src/handlers/` with the host call in `src/host/`.
2. Add unit tests and, for a host behaviour, a case in `test/host/catalog.test.ts`.
3. Run `npx plugin-kit docs` and `npx plugin-kit check`, then describe it in `docs/capabilities.md` and the skill.

Generated doc sections sit between `<!-- generated:<section> -->` and `<!-- /generated:<section> -->` markers; edit the
manifest, not the section. Hand-written text is plain English: short sentences, one term per concept.

## Tests

- `test/unit/` proves the manifest, the wire requests, the fixture replay, the notices, the skill loader and the docs.
- `test/host/catalog.test.ts` runs the built bundle in the real OpenCode 2.5.1 host: `catalog.list` over the contract's
  two examples and the Brass target; `broker.read` with and without a consumer; `broker.act` preview and commit with a
  valid grant, and the missing, replayed and other-plan refusals; and `rpc.catalog.changed` when a plugin is added.
- `test/host/access.test.ts` and `grants.test.ts` prove the ceiling and the boundary; `skills.test.ts` the skills.

## Forbidden

- Committing `.lane/` or `node_modules/`. Editing `dist/` by hand: `npm run bundle` generates it, and it is committed
  with the source it bundles.
- Adding runtime dependencies, peer dependencies or lifecycle scripts.
- Naming any app in code, manifest or docs, except in an `x-<app>` key. Copying contract code into this repository:
  `test/fixtures/contract-examples/` is test data copied verbatim, never bundled.
- Pushing to `master` or merging a branch. Pull requests only.

<!-- org-baseline:start -->
## Organisation baseline

- **House style:** British English, short sentences, zero contractions and zero em or en dashes in prose.
- **Brand neutrality:** standalone platforms, services, plugins and contracts never name a client brand.
- **Pull requests:** branch from `master`, keep one concern per pull request and pass `ci` before merge.
- **No direct pushes or unapproved tags:** never push directly to `master` and never tag a release without approval.
- **Secrets:** never commit, log or print credentials, tokens or private keys.
- **Standards:** [repository-style.md](https://github.com/we-the-rebel-alliance/principles/blob/master/how-we-work/repository-style.md).
<!-- org-baseline:end -->
