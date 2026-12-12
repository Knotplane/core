# Trusted runtime and sessions

The P2 runtime is for source code explicitly marked `trusted: true` by the
project owner. It is not an endpoint for third-party or public arbitrary-code
execution. The control plane stores each revision encrypted, records its
content hash, and executes a pinned revision only through the local Agent.

`workers create` receives a base64url JavaScript expression that evaluates to
an async function. For example, the source below is encoded before it is sent.

```js
async (input) => ({ greeting: `hello ${input.name}` })
```

Runtime actions use `POST /api/v1/platform/{domain}/{action}` with an owner
session or a scoped capability. Domains are `workers`, `sessions`,
`functions`, `usage`, and `bindings`.

- Workers have encrypted, immutable revisions. `workers run` accepts an
  optional revision ID, so an old request never silently executes a new edit.
  A worker has a `maxConcurrent` ceiling (1–8); a group is also capped at
  eight active executions.
- Sessions are durable metadata for development work. Their state is
  `ready`, `running`, `paused`, `completed`, `closed`, or `expired`.
- Functions are named one-shot entry points backed by one worker.
- Custom bindings are owner-created, bound to one existing resource and one
  allow-listed data-plane method. They cannot grant resource creation, raw
  network access, credentials, or a caller-chosen target. A revoked or
  expired binding cannot be resolved or dispatched. Trusted source may return
  `{ binding: { bindingId, input } }`; the control plane validates that exact
  worker and dispatches only the predeclared operation.
- Usage reports run count and measured wall time. It does not claim per-run
  host CPU or memory attribution. Dynamic Site renders are included in the
  same Group-scoped totals. Their URL path, response, headers, and cookies are
  never recorded as metering data.

Every run creates a short-lived Docker container using
`node:24.15.0-bookworm-slim`, or the operator-configured
`KNOTPLANE_RUNTIME_IMAGE`. The container runs as UID 1000 with no Docker
socket, host mount, inherited environment, service credentials, network,
Linux capabilities, or restart policy. It has a read-only root filesystem,
small `/tmp`, memory, CPU, PID, wall-time, input, source, and output limits.
The Agent removes the container after completion and cleans up only containers
that carry the current Knotplane instance ID.

The API accepts source only as `code` base64url. The Canvas and SDK should
perform that encoding, so an operator never has to type it manually.
`sessions preview` publishes `html` or saved session files (which must include
`index.html`) as an isolated static Site and returns its `urlPath`. The Site
inherits the session expiry and is removed when the session closes; it cannot
expose an arbitrary process port.

For a server-rendered page, the owner may call `sessions publishDynamic` for
an active session and its current trusted worker revision. It returns a
dedicated expiring `urlPath`; the Site origin accepts only GET and HEAD. Each
request gives the pinned worker one bounded `path` string—never request
headers, cookies, secrets, bindings, session files, or an environment. The
response is limited to 64 KiB of `text/html` or `text/plain`, uses a strict
no-script/frame CSP, and has a 1–4 request concurrency cap with a maximum
five-second execution time. Closing/expiry of the session or worker revokes
the endpoint immediately.

When Control starts, it marks work that was still `running` under the prior
Control process as failed and clears Dynamic Site in-flight reservations once.
This releases capacity after a process restart while leaving current-process
requests untouched. A render rechecks the Site, Worker, Session, and Group
immediately before returning its body. If any became unavailable during the
isolated render, the request returns no content.

`snapshots create` includes currently active worker code and approved session
files in addition to data resources. `snapshots restore` requires a fresh
same-environment group, creates new worker/session IDs, and preserves only
unexpired lifetimes. It restores neither bindings, functions, run history,
capabilities/grants, environment variables, nor credentials. Every restored
resource is registered as a new owned group member, so normal group quotas and
sharing rules apply.

For a local verification, run:

```sh
npm run typecheck
node --test --experimental-strip-types test/runtime.test.ts
```

Docker verification uses a trusted fixture that returns JSON. Confirm the
created container labels include the active `io.knotplane.instance-id`,
`NetworkMode` is `none`, `ReadonlyRootfs` is enabled, `CapDrop` contains
`ALL`, and the container is deleted after the result is recorded.
