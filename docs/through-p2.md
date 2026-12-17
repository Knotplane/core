# P1B–P2 delivery boundary

Knotplane P1B–P2 is a single trusted Docker host control plane. An Environment has one private network.
Every service in that Environment can resolve other services by name. Bindings simplify credentials and service
URLs, while Group, Capability, and Share govern the lifecycle and permitted platform operations.

## Available flows

- A Web, Bot, or one-off Job service can declare up to sixteen named persistent volumes. A
  volume is scoped to the service, remains across deployment revisions, and is
  mounted only at the declared absolute container path. Host paths, anonymous
  Docker volumes, duplicate mount paths, and a mount at `/` are rejected.
  Removing a declaration detaches the volume from later revisions but does not
  delete its data. Deletion is an explicit future lifecycle operation.

- Managed PostgreSQL, MySQL 8.4, MariaDB 11.4, and Valkey resources are
  private-only, service-bound resources with one persistent owned volume and
  generated application credentials.  MySQL-family resources expose only a
  private `mysql://` binding on port 3306; no host port is published.
  PostgreSQL may opt into `pool: "pgbouncer"` only while the Resource is
  created.  It adds one owned private PgBouncer in transaction mode (100 client
  connections, 20 server connections) and keeps the usual PostgreSQL URL
  stable. Direct PostgreSQL access remains the default and the database-only
  alias is never exposed in the application runtime.  Pool mode must use a new
  Resource name because switching a live database would change its endpoint.

- Private image registries and build secrets are Agent-only. Operators mount a
  mode-0600 `KNOTPLANE_AGENT_SECRET_POLICY_FILE`; every registry identity and
  BuildKit secret names exactly one service UUID plus its own mode-0600 value
  file. Knotplane passes registry identity only as Docker's auth header and
  passes build values only as BuildKit `--secret` mounts. They are absent from
  service specifications, Control SQLite, API state, and build arguments.
  Dockerfile builds that use a declared secret use the pinned BuildKit path.

- P1B creates encrypted logical PostgreSQL backups, Recovery policies, restart actions, pre-deploy checks,
  signed allowlisted alert requests, and opt-in PostgreSQL PITR baselines and restores into a fresh Environment.
- Named service-volume archives are a separate owner-only recovery feature. They encrypt declared Docker
  Volumes, support retention, integrity verification, dry-run verification, restore into a stopped empty
  Volume in another Environment, and explicit archive deletion. Removing a Volume declaration or deleting
  the source Volume does not delete an existing archive. See [Service Volume backups](service-volume-backups.md).
- P1C provides durable Queue messages with lease/ack/DLQ behavior, UTC Cron, and static Sites.
- P1D provides Group-owned Micro DB, Document, Bucket, static Site, and Snapshot resources. Restoring a
  Snapshot creates fresh resources in a fresh Group and does not clone grants or capability tokens.
- P2A–P2C provide trusted dynamic Workers, Sessions, custom bindings, scoped capabilities, sharing, usage,
  Dynamic Sites, Actor and Workflow state, declarative templates, hybrid Mail, plugins, connection metadata,
  and a read-only-by-default stdio MCP endpoint.
- P2D provides replica management and scale-to-zero for eligible public stateless Web services.

## Completion gate before the RPC extension

P2E–P2I were started after the P0A–P2D program. Their release still requires every applicable
P0A–P2D acceptance flow has evidence from the
Control API, Canvas, CLI, and generated SDK, plus Docker verification for the
runtime path it changes. Recovery, authorization-denial, expiry, and cleanup
paths need the same evidence.

At minimum, the release evidence covers the real private-Git push and PR flow,
environment sync, backup restore, Sandbox run and preview, usage reporting, and
operational failure paths. Public DNS/TLS, mail-provider, and off-host recovery
checks remain separately recorded production validations. The gate does not
require optional expansion-catalog services or P3 multi-node work.

## Service Binding RPC extension (P2E–P2I)

Before P3, Knotplane extends the existing HTTP Service Binding with an opt-in typed RPC transport. The current private network and
`services.ALIAS.fetch()` flow remain supported. RPC does not add a service kind,
a public port, or a replacement for HTTP. It may target an existing `web` or
`bot` service in the same Environment.

