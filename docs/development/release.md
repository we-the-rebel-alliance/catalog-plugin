# Release

A release is a tag, not an npm package. A consumer pins the beta tag
`github:we-the-rebel-alliance/catalog-plugin#v0.0.0-beta.5`, and the tag's committed `dist/index.js` is what it installs,
with no build and no runtime dependency. `v0.0.0-beta.5` is a beta release for OpenCode 2.6.7.

## Prepare it

A release is prepared in one pull request, `chore(release): prepare vX.Y.Z` (for a beta, `0.0.N-beta`):

1. Set the version in `package.json` and `package-lock.json`.
2. Add the section to `CHANGELOG.md`.
3. Run `npx plugin-kit docs` if the manifest changed, and commit any regenerated section with it.
4. Run `npm run check`, which rebuilds `dist/index.js` and fails when the committed copy differs.

## Tag it

An annotated tag `v<version>` on a green commit of `master` starts `release.yml`:

```sh
git tag -a v0.0.0-beta.5 -m "v0.0.0-beta.5"
git push origin v0.0.0-beta.5
```

## What the workflow does

`release.yml` calls the organisation's reusable plugin release on the tag.

1. Verify that the triggering `v<version>` tag is on `master` and names `package.json`'s version.
2. `npx plugin-kit check --json` for the conformance report from the committed `dist/`, then `npm pack` for the
   tarball. Nothing is rebuilt.
3. Write `SHA256SUMS` over both, each sum naming its file by bare name, so `sha256sum -c SHA256SUMS` passes in the
   folder a person downloads.
4. Check the files against `SHA256SUMS`.
5. Create a non-draft GitHub Release with the tarball, the conformance report and the checksums.

The release is the tag and its GitHub Release. Nothing is published to npm; a consumer installs from the tag.

## Install a release

```sh
opencode plugin add github:we-the-rebel-alliance/catalog-plugin#v0.0.0-beta.5
```

Pin the tag: a Git install does not update by itself. The spec the release names is the one the README and the
installation page show.
