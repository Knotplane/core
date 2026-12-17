# Cold-host recovery

This procedure recovers all Knotplane control-plane named volumes and every
managed Docker volume carrying one exact Knotplane instance ID. It is for a
stopped host. It does not move running containers, public DNS, external
secrets supplied through environment variables, GitHub App credentials outside
the Control volume, or arbitrary Docker volumes without the instance label.

The exported `.kphr` file is AES-256-GCM authenticated and contains the
Control SQLite state, Agent state, routes, certificates, database archives,
and managed application/resource volumes. The separate 32-byte key file is
never included in the archive. Store the key with an independent recovery
authority. Both the key and archive directory must be owner-only.

## Create a cold backup

1. Record the instance ID from the owner console, stop the exact Compose
   project and all managed application containers, then confirm no process is
   still writing its volumes.
2. Pre-pull and pin a small archive helper image. The command refuses to pull
   an image, so recovery does not silently depend on a registry.
3. Create a random 32-byte key in a mode-0600 file outside the repository.

```sh
umask 077
head -c 32 /dev/urandom > /secure/knotplane-host.key
docker image inspect node:24.15.0-bookworm-slim
node scripts/host-recovery.mjs export \
  --project knotplane --instance-id '<instance UUID>' \
  --output /secure/knotplane-host.kphr --key-file /secure/knotplane-host.key \
  --helper-image node:24.15.0-bookworm-slim
```

The exporter refuses a running Compose or managed service container, a
non-private key/output directory, a pre-existing archive, malformed names, and
missing mandatory volumes. It verifies the Compose project/volume labels and
reads Control SQLite read-only to ensure its `settings.instance_id` exactly
matches the requested instance. It preserves numeric owner IDs and permissions, so
PostgreSQL volumes remain usable after the normal container image starts. It
writes unencrypted per-volume tar files only to a mode-0700 temporary directory
and removes it after success or failure. Version 1 intentionally has an
envelope limit of 4 GiB (configurable from 8 MiB through 8 GiB with
`--max-archive-bytes`). The on-disk encrypted file is always at or below that
same limit, so a successful export can be imported with the same option.
Export and import stream file bodies in fixed chunks rather than retaining a
volume in Node memory. A 1 MiB manifest maximum and the envelope size limit
are enforced before metadata is decoded. Export needs up to roughly three
times the envelope limit as free private temporary disk (plain archive,
ciphertext, and final encrypted candidate); import needs roughly one additional
envelope for the authenticated plaintext. Plain temporary files are mode 0600
inside a mode-0700 directory and are removed on success and failure. The
exporter applies the remaining envelope budget to Docker's helper before it
writes a temporary tar, so a source volume cannot consume unbounded disk.

## Restore to a replacement host

Copy the archive and key by independent secure means. Start with an empty
Docker host. Choose a different Compose project name during the drill; a
replacement host may keep the original project name only when every target
volume is absent. The
importer refuses any target volume that already exists and removes only
volumes it created if restoration fails.

```sh
node scripts/host-recovery.mjs import \
  --target-project knotplane-recovered \
  --input /secure/knotplane-host.kphr --key-file /secure/knotplane-host.key \
  --helper-image node:24.15.0-bookworm-slim
```

Review the restored release configuration and image digests, then run Compose
with `COMPOSE_PROJECT_NAME=knotplane-recovered`. The import validates each tar
record before extraction and permits only regular files and directories. It
does not start services itself.

## Drill

The opt-in drill makes UUID-scoped fixture volumes, exports them, removes only
those fixture volumes, restores into a different project, and reads both
Control-state and managed application-state fixtures after recovery.

```sh
KNOTPLANE_E2E=1 \
KNOTPLANE_HOST_RECOVERY_HELPER_IMAGE=node:24.15.0-bookworm-slim \
node test/e2e/host-recovery.mjs
```

Run this on an isolated Docker host. It does not prove recovery of external
DNS, provider credentials, or a replacement physical host until those operator
dependencies are exercised separately.

To exercise the streaming path with a large managed-volume file, set a byte
count (for example 128 MiB). The drill compares the restored SHA-256 value and
then exports the recovered host once more.

```sh
KNOTPLANE_E2E=1 KNOTPLANE_HOST_RECOVERY_LARGE_BYTES=134217728 \
node test/e2e/host-recovery.mjs
```