Contracts, short-lived receiver-enforced method grants, compatibility checks,
the generated SDK, CLI/API configuration, Canvas Change flow, and receiver
usage aggregation are implemented. Canvas does not draw a direction arrow for
RPC: services remain peers on the same Environment-private network, and the
Binding is the explicit contract/capability declaration.

The detailed contract, restrictions, Canvas/API/CLI procedure, and remaining
P3 boundary are in [Service Binding RPC](service-rpc.md).

## P2J–P2N implementation map

P2J–P2N extend the same Environment, Group, Capability, approval, audit, and
cleanup model. They are local Control-plane capabilities; this document does
not turn their provider, DNS, or production-host integrations into external
validation evidence.

- **P2J — ingress policy:** `access`, `rate-limits`, and `http-cache` attach a
  constrained proxy to a public Web service. Route Access and scale-to-zero are
  mutually exclusive ingress owners, and failed Agent transitions roll back the
  reservation. Range and private responses bypass the cache. The acceptance
  coverage is in `test/route-policies.test.ts`, `test/route-policy-proxy.test.ts`,
  `test/scaling.test.ts`, and `test/e2e/route-policies.mjs`. See [Route policies](route-policies.md).
- **P2K — configuration:** `secrets` and `flags` are Group-scoped configuration
  resources. Secret reads and flag evaluation require a verified bound-service
  audience, not a caller-supplied identity. Rotation, revocation, rollout, and
  cleanup are covered by `test/config-services.test.ts`. See [Configuration services](config-services.md).
- **P2L — media:** `images.transform`, `browser.capture`, and `browser.pdf`
  use a Group-owned local S3 store and save results back to it. The dedicated
  media worker image is needed only when these actions are enabled; browser
  targets must exactly match the operator-set `KNOTPLANE_BROWSER_ALLOWED_ORIGINS`.
  DNS-to-HTTPS deadlines and worker cleanup are covered by
  `test/media-tools.test.ts` and `test/media-worker-timeout.test.ts`.
  `test/e2e/media-platform.mjs` uses only the explicitly allowed static
  `https://example.com/` fixture. It does not prove arbitrary JavaScript,
  CSP-bypassing, or production browser execution. Build and origin details are
  in [Media tools](media-tools.md).
- **P2M — events:** durable Streams maintain independent subscriber offsets;
  Pipelines validate/transform events into same-Group Documents or Buckets;
  Analytics supplies bounded, idempotent delivery counts. See
  [Event streams](event-streams.md). `test/event-streams.test.ts` covers
  independent replay, invalid-event isolation, transformations, and duplicate-safe analytics.
- **P2N — AI:** `ai-gateway` keeps its allowed provider configuration and
  budget controls in Control, while `vectors` provides bounded same-Group
  SQLite cosine search. `test/ai-services.test.ts` covers model switching,
  retries, idempotency, budget/rate reservations, and Environment/Group
  isolation. It uses fake providers and does not incur paid LLM calls or prove
  provider billing, residency, or production availability. See [AI services](ai-services.md).

The surrounding P2 surface is documented separately: [Automation](automation.md)
for Queue/Cron/Actor/Workflow/mail, [Trusted runtime](runtime.md) for Workers
and Sessions, [Plugins and AI change planning](extensions.md), [Team access](team-access.md),
and the owner-only [Operations console](operations-console.md). Large binary
objects use [S3-compatible object storage](object-storage.md), including signed
URLs, multipart uploads, versioning, and the Group-limited external-provider
configuration. The `buckets` resource remains the small data-plane record
store described in [the data plane](data-plane.md). External object-storage
compatibility is verified with a loopback TLS S3-compatible server and AWS SDK
signature comparison in `test/e2e/s3-provider.mjs`; this is not an AWS account
test. Drizzle adapters are verified against PostgreSQL, MySQL, MariaDB, and
SQLite by the opt-in `sdk/test/drizzle-e2e.mjs`.

