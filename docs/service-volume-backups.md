# Service Volume backups

Knotplane can archive an explicitly declared named Volume for a Web, Bot, or
Job service. It is an owner-only recovery feature, not a file browser: it never
accepts a host path, tar upload, or archive URL.

## Safety model

- A backup reads Docker Archive from `<mountPath>/.`, so a restore into a mount
  cannot create an extra nested mount directory.
- Source containers must be stopped. Scheduled policies never stop a service;
  a running source records `lastSkipReason` and is retried.
- The Agent checks both service-container and Volume Knotplane labels, and the
  container's actual named-volume mount. Bind mounts and foreign Docker Volumes
  cannot be selected.
- Archives are AES-256-GCM encrypted in the Agent-only backup directory as
  `<backup-id>.kpvb`, using a separate permission-checked key. They never leave
  the Agent through HTTP.
- `KNOTPLANE_BACKUP_MAX_BYTES` bounds archive size (64 MiB default, 1–512 MiB).
  Tar traversal, unsafe links, devices, and malformed archives are rejected.
- Restore needs another Environment in the same project. The target must be an
  active non-protected Environment with a stopped, desired/stopped service and
  an empty writable managed Volume. Ownership and stopped state are checked
  again immediately before Docker receives the archive.

The backup source may be protected because it is read-only. Restore never
writes to a protected Environment; first prepare a separate non-protected,
stopped recovery Environment through the normal change flow.

## API

Every endpoint requires an owner session. Mutations require same-origin; create
and restore also accept `Idempotency-Key`.

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/v1/service-volume-backups?serviceId=<uuid>` | `{ items, policies }` |
| `GET` | `/api/v1/service-volume-backups/:id` | One metadata-only job |
| `POST` | `/api/v1/service-volume-backups/:id/verify` | Check checksum, GCM authentication, and tar safety without Docker writes |
| `POST` | `/api/v1/service-volume-backups` | Queue `{ serviceId, volumeName }` |
| `POST` | `/api/v1/service-volume-backups/:id/restore` | Queue `{ targetServiceId, targetVolumeName }` |
| `DELETE` | `/api/v1/service-volume-backups/:id` | Delete an unused completed backup |
| `POST` | `/api/v1/service-volume-backups/policies` | `{ serviceId, volumeName, intervalMinutes, retainCount }` |
| `DELETE` | `/api/v1/service-volume-backups/policies/:id` | Stop future snapshots |

Responses expose metadata only: IDs, status, safe errors, size, checksum, and
timestamps. Archive bytes, key material, and Docker responses are never exposed.

## Scheduling and retention

Policy state is in its own SQLite table. A due running source is skipped and
retried no later than five minutes (or its interval, whichever is sooner).
Successful policy runs retain only the newest `retainCount` snapshots. Retention
reserves metadata, refuses restore-referenced snapshots, Agent-checks the
encrypted archive checksum, then removes the record. This blocks restore/delete
races.

Volume archives have their own `.kpvb` format and key. When
`KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY` is an absolute path, the Agent mirrors
only checksum-verified encrypted `.kpvb` files there after a successful backup.
It can verify or recover that copy without treating it as a database `.kpgb`
archive. Deletion verifies the remote checksum and removes both generations
together; a missing or mismatched offsite copy blocks deletion rather than
leaving split retention state.

The offsite directory is configured and mounted into the **Agent only**; Control
does not read its path or need that mount. It must already exist, be a real
directory (not a symlink), have no group/other permissions, and differ from the
local Agent backup directory. Knotplane never changes permissions or creates an
operator-owned offsite directory. Preserve the Agent data directory containing
`service-volume-backup.key` with any offsite archive: without that separate key,
the encrypted `.kpvb` recovery data is intentionally unreadable.

## Docker E2E

The real-Docker smoke test is opt-in because it creates a temporary labelled
container and Volume:

```sh
KNOTPLANE_E2E=1 node --experimental-strip-types test/e2e/service-volume-backups.mjs
```

It requires local Docker socket access and cleans up only its UUID-labelled
resources.
