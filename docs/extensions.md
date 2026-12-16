# Plugins, MCP, and AI change planning

P2C extensions use the authenticated Platform route. They are declarative
metadata and do not add executable code, arbitrary HTML, a shell command, an
unbounded network transport, or an owner credential to the Control Plane.

## Plugins

`plugins/install` accepts a pinned semantic version and a manifest with the
fixed API version `knotplane.platform/v1`. A manifest may declare only these
operations:

| Operation               | Effect                                                            |
| ----------------------- | ----------------------------------------------------------------- |
| `documents.get`         | Read a record owned by the current group                          |
| `documents.listRecords` | List records owned by the current group                           |
| `documents.put`         | Write an optimistic-concurrency record owned by the current group |
| `buckets.get`           | Read an object owned by the current group                         |
| `buckets.listRecords`   | List object metadata owned by the current group                   |
| `queues.send`           | Send an idempotent message to a queue owned by the current group  |

`plugins/invoke` can only use an operation declared by the installed manifest.
The caller's Environment and Group are forced into the delegated request, so a
plugin cannot choose a foreign resource by changing an alias or payload.
Disable preserves the descriptor and connection metadata but stops invocation.
Enable restores only the declared operations. Plugins do not execute a package
inside the control plane.

`plugins/connect` stores opaque provider configuration encrypted in the Control
Plane and returns metadata only. This import does not open a network connection
or grant provider access. `plugins/detach` removes the local encrypted config
and reference without issuing a delete request to the external provider.

An integration can declare `provider: { inspect: true }` in its manifest. An
owner may then call `plugins/inspect` with that plugin and one of its connected
provider records. The encrypted connection configuration must contain only an
HTTPS `endpoint` and an optional `token`. Its hostname must appear in the
operator-owned `KNOTPLANE_PROVIDER_INSPECT_HOSTS` allowlist. Knotplane sends a
bounded JSON inspection request, follows no redirect, times out after ten
seconds, and returns a size-limited response with credential-shaped fields
removed. It never issues create, update, or delete requests to the provider.
The endpoint and token never appear in state, audit records, or the returned
inspection metadata.

A manifest may additionally declare `provider: { manage: true }`. Owner-only
`plugins/provision`, `plugins/providerUpdate`, and `plugins/providerDelete`
then call the same encrypted connection endpoint with a bounded JSON request.
The endpoint must be HTTPS, must be in
`KNOTPLANE_PROVIDER_MANAGE_HOSTS`, follows no redirects, and times out after
ten seconds. A create response must contain an `externalRef`. Connections made
by `plugins/connect` are always `imported`, while provisioning creates a
`managed` connection. Knotplane refuses to update or delete imported resources
through a Provider API. A successful managed delete detaches the local record
and erases the endpoint token.

Before a managed create leaves Knotplane, Control stores one encrypted pending
intent keyed by the Plugin, Environment, Group, connection name, and a digest
of its configuration and payload. A retry with the same content reuses the
intent's `Idempotency-Key` HTTP header; a request with different content for
the same pending name is rejected before it reaches the provider. The provider
must treat that header as an idempotency key and return the same `externalRef`
when replaying a create after a client timeout or lost response. On success,
the managed connection and completed intent are recorded atomically. Deleting
then re-creating a managed connection creates a fresh intent and key. Pending
request material remains encrypted and is never returned in state, audit, or
errors.

Managed deletes follow the same durable pattern. Before Control contacts a
provider it stores an encrypted delete intent bound to the exact local
connection ID, external reference, and delete payload, then sends that
intent's fixed `Idempotency-Key`. A lost response, Control restart, or local
SQLite failure leaves the connection attached and the delete intent pending;
retrying the identical delete resumes with the same key. While deletion is
pending, update and create/re-create for that name are rejected. Provider
success detaches the exact old connection, clears its create intent, and marks
the delete intent completed in one SQLite transaction. A delayed replay for an
old connection cannot detach a newer connection with the same name.
Only a pending delete intent retains its encrypted provider configuration and
payload. Completion irreversibly tombstones those fields (and the obsolete
external reference) in the same transaction; startup applies that repair to
completed intents created by earlier Control versions. A completed replay
therefore needs no credential decryption.

Provider inspection, lifecycle, and remote AI-planner responses are bounded
while streaming even when `Content-Length` is missing or false. Knotplane
rejects malformed lengths, cancels oversized streams before retaining them,
requires valid UTF-8 JSON, and follows no redirect.

## MCP and AI

`mcp/list` advertises the small tool catalog. `mcp/inspect` supports only
Environment, Service, and Resource metadata scoped to the request's current
Environment. It never returns variables, bindings credentials, connection
configuration, code revisions, or secret values.

`mcp/propose` creates an ordinary Knotplane Change using the current
Environment. It rejects variable and credential-shaped fields. The result is a
draft Change ID and spec hash. It never approves, applies, restarts, rolls
back, or deletes a resource. In a protected Environment, both the Platform
proposal and the resulting Change retain their existing approval requirements.

`mcp/ai_propose` accepts a bounded natural-language request and creates the
same draft Change. It remains owner-only and never approves, applies, restarts,
rolls back, or deletes anything. Requests that contain credential-shaped terms
are rejected before a planner sees them. The prompt includes only the selected
Environment's safe metadata, service summaries, and resource summaries.

For an external planner, the operator sets all of the following on the Control
Plane. The endpoint must be HTTPS and its hostname must appear in the allowlist.

```text
KNOTPLANE_AI_PLANNER_URL=https://planner.example/plan
KNOTPLANE_AI_PLANNER_HOSTS=planner.example
KNOTPLANE_AI_PLANNER_TOKEN=operator-managed-secret
```

The planner must return only JSON in this shape. Knotplane rejects all other
fields, validates the proposed declaration through the ordinary Change planner,
and records only a request hash and byte count in audit history.

```json
{
  "payload": {
    "resources": [],
    "services": [],
    "actions": []
  }
}
```

`KNOTPLANE_AI_PLANNER_ADAPTER=deterministic` enables a small local adapter for
tests and demonstrations. It accepts only a web-service request in the form
`create web NAME using image IMAGE on port PORT`, or `create postgresql resource
NAME` and `create valkey resource NAME`. It is not a general language model.

An MCP stdio adapter should map these calls directly:

| MCP tool                        | Platform action                          |
| ------------------------------- | ---------------------------------------- |
| `knotplane_environment_inspect` | `mcp/inspect` with `environment.inspect` |
| `knotplane_services_list`       | `mcp/inspect` with `services.list`       |
| `knotplane_resources_list`      | `mcp/inspect` with `resources.list`      |
| `knotplane_changes_plan`        | `mcp/propose`                            |
| `knotplane_ai_changes_plan`     | `mcp/ai_propose`                         |

Capability tokens remain exact Environment and Group scoped. They can invoke a
declared plugin operation only after the token permits `plugins.invoke`; they
cannot install plugins, import a provider configuration, issue another token,
or create executable source code.
