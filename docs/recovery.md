# Recovery policies and PostgreSQL WAL archiving

`policies/upsert` creates a durable logical PostgreSQL backup schedule. It is
scoped to one Environment and one managed PostgreSQL Resource. A scheduled
backup uses the same authenticated encrypted archive as a manual snapshot.
The interval is five minutes through seven days. Schedules stop themselves if
their source no longer belongs to the configured Environment.

Retention applies only to generations made by a recovery policy. Manual
snapshots are never selected. After the configured count, Knotplane verifies an
optional off-host copy by checksum, deletes the encrypted local archive through
the Agent, then removes metadata only when the snapshot has no restore child.
When off-host copying is selected, the Agent verifies and removes that copy as
part of the same deletion attempt. A failed copy or deletion leaves metadata in
place for a later retry.

Set `KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY` to an absolute, mode-0700 directory
mounted only into the Agent to enable Agent action `recovery/offsite-copy`.
It accepts a UUID and a checksum, copies only the already encrypted `.kpgb`
file with `0600` permissions, and rejects symlinks, oversized archives, checksum
mismatches, and name conflicts. It never receives database credentials or
plaintext. This is a local off-host mount contract. A remote object-storage
provider needs its own authenticated adapter and is intentionally not inferred
from an arbitrary URL.

## Manual off-host recovery drill

`.github/workflows/offhost-recovery-drill.yml` is deliberately manual. It uses
two separate GitHub-hosted `ubuntu-latest` jobs. The source job creates a fresh
Knotplane-managed PostgreSQL Resource, writes generated fixture rows, creates
an encrypted backup, and calls the Agent's checksum-verified offsite-copy
action. It removes its local archive before producing a one-day artifact.

The artifact contains one authenticated encrypted envelope. Inside it are only
the encrypted `.kpgb` archive, the drill-only archive key, the minimum
metadata required to decrypt that archive, and randomly generated verification
values. Those are the snapshot row's key and value plus the distinct key that
must be absent because its source row is written after the backup. It never
includes a Control database, a setup token, an owner password, application
credentials, or production data. The destination job runs on a separate hosted
runner, creates a fresh PostgreSQL Resource with a distinct Environment and
Resource ID, restores only from the offsite archive, and proves that the
snapshot row is present while the source row written after the backup is absent.

Before manually dispatching it, create repository secret
`KNOTPLANE_DRILL_KEY` with a new 64-character hexadecimal value. Remove that
secret and the `knotplane-offhost-recovery-envelope` artifact as soon as the
run has been reviewed. The workflow has no `push`, `pull_request`, schedule,
or production-host trigger. It is a disaster-recovery drill for the encrypted
PostgreSQL archive path, not a full Control-plane migration.

The destination job compares a SHA-256 digest of its Linux boot ID with the
source digest stored inside the authenticated envelope. A match fails the
workflow. `KNOTPLANE_OFFHOST_ALLOW_SAME_HOST=1` exists only for the explicit
local source-to-destination smoke run and is never set by the workflow.

Alert endpoints use `alerts/upsert`. They must be HTTPS and their hostname must
match `KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST`, a comma-separated operator list.
`KNOTPLANE_ALERT_SIGNING_KEY` must contain at least 32 characters before
delivery starts. Each notification has an HMAC-SHA256 signature in
`X-Knotplane-Signature`, uses bounded exponential retry, and carries only
operation metadata. Endpoints are encrypted in the control database and never
appear in state or API output.

Set `KNOTPLANE_PITR_ENABLED=1` before creating a new managed PostgreSQL
Resource to turn on PostgreSQL 16 WAL archiving for that Resource. Knotplane
passes `wal_level=replica`, `archive_mode=on`, and a fixed resource-local
archive command at first container creation. Existing PostgreSQL containers are
never changed. This stores WAL alongside that Resource's data volume. A full
PITR restore still requires a physical base backup plus replay into a newly
created isolated target. It must not overwrite the source. See
[PITR operation](pitr.md) for the physical baseline and restore procedure.

Dedicated Docker verification for a newly created PITR Resource:

```sh
KNOTPLANE_PITR_ENABLED=1 docker compose up -d --build
# create a fresh PostgreSQL Resource through Knotplane, then wait for running
docker exec knotplane-resource-RESOURCE_ID psql -U knotplane_admin -d postgres \
  -At -c 'SHOW archive_mode; SHOW wal_level'
docker exec knotplane-resource-RESOURCE_ID sh -ec 'test -d /var/lib/postgresql/data/knotplane-wal'
```

The first command must print `on` and `replica`. The checks apply only to the
new test resource. Do not enable the variable against a running production
container and do not use a local archive volume as disaster recovery storage.

## Compose environment

Pass these variables only to the appropriate Compose service and mount the
off-host directory into the Agent with owner-only permissions.

```sh
KNOTPLANE_PITR_ENABLED=1
KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY=/backups-offsite
KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST=alerts.example.com
KNOTPLANE_ALERT_SIGNING_KEY='at-least-32-random-operator-secret-characters'
```

`KNOTPLANE_PITR_ENABLED` is read when a PostgreSQL Resource is first created.
`KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY` must be an absolute existing or
creatable Agent-visible path. It is not an arbitrary remote URL. The allowlist
and signing key are read by the Control Plane. Keep all four values out of
service environment variables and application source control.
