# Group data plane

The data plane is only reachable through the authenticated platform route. Every
request is scoped by the capability's `environmentId` and `groupId`. A resource
ID from a different group or environment is treated as unavailable.

## Domains

| Domain      | Actions                                                                                                     |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| `databases` | `create`, `list`, legacy row actions, `createTable`, `listTables`, `putRow`, `queryRows`, `deleteTableRow`, `transaction`, `export`, `import`, `update`, `deleteResource` |
| `documents` | `create`, `list`, `createCollection`, `listCollections`, `put`, `get`, `query`, `batch`, `delete`, `export`, `import`, `update`, `deleteResource`     |
| `buckets`   | `create`, `list`, `put`, `get`, `listRecords`, `delete`, `export`, `import`, `update`, `deleteResource`     |
| `sites`     | `create`, `list`, `publish`, `versions`, `rollback`, `update`, `delete`                                     |
| `snapshots` | `create`, `list`, `restore`                                                                                 |

`databases` is an isolated SQLite file per resource. The legacy fixed
`rows(id, kind, value_json, revision, created_at, updated_at)` relation remains
available. `createTable` adds a logical table with a declared shallow schema and
optional scalar indexes. `putRow`, `queryRows`, `deleteTableRow`, and
`transaction` accept structured values and parameters. They never accept SQL.
Transactions contain at most 100 declared writes and roll back as a unit.

`documents` starts with an untyped `default` collection for compatibility.
Additional collections have a declared shallow JSON schema and up to 16 scalar
indexes. `query` supports equality filters only. Indexes narrow candidate keys,
then every filter is verified against the stored value. `batch` provides the
same bounded, revision-guarded atomic put/delete operations as tables.

The control-plane database is never an input to a query. Raw SQL, `ATTACH`,
schema mutation outside these declarations, and bulk database-file access are
not part of this API. `buckets` accepts only base64url bytes and a validated
object key.

## Consistency and lifecycle

Create returns `revision: 1`. Updating a resource or an existing row requires
`expectedRevision`; stale writes are rejected. Resource TTL is at most 30 days.
The periodic data-plane tick removes expired resources and their contained
records. Group cleanup can also remove the resources using their `group_id`.

Snapshots copy data only into a fresh target group. They include logical table
definitions, rows, document collections, and records. They do not copy grants,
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
