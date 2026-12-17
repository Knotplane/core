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

The same endpoint can receive `backup.failed`, `service_volume_backup.failed`,
`service.failed`, `storage.low`, and `tls.expiring`. The volume event covers
failed named-Volume archive and restore jobs without including a Volume name,
mount path, or job error. Service failures come from the durable Control service
state. Storage checks use free bytes on the Control data filesystem. TLS checks
are disabled unless `KNOTPLANE_ALERT_TLS_INGRESS_HOST` is the Compose service
name `ingress`, `127.0.0.1`, or `::1`. Knotplane connects only to that fixed
local ingress and supplies a managed public service domain as SNI. It never
fetches a service URL or connects to an arbitrary external address to inspect a
certificate. `KNOTPLANE_ALERT_MIN_FREE_BYTES=0` disables disk checks. Set
`KNOTPLANE_ALERT_TLS_WARNING_MS` to the desired lead time and, when the Control
container can reach the ingress on a non-default port, set
`KNOTPLANE_ALERT_TLS_INGRESS_PORT`. A condition is sent once, is retried on
delivery failure, clears when healthy, and sends again only if it later recurs.
Payloads contain only the event, opaque resource or service ID, Environment ID,
and timestamp. They omit error text, paths, domains, URLs, credentials, and
certificate details.

The monitor runs at most once a minute by default. Each TLS sweep checks at
most eight managed domains and every fixed-ingress TLS socket has a five-second
timeout. Operators can tune the interval and bound with the variables below;
do not raise the bound without considering the ingress connection budget.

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
KNOTPLANE_ALERT_MIN_FREE_BYTES=5368709120
KNOTPLANE_ALERT_TLS_INGRESS_HOST=ingress
KNOTPLANE_ALERT_TLS_INGRESS_PORT=443
KNOTPLANE_ALERT_TLS_WARNING_MS=1814400000
KNOTPLANE_ALERT_MONITOR_INTERVAL_MS=60000
KNOTPLANE_ALERT_TLS_PROBE_LIMIT=8
```

`KNOTPLANE_PITR_ENABLED` is read when a PostgreSQL Resource is first created.
`KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY` must be an absolute existing or
creatable Agent-visible path. It is not an arbitrary remote URL. The allowlist
and signing key are read by the Control Plane. Keep alert configuration values out of
service environment variables and application source control.

## Hosted recovery evidence

On 2026-12-17 JST, GitHub Actions
[run 49953757478](https://github.com/Knotplane/core/actions/runs/49953757478)
ran commit `2e0d1853fda7bf0346510f4538a11efde5886bac`. It created an encrypted
PostgreSQL backup from generated test data and restored it on a separate
GitHub-hosted runner. The temporary drill key and one-day artifact were removed
after verification. This demonstrates the encrypted PostgreSQL archive path.
It does not transfer production data or restore the full Control Plane.
