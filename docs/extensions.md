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

An MCP stdio adapter should map these calls directly:

| MCP tool                        | Platform action                          |
| ------------------------------- | ---------------------------------------- |
| `knotplane_environment_inspect` | `mcp/inspect` with `environment.inspect` |
| `knotplane_services_list`       | `mcp/inspect` with `services.list`       |
| `knotplane_resources_list`      | `mcp/inspect` with `resources.list`      |
| `knotplane_changes_plan`        | `mcp/propose`                            |

Capability tokens remain exact Environment and Group scoped. They can invoke a
declared plugin operation only after the token permits `plugins.invoke`; they
cannot install plugins, import a provider configuration, issue another token,
or create executable source code.
