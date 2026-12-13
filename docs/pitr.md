# PostgreSQL 16 point-in-time recovery

PITR is separate from encrypted logical snapshots. It is available only for a
new PostgreSQL Resource that was created after the operator set
`KNOTPLANE_PITR_ENABLED=1`. Existing containers are never rewritten to turn WAL
archiving on. Knotplane creates a physical `pg_basebackup` in a private managed
PITR volume, while PostgreSQL continuously archives WAL files to the source
Resource volume.

The owner flow is:

1. `POST /api/v1/platform/pitr/create-baseline` with `environmentId` and
   `resourceId`.
2. `POST /api/v1/platform/pitr/restore` with `environmentId`, `baselineId`, an
   ISO-8601 UTC `targetTime`, and a fresh `environmentName`.
3. Poll `POST /api/v1/platform/pitr/list` with `environmentId`.

Restore always makes a new Environment and a new PostgreSQL Resource. The
target remains `restore_pending` and cannot supply Bindings until the recovery
helper has replayed WAL through the requested time, promoted an offline
PostgreSQL instance, dumped the recovered application database, and restored it
into the new target. The source container is mounted read-only to the helper
and the helper uses `NetworkMode: none` while replaying, so it cannot write the
source or communicate with the target.

The available window begins at a successful baseline and advances while the
source is running with WAL archiving enabled. Before both a baseline and a
restore, Knotplane rotates the active WAL segment and waits for PostgreSQL to
report that exact segment archived; a point newer than the latest archived WAL
therefore waits rather than silently restoring an earlier state. A queued fresh
target is normal while PostgreSQL provisions. An interrupted replay fails
closed and remains masked rather than being retried against an unknown partial
target.

The Agent accepts only Knotplane-owned PostgreSQL containers and baseline UUIDs.
It never accepts a host path, an external archive, or a caller-selected image.
Physical archives contain database data and must remain on encrypted storage.
The baseline and WAL volume are not an off-host disaster-recovery copy.

For a dedicated local Compose check, create a new PITR-enabled database, write a
row, create a baseline, write a later row, request a target time, then compare
the fresh target with the source. Verify the source retains the later row and
that a failed replay leaves the target masked. The PostgreSQL recovery procedure
follows the required combination of a base backup and a continuous WAL archive
described in the [PostgreSQL 16 documentation](https://www.postgresql.org/docs/16/continuous-archiving.html).

`node test/e2e/pitr.mjs` automates that positive-path check only when all of
the following are explicitly set: `KNOTPLANE_E2E=1`, a loopback
`KNOTPLANE_E2E_URL`, a dedicated `knotplane-check*` or `knotplane-e2e*` Compose
project, and `KNOTPLANE_E2E_PASSWORD_FILE` pointing to a regular mode-0600 file
outside this repository. It creates an isolated project, source Environment,
and target Environment; it never restores into an existing Environment. Start
the dedicated stack with `KNOTPLANE_PITR_ENABLED=1` before creating the source
Resource, then run the check with the same dedicated project name. The test
uses a baseline row, a row before `targetTime`, and a row after it, and confirms
the target contains only the first two while the source retains all three.
