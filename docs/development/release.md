# Release

A release is a tag, not an npm package. A consumer pins
`github:we-the-rebel-alliance/catalog-plugin#v<version>`, and the tag's committed `dist/index.js` is what it installs,
with no build and no runtime dependency.

## Prepare it

A release is prepared in one pull request, `chore(release): prepare vX.Y.Z`:

1. Set the version in `package.json` and `package-lock.json`.
2. Add the section to `CHANGELOG.md`.
3. Run `npx plugin-kit docs` if the manifest changed, and commit any regenerated section with it.
4. Run `npm run check`, which rebuilds `dist/index.js` and fails when the committed copy differs.

## Tag it

The owner pushes the tag after `master`'s `ci` check passed:

```sh
git tag vX.Y.Z
git push origin vX.Y.Z
```

An agent never pushes a tag. Only the owner decides a release.

## What the workflow does

`release.yml` runs on the tag:

1. `npm run check`, the whole gate.
2. Verify that `v<package.json version>` is the tag.
3. `npx plugin-kit check --json` for the conformance report, `npm pack` for the tarball, and `SHA256SUMS` over both.
   Each sum names its file by bare name, so `sha256sum -c SHA256SUMS` passes in the folder a person downloads.
4. Check the files against `SHA256SUMS`.
5. Create the GitHub Release with the tarball, the conformance report and the checksums.

The release is the tag and its GitHub Release. Nothing is published to npm; a consumer installs from the tag.

## Install a release

```sh
opencode plugin add github:we-the-rebel-alliance/catalog-plugin#vX.Y.Z
```

Pin the tag: a Git install does not update by itself. The spec the release names is the one the README and the
installation page show.