Web, Bot, and one-off Job services may declare persistent volumes as described
under [Available flows](#available-flows). PostgreSQL can select its private
transaction-mode PgBouncer only at Resource creation; switching an existing
database is intentionally not an in-place operation. These are local host
features, not HA, multi-node, or managed-provider guarantees.

## Operational boundary

PITR is opt-in at PostgreSQL Resource creation by setting `KNOTPLANE_PITR_ENABLED=1`. Existing databases are
not rewritten. Off-host backup copy needs the operator to configure an Agent-visible absolute directory. Treat
the copy and encryption keys as production data. Test restore before relying on a recovery policy.

The recovery monitor records service failures, low Control-plane filesystem
space, and expiry of certificates on a configured fixed ingress. It is bounded
by a sweep interval, probe limit, and socket timeout. Signed alert delivery is
allowlisted, environment-scoped, retried with suppression, and omits secret
values, Volume names, mount paths, and failure details. GitHub Actions recovery
drill evidence and the operator-bound off-host requirements are documented in
[Recovery](recovery.md).

Workers only accept owner-approved source marked `trusted: true`. They run without network access or host mounts.
They are unsuitable for public arbitrary code. A Worker may invoke only a server-resolved custom Binding. A
Capability is short-lived, exact to its Environment, Group, Audience and operation list, and cannot create or
administer Groups or grants.

Scale-to-zero retains the published route and waits for a stopped stateless Web service to wake. The first request
can incur cold-start latency. Queue consumers, bots, WebSockets, databases and shared volumes are excluded.

## Verification

`npm test` and `npm run typecheck` verify local code. `npm run test:e2e:platform` is an opt-in Docker check. It
requires `KNOTPLANE_E2E=1`, a loopback control URL, a disposable `knotplane-check*` or `knotplane-e2e*` Compose
project, and an owner-password file outside this repository with mode `0600`. It creates a unique project and
environment and leaves them available for inspection. Its final Group deletion is itself a lifecycle assertion.

`node test/e2e/scale.mjs` uses the same opt-in guard and additionally verifies that deleting a Group which owns
a replica policy removes the wake proxy and secondary replica, then restores the ordinary public route.

External evidence in this program is deliberately narrow: an owned test GitHub
repository automatic push, Draft PR Preview and closure, temporary Cloudflare
DNS/HTTPS, and Ethereal SMTP/IMAP. It does not prove custom DNS/ACME,
real-recipient mail delivery, production-host operation, or off-host disaster
recovery. Those remain separate operator validation and recovery exercises.

## External validation guides

The local and isolated checks are implementation evidence. Production evidence
uses an owner-controlled external account, host, or recipient and remains
separate from a successful local test.

- [GitHub deployment integration](github.md) describes GitHub App setup,
  private-repository import, push deployment, PR Preview, and optional Checks.
- [Recovery](recovery.md) describes encrypted backup retention and the
  operator-provided off-host mount. A real off-host recovery requires a second
  host or storage mount.
- [Ingress and TLS verification](ingress-verification.md) separates Pebble
  HTTP-01 integration and temporary public reachability from custom DNS and
  public ACME issuance.
- [Automation and mail](automation.md) separates provider acceptance and
  synthetic mailbox checks from delivery to a real recipient and an external
  webhook.

### Completed external evidence

An encrypted backup and restore was exercised between separate Lima VZ Linux
VMs and Docker daemons on one Mac, with `KNOTPLANE_OFFHOST_ALLOW_SAME_HOST` unset. The restored
database contained the snapshot rows and excluded rows written afterwards. A
Quick Tunnel returned its dynamic expected body, while a separate
Pebble/Traefik test verified HTTP-01. Ethereal accepted SMTP and IMAP returned
the same Message-ID. A temporary GitHub App installed only on the private
`Knotplane/core` repository imported `demo/` and deployed a real push.
[Draft PR #2](https://github.com/Knotplane/core/pull/2) ran the matching
preview SHA and passed its Check before closure. Closing the PR stopped the
preview and changed the Check to `cancelled` as designed. This used a
disposable Control plane and a temporary webhook tunnel. A persistent
production installation, custom DNS, delivery to a real recipient, and
recovery after loss of a physical host still need separate production checks.
