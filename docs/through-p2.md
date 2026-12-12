# P1B–P2 delivery boundary

Knotplane P1B–P2 is a single trusted Docker host control plane. An Environment has one private network.
Every service in that Environment can resolve other services by name. Bindings simplify credentials and service
URLs, while Group, Capability, and Share govern the lifecycle and permitted platform operations.

## Available flows

- P1B creates encrypted logical PostgreSQL backups, Recovery policies, restart actions, pre-deploy checks,
  signed allowlisted alert requests, and opt-in PostgreSQL PITR baselines and restores into a fresh Environment.
- P1C provides durable Queue messages with lease/ack/DLQ behavior, UTC Cron, and static Sites.
- P1D provides Group-owned Micro DB, Document, Bucket, static Site, and Snapshot resources. Restoring a
  Snapshot creates fresh resources in a fresh Group and does not clone grants or capability tokens.
- P2A–P2C provide trusted dynamic Workers, Sessions, custom bindings, scoped capabilities, sharing, usage,
  Dynamic Sites, Actor and Workflow state, declarative templates, hybrid Mail, plugins, connection metadata,
  and a read-only-by-default stdio MCP endpoint.
- P2D provides replica management and scale-to-zero for eligible public stateless Web services.

## Operational boundary

PITR is opt-in at PostgreSQL Resource creation by setting `KNOTPLANE_PITR_ENABLED=1`. Existing databases are
not rewritten. Off-host backup copy needs the operator to configure an Agent-visible absolute directory. Treat
the copy and encryption keys as production data. Test restore before relying on a recovery policy.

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
