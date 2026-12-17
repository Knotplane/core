# Images and Browser tools

Platform actions are `images.transform`, `browser.capture`, and `browser.pdf`.
They accept a Group-owned local S3 store and a `sourceKey`; source objects are
never changed. Results are new, versioned objects in that same Group store.

Images support bounded resize (`width`, `height`, `fit`) and PNG/JPEG/WebP/AVIF
output through Sharp. A cache key includes the immutable source version and all
transform settings, so the same operation returns the existing artifact.
Generated results live only under `media/results/`; a source and result may
never be the same key, and an occupied result key is rejected rather than
overwritten. After a worker finishes, the Group/store/cache are rechecked in one
SQLite savepoint with the common Storage writer. Concurrent identical requests
therefore retain one result version and one quota charge.

Browser actions require an HTTPS `url` whose origin exactly matches
`KNOTPLANE_BROWSER_ALLOWED_ORIGINS`; the default allowlist is empty. A supplied
`sourceKey` must be static HTML in the object store. Without it, Control makes
one credential-free HTTPS request with a six-second deadline covering both DNS
and the complete response, using a DNS-pinned globally-routable IPv4 address;
private, CGNAT, benchmark, documentation, multicast, reserved, and non-443
destinations are denied, as are redirects and non-HTML responses. The HTML is
then retained in the same Group storage. The worker always receives
stored bytes and never fetches that URL itself. It has `NetworkMode: none`, no
host mounts, no secrets, no published ports, a dedicated ephemeral writable
input directory, dropped capabilities, a tmpfs workspace, CPU/memory/PID limits,
and a 15-second deadline with forced container removal.

Outputs are capped at 8 MiB, sources at 4 MiB, count against the storage quota,
and are recorded as metadata-only audit events. URLs, source bytes, generated
bytes, and credentials are never written to the audit log. Build the dedicated
worker with
`docker build -f Dockerfile.media-worker -t knotplane/media-worker:local .`.

## Control-plane acceptance check

`test/e2e/media-platform.mjs` is deliberately opt-in. It creates a temporary
Project, Environment, Group, and local object store in a dedicated loopback
Compose project, and only fetches the public static fixture
`https://example.com/`. Start that Compose project with
`KNOTPLANE_BROWSER_ALLOWED_ORIGINS=https://example.com` and the dedicated
`KNOTPLANE_MEDIA_WORKER_IMAGE`, then run it with `KNOTPLANE_E2E=1`, a dedicated
`KNOTPLANE_E2E_COMPOSE_PROJECT`, loopback `KNOTPLANE_E2E_URL`, and an external
mode-0600 `KNOTPLANE_E2E_PASSWORD_FILE`. It checks image-cache reuse, source
retention, PNG/PDF rendering, allowlist rejection, and removal of every media
worker container after each operation.
