# Official bundled extensions

Core includes a verified copy of the official Templates, Runtime, and Providers
extensions. The control and agent images include the same verified source.
The optional media-worker image contains the isolated media processor.
Operators can deploy these images without cloning the extension repositories.

`src/bundled/extensions.lock.json` records the GitHub repository, full commit,
extension version, file list, and a SHA-256 digest for each included extension.
Only these paths may be included:

- `manifest.json` and `src/` for every extension
- `catalog/` and `starters/` for `templates`

The manifest declares `name`, semantic `version`,
`apiVersion: "knotplane.extensions/v1"`, and a non-empty list of string
`capabilities`.  The verification command rejects missing, added, symbolic, or
unsafe files, invalid manifests, lock mismatches, and digests that differ from
the pinned source.

## Updating or reverting an extension

Use a sibling checkout only as the source for one immutable commit.  The
repository URL and commit must be reviewed before running the command.  It
does not read working-tree changes.

```bash
npm run sync:bundled -- \
  --name templates \
  --repo ../templates \
  --repository https://github.com/Knotplane/templates \
  --commit 0123456789abcdef0123456789abcdef01234567
```

Repeat the command with a previously recorded full commit to revert.  The
operation replaces only `src/bundled/<name>/` and then updates that extension's
lock entry.  It accepts Git blobs at the specified commit, never shell archive
output or files from the source checkout.

Run this before a core release and inside the image build verification step:

```bash
npm run verify:bundled
npm run typecheck
npm test
```

`verify:bundled` is entirely local.  It makes no network request and gives the
same result in a source checkout and in the built image.  A core release should
publish the lock file together with the bundled files so the deployed image can
be traced to the exact extension commits.
