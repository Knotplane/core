# Trusted runtime and sessions

The P2 runtime is for source code explicitly marked `trusted: true` by the
project owner. It is not an endpoint for third-party or public arbitrary-code
execution. The control plane stores each revision encrypted, records its
content hash, and executes a pinned revision only through the local Agent.

Workers accept JavaScript by default. A caller may set `language: "typescript"`
for one `export default` handler. Knotplane removes only that handler's
parameter and return annotations before it stores the revision. Imports,
`require`, decorators, `enum`, `namespace`, and `declare` are rejected. The
runtime image has no package resolver or compiler, so this is deliberately a
small TypeScript convenience for trusted single-file handlers, not a general
module build pipeline.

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
- Usage reports run count and measured wall time. When Docker makes stats
  available, it records CPU deltas, maximum observed memory, and network-byte
  deltas; unavailable measurements stay explicitly unavailable. Dynamic Site renders are included in the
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
inherits the session expiry and is removed when the session closes.

For a trusted Session Worker, `sessions httpPreview` can start one approved
`node` or `npm run` command, fetch exactly one `GET` response from a selected
`127.0.0.1` port inside that same ephemeral container, and publish the captured
HTML (or escaped text) to the separate cookie-free Site origin. The command,
port, path, boot window, response size, CPU/memory/PID, and total runtime are
bounded. Docker has `NetworkMode: none`, and the container declares neither
`ExposedPorts` nor host `PortBindings`; request cookies, headers, credentials,
and host networking never reach the server. It is a one-shot, expiry-bound
static snapshot preview rather than a live URL, reusable development server,
or general proxy.

A Group Snapshot restores trusted Worker revisions, named Functions, and
non-revoked Custom Binding declarations into a fresh Group together with
Session files and data resources. Function workers and Binding targets are
matched by their immutable snapshot names inside that new Group. Grants,
capabilities, credentials, run history, outputs, and public Site URLs are not
copied. A Binding therefore receives the fresh target resource ID and cannot
retain authority over the source Group.

For a server-rendered page, the owner may call `sessions publishDynamic` for
an active session and its current trusted worker revision. It returns a
dedicated expiring `urlPath`; the Site origin accepts only GET and HEAD. Each
request gives the pinned worker one bounded `path` string—never request
headers, cookies, secrets, bindings, session files, or an environment. The
response is limited to 64 KiB of `text/html` or `text/plain`, uses a strict
no-script/frame CSP, and has a 1–4 request concurrency cap with a maximum
five-second execution time. Closing/expiry of the session or worker revokes
the endpoint immediately.

## Trusted Linux Sandbox sessions

An owner can run one approved command in a Session workspace with
`sessions/sandbox`. It accepts an optional `artifacts` list of new,
workspace-relative output paths. This is intended for a small trusted project
that needs a build or test step before its static preview is published. It is
not a public code-execution endpoint.

The current trusted Node image accepts only these argv forms:

```json
{ "command": ["npm", "run", "test"] }
```

```json
{ "command": ["node", "--test", "test.mjs"] }
```

The command is passed as an argv array. Knotplane rejects shell commands,
absolute paths, parent-directory traversal, arbitrary executables, and command
strings. Session files are restored under `/tmp/work` in a new container for
each invocation. A result includes the bounded combined stdout/stderr, exit
code, duration, and terminal state. Requested build outputs are copied back
only when the command created regular files at their declared paths. The
combined output is limited to 64 KiB. Its first 8 KiB is also stored as a
`sandbox-results/<run-id>.log` Session file for ordinary file reads and the
existing explicit static preview flow. It is recorded as a `sandbox` runtime
run, so Group usage includes it. A Session can hold at most 64 files and a
128 KiB Sandbox workspace, including results.

After a Sandbox execution, `sessions/preview` requires an explicit `paths`
list. Only these selected files are published. Build sources, `package.json`,
and Sandbox logs are never included unless an owner explicitly names them.
For example, a build that writes `index.html` can publish only that output:

```json
{ "artifacts": ["index.html"] }
```

```json
{ "paths": ["index.html"] }
```

Session files retain exact bytes. Text files continue to use `content`; write
or read a non-text file with canonical unpadded base64url in `contentBase64`.
Sandbox outputs and Preview assets use that same byte-preserving representation,
so generated images and other non-UTF-8 files can be safely used by a later
Sandbox invocation or explicitly selected for Preview. The 64 KiB per-file and
workspace limits are measured in decoded bytes, not base64 characters.

Sandbox containers have no network, host mounts, service credentials, Docker
socket, inherited environment, Linux capabilities, or restart policy. They run
as UID 1000 with a read-only root filesystem, a bounded tmpfs workspace,
CPU, memory, PID, output, and wall-time limits. The container is deleted after
the command completes, times out, or fails. Files are retained only as the
encrypted Session artifacts and can be published using the existing static
`sessions/preview` action.

The first image is the operator-selected trusted Node image used by Workers.
It is not a general image selector. Package installation requires a separately
approved image or artifact flow because Sandbox networking is disabled.

When Control starts, it marks work that was still `running` under the prior
Control process as failed and clears Dynamic Site in-flight reservations once.
This releases capacity after a process restart while leaving current-process
requests untouched. A render rechecks the Site, Worker, Session, and Group
immediately before returning its body. If any became unavailable during the
isolated render, the request returns no content.

`snapshots create` includes currently active worker code, approved Session
files, explicitly registered functions, and unexpired custom bindings in
addition to data resources. `snapshots restore` requires a fresh
same-environment group, creates new worker/session IDs, and preserves only
unexpired lifetimes. Bindings are recreated only when their target data
resource was restored into that new group; they never retain the source
resource ID. It restores neither run history, capabilities/grants, environment
variables, nor credentials. Every restored resource is registered as a new
owned group member, so normal group quotas and sharing rules apply.

For a local verification, run:

```sh
npm run typecheck
node --test --experimental-strip-types test/runtime.test.ts
```

Docker verification uses a trusted fixture that returns JSON. Confirm the
created container labels include the active `io.knotplane.instance-id`,
`NetworkMode` is `none`, `ReadonlyRootfs` is enabled, `CapDrop` contains
`ALL`, and the container is deleted after the result is recorded.
