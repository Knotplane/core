# Service Binding RPC (P2E–P2I)

P2E–P2I extend the completed P0A–P2D control plane with an opt-in typed RPC
Service Binding. The ordinary HTTP Service Binding contract remains available;
RPC does not replace private DNS or add a public endpoint.

## Position in the platform

Today, services in the same Environment can use private DNS with no Binding. An
optional HTTP Service Binding targets a same-Environment `web` service and
generates `services.ALIAS.fetch(path)`. It supplies an internal URL without
forwarding cookies or authorization headers.

The RPC transport is an additional, named Service Binding. It lets a
service publish an explicit contract and lets an authorized caller receive a
generated client such as `env.BOT.getGuild(guildId)`. It may target an existing
`web` or `bot` service. HTTP, private DNS, and existing resource Bindings keep
their current roles.

Dynamic Worker custom Bindings stay separate. They dispatch fixed data-plane
actions for trusted Workers. Service RPC invokes methods published by an
application service contract.

## P2E — contract, transport, and generated client (implemented)

An application declares method names, input and output schemas, error shape,
contract version, timeout, and concurrency policy. The generated caller client
validates its contract at build time and sends requests only through the
Environment-private transport. It contains neither an owner credential nor a
service secret.

Existing generated names keep their meaning. An RPC Binding cannot overwrite a
resource Binding, HTTP Service Binding, private-service helper, or generated
environment property. A collision is a configuration error.

The contract, private transport configuration, generated client, and fixture
are implemented for eligible user workloads with the P2F boundary below.

Done when the fixture can publish a versioned contract and generate a typed
client over the private network. Generation, contract mismatch, name collision,
timeout, and invalid input/output cases are covered by tests.

## P2F — authorization and execution boundary (implemented)

The receiver enforces the allowed-method list for every request. Knotplane
authenticates the calling service with an Environment-scoped identity and
short-lived, target- and method-limited credentials. It validates input before
dispatch and output before returning it, enforces timeout and concurrency
limits, records an audit event, and rejects cross-Environment use.

The transport dispatches only the registered contract method. It never executes
source, `eval`, caller-selected handlers, or arbitrary routes. Credentials and
request values are not written to audit logs.

Mutating calls require an explicit idempotency policy and are never silently
retried. Service authentication does not prove that an end user may operate a
Guild, document, or other business object. The receiving application still
performs that authorization, or verifies a separately signed user principal.

Done when denial, expiry, target mismatch, method mismatch, validation failure,
timeout, concurrency saturation, and secret-redaction behavior have automated
tests, including a Docker path where identities are issued and checked.

## P2G — configuration and Canvas (implemented)

Canvas shows only same-Environment `web`/`bot` contracts that are currently
available to the selected caller. The RPC tab on a service selects a target,
alias, contract version, and one or more methods; it never accepts an IP, URL,
credential, or handwritten binding JSON. Provider editing uses fields for the
port, version, method schemas, timeout, concurrency, mutation/idempotency and
declared routing. It creates a normal Change; protected Environments stay
staged for approval, while unprotected Environments apply that Change normally.

`POST /api/v1/services/:id/rpc/plan` accepts only `{rpc?,rpcBindings?}`.
Omission retains that field and explicit `null` removes it. The operation
snapshots the remaining service declaration, so ordinary service edits and
HTTP/resource Binding edits retain RPC declarations. `GET
/api/v1/services/:id/rpc/usage` returns receiver-authenticated method usage.

The same declaration is available through the API, `knotplane rpc plan` / `rpc
usage`, the project configuration file, and the generated SDK client. The SDK
generation exposes only the methods selected on the caller Binding.

Done when a permitted binding can be planned, approved where required,
applied, regenerated, and removed consistently across Canvas, API, CLI, and
the generated SDK. An unpermitted method or target must never appear as a
usable client method.

## P2H — routing adapters (implemented contract boundary)

Routing stays generic. A contract may select a declared partition key or an
explicit target instance only when the target service exposes that capability.
The first adapter will support Discord.js shard IPC with registered message
handlers. It replaces `broadcastEval` for the supported methods. It does not
run caller-supplied JavaScript.

The initial Cube integration is read-only `getGuild` and `getStats`. A shard
adapter must preserve correlation IDs, validate every IPC message, bound wait
time, and return an explicit unavailable or partial result for a restarting or
missing shard. Broadcast is opt-in, has a bounded fan-out, and reports partial
failures. It is not automatically retried for mutating methods.

Done when generic single-target routing and Discord guild-to-shard routing are
tested, with restart, timeout, partial-broadcast, and invalid-message cases.

## P2I — operations and compatibility (implemented)

RPC records method-level call count, latency, timeout, saturation, and error
class without recording secret values or request bodies. Contract releases use
compatible version checks. A caller can remain on an earlier compatible
contract while a newer one is introduced. Removing a version follows the
ordinary Change, approval, audit, and rollback model.

Receiver applications emit signed, fixed-shape audit records. Control collects
them periodically and on an owner usage read, verifies the receiver key, and
deduplicates by record ID before aggregating them. Collection deliberately
reads at most the Agent's latest 1,000 container-log lines per receiver. It is
therefore operational telemetry rather than an archival audit trail: operators
should export container logs if a receiver can emit more than that window
between collections or while Control is offline.

Done when the operational view distinguishes caller, target, contract version,
and outcome; compatibility and rollback are tested; and the service remains
recoverable after Control or Agent restart.

## Operating a contract

1. Select a `web` or `bot` service in Canvas, open **RPC**, and choose **RPCを公開**.
   Set a dedicated port (for `web`, it cannot equal the public HTTP port), a
   version such as `v1`, and the methods that service intentionally exposes.
2. Select the caller service, choose **RPC Clientを追加**, then choose a visible
   target/version and the exact methods needed. Alias collisions with resource
   or HTTP bindings are rejected before the Change is made.
3. Apply the normal Change, or approve it first in a protected Environment.
   Removing a version, changing a method incompatibly, changing a provider
   port, or removing a provider while callers still use it is rejected.
4. Use **Receiverの利用状況** to load aggregate caller/target/version/method,
   outcome, count, and duration. Request bodies, response bodies, tokens and
   secret keys are not shown.

The runtime injects only `KNOTPLANE_RPC`, with Environment-local target
identity, port, contract methods and short-lived method grants. It uses
`http://<service>.knotplane.internal:<port>` inside the existing Environment
network. No long-lived RPC key is stored in generated source, request output,
or logs. Audit lines are signed and invalid, foreign, duplicate, or malformed
lines are ignored. Receiver service identity is not end-user authorization:
the application must still check that its own user may access a Guild,
document, or other business object.

## P3 boundary

P2E–P2I initially use the same single-host, Environment-private network as the
rest of P2. Multi-node routing, regional placement, and distributed RPC
availability follow P3's node and failure model.
