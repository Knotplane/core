# Runtime usage

Runtime usage is scoped to the selected environment and Group. A caller never
receives another Group's sessions, files, runs, inputs, outputs, errors, or
encrypted file metadata.

`runtime / usage / list` retains the original aggregate response for existing
clients: run count, wall-time duration, succeeded count, and failed count.

For P2B metering, use `runtime / usage / report` (or `list` with
`detail: true`). It returns:

- Group totals for completed, failed, and running runs.
- The current stored byte and file totals for persisted session files.
- Per-session run totals and current stored bytes.
- A bounded, newest-first `recentRuns` list containing only run ID, session
  ID, normalized kind, outcome status, and timing. `dynamic-site` is exposed
  as the easier-to-use `site` kind; `sandbox` and `worker` retain their names.

`runtime / usage / runs` returns the same redacted persisted outcomes without
the aggregate. Both reporting actions accept `since` (milliseconds since the
Unix epoch), `limit` (1–100), and optionally `sessionId`.

The report marks every meter explicitly. Wall-clock `durationMs` comes from
the persisted runtime run outcome. `storedBytes` is the current sum of the
persisted session-file metadata; it is not historical storage traffic. CPU
time, memory attribution, and network usage are currently returned as
`available: false`, rather than being estimated. This makes the report safe to
use for observability, but not yet for resource-based billing.

No source code, command input, file contents, encrypted metadata, runtime
output, error text, or secrets are included in the usage API.
