# S3-compatible object storage

`s3` is the Object Storage Platform domain. A store belongs to exactly one
Environment and Resource Group. It is separate from the small `buckets`
data-plane resource: `buckets` is a base64 record store, while `s3` transfers
binary request bodies through short-lived signed URLs.

Create a local store through `POST /api/v1/platform/s3/create` with an owner
session:

```json
{
  "environmentId": "...",
  "groupId": "...",
  "name": "assets",
  "quotaBytes": 134217728,
  "versioning": true
}
```

Use `s3/presign` with `storeId`, `operation`, and (except `list`) `key`. The
operations are `get`, `put`, `list`, `delete`, `multipart-create`,
`multipart-upload`, and `multipart-complete`. The result carries an HTTP
method, an expiry, and either a local `urlPath` or an external S3 `url`.
Signed local requests use `/api/v1/s3/{storeId}/{key}`. They do not use a
browser session or Origin header: the HMAC signature binds the method, store,
object key, operation, multipart upload id, part number, list prefix, selected
version, and expiry. An altered key, method, version, list prefix, part number,
or expired link is rejected before the body is read.

The local endpoint supports binary PUT/GET, GET list, DELETE, multipart create,
PUT part, and POST complete. A completed upload is atomic; an incomplete
upload expires after one hour. Local objects are limited to 64 MiB each and a
store has a configured byte quota. Quota is charged against every retained
object version and every staged multipart part, not just the currently visible
object. Replacing a part or completing an upload changes that accounting in the
same transaction as the byte write. At startup, Control rebuilds the cached
usage total from durable versions and unfinished parts before accepting writes.
With `versioning: true`, each PUT retains a version and DELETE creates a delete
marker; use `s3/versions` then add `versionId` to a signed GET URL to read an
older version. With `versioning: false`, a PUT atomically replaces the current
generation, but toggling it off never erases versions already retained.
`s3/listObjects` returns current, non-deleted objects only.

Local signed PUTs and multipart-part PUTs are read as bounded streams. A
declared `Content-Length` is checked early, but it is never trusted: the
receiver counts every chunk and cancels the stream before a body beyond the
remaining object or store quota can be saved. This also applies when the header
is absent or understates the body size.

An owner may configure an external compatible provider on `s3/create` or
`s3/update`:

```json
{
  "provider": {
    "endpoint": "https://objects.example.net",
    "region": "ap-northeast-1",
    "bucket": "tenant-assets",
    "prefix": "application/",
    "accessKeyId": "...",
    "secretAccessKey": "..."
  }
}
```

External provider endpoints must use HTTPS. Provider credentials and the local signing key are encrypted by the Control
vault and are never returned. Knotplane appends the immutable Group ID to the
provider prefix, so a configured store cannot select a sibling Group's object
namespace. Presigning an external store returns AWS Signature Version 4 URLs
using RFC 3986 query encoding and bytewise canonical-query ordering; the
secret itself never leaves Control. External provider `uploadId` and
`versionId` values are treated as bounded opaque IDs (the base64-like `/`, `+`,
and `=` forms used by compatible providers are accepted), while control
characters, query delimiters, and other URL-injection characters are refused.
The local backend remains stricter: its own generated UUID upload IDs and
version-ID format are required there.

Owner actions are available to the owner session. Capability actions require
an explicit `s3.<action>` grant and always retain the calling Group scope.
Another Group can only read a shared store after a `s3-storage` share granting
that exact read operation. A protected Environment routes mutating S3 actions
through the normal approval plan. Store creates, configuration updates,
presigns, object-transfer events, and cleanup are audit logged. Expired and
deleted Groups remove only their own stores, objects, uploads, and membership
records; imported/external provider buckets are never deleted.

For a local verification, run:

```sh
npm run typecheck:server
node --test --experimental-strip-types test/s3-storage.test.ts
```

For a local HTTPS-compatible-provider check, install the isolated helper
modules in a temporary directory and run
`KNOTPLANE_E2E=1 KNOTPLANE_S3_HELPER_DIR=/absolute/helper/path node test/e2e/s3-provider.mjs`.
It uses an ephemeral loopback TLS S3rver bucket and disposable test credentials.
S3rver does not independently verify SigV4 HMACs, so this check also compares
the signed request shape with the AWS SDK presigner; it is not evidence of an
AWS account integration.
