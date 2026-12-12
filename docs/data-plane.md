# Group data plane

The data plane is only reachable through the authenticated platform route. Every
request is scoped by the capability's `environmentId` and `groupId`. A resource
ID from a different group or environment is treated as unavailable.

## Domains

| Domain      | Actions                                                                                                     |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| `databases` | `create`, `list`, `insert`, `select`, `getRow`, `deleteRow`, `export`, `import`, `update`, `deleteResource` |
| `documents` | `create`, `list`, `put`, `get`, `listRecords`, `delete`, `export`, `import`, `update`, `deleteResource`     |
| `buckets`   | `create`, `list`, `put`, `get`, `listRecords`, `delete`, `export`, `import`, `update`, `deleteResource`     |
| `sites`     | `create`, `list`, `publish`, `versions`, `rollback`, `update`, `delete`                                     |
| `snapshots` | `create`, `list`, `restore`                                                                                 |

`databases` is an isolated SQLite file per resource. It exposes a fixed
`rows(id, kind, value_json, revision, created_at, updated_at)` relation through
parameterised actions. The control-plane database is never an input to a query,
and raw SQL, `ATTACH`, schema mutation, and bulk database-file access are not
part of this API. `documents` stores JSON documents. `buckets` accepts only
base64url bytes and a validated object key.

## Consistency and lifecycle

Create returns `revision: 1`. Updating a resource or an existing row requires
`expectedRevision`; stale writes are rejected. Resource TTL is at most 30 days.
The periodic data-plane tick removes expired resources and their contained
records. Group cleanup can also remove the resources using their `group_id`.

Snapshots copy data only into a fresh target group. They do not copy grants,
capabilities, credentials, or existing group membership. The platform router
must confirm that the target group belongs to the same environment before it
calls `snapshots.restore`.

## Static sites

`sites.publish` stores an immutable version and returns a site-only path. The
router must serve this on a separate site origin with a restrictive CSP and no
control-plane cookies. It must never proxy that path from the admin origin.
Site URLs expire with their data resource. The stored files are base64url bytes,
limited to 256 files and 1 MiB per file.

## Limits

Values and bucket objects are limited to 1 MiB. Import and list operations are
limited to 1,000 records. Names, object keys, row IDs, and kinds are validated
before they reach SQLite.
