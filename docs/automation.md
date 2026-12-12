# Automation resources

Automation resources are scoped to one Environment and Resource Group. They use
the authenticated Platform API and inherit its group capability checks. A token
for one group cannot receive, acknowledge, read, or create work in another
group.

When a group expires or is deleted, the platform calls `removeGroup` to remove
only its queues, messages, schedules, actors, workflows, templates, mailboxes,
and mail records. It does not remove resources owned by another group.

`POST /api/v1/platform/<domain>/<action>` receives `environmentId`, an optional
`groupId`, and the action-specific JSON below. List calls return metadata only.
Message bodies, mail bodies, provider credentials, and inbound tokens are never
included in list responses or audit records.

## Queues

`queues/create` accepts `{ "name": "jobs" }`. `queues/send` accepts
`queueId`, `body`, and optional `idempotencyKey`. A duplicate key returns the
original message. `queues/receive` creates a lease token, defaulting to thirty
seconds. `queues/ack` and `queues/nack` require that token, so a consumer with
an expired lease cannot acknowledge a message leased to a newer consumer. They
apply bounded exponential
backoff, then sends the fifth failed attempt to the dead-letter state.
`queues/replay` requeues the dead-letter state after an operator action.

Messages are at-least-once. Consumers need to make their work idempotent. The
current local implementation limits an outstanding queue to 10,000 messages and
a body to 256 KiB. A control-plane restart returns expired leases to ready.

## Cron, actors, and workflows

`cron/create` has `name`, `queueId`, `body`, and a UTC minute interval such as
`*/5 * * * *`. The scheduler records the UTC slot before it emits the queue
message, preventing duplicate delivery during a control-plane restart.
`cron/run` is the explicit manual trigger and `cron/list` gives run state.

`actors/call` stores state by `name` and `key`. A write may include `revision`.
It rejects a stale revision, which gives callers optimistic concurrency instead
of silently overwriting actor state.

`workflows/start` accepts a bounded `steps` list. Queue steps send with a
workflow-step idempotency key, sleep steps persist a wake time, and complete is
terminal. The scheduler resumes elapsed waits after a restart and advances one
step at a time. A failed step has bounded retries before the workflow becomes
failed. `resume`, `wait`, `complete`, and `cancel` remain available for an
operator-controlled workflow.

## Templates

`templates/create` stores a concrete Changes payload with resources, services,
and actions. Literal `variables` are rejected, so templates do not become a
secret store. `templates/plan` passes that payload to the ordinary Changes
planner with the caller's Environment forced into it. Protected Environments
therefore still require the regular approval and spec-hash flow.

## Hybrid mail

`mail/create` creates a mailbox with `allowedFrom` and an `inboundToken`.
Only the SHA-256 digest of the inbound token is stored. `mail/send` accepts a
sender on the allowlist and can use an idempotency key. It records `disabled`
when an operator has not configured delivery. `mail/inbound` checks the mailbox
token, stores an inbound record, and may forward a metadata message to a queue
in the same group.

Outbound delivery is disabled by default. To enable it, set the following in
the Control service's operator environment, not in an application Variable.

```text
KNOTPLANE_MAIL_PROVIDER_URL=https://mail-provider.example/send
KNOTPLANE_MAIL_PROVIDER_TOKEN=provider-secret
```

The endpoint must be HTTPS. The scheduler POSTs a structured message for
accepted outbound mail, uses a 10 second timeout, rejects redirects, and sends
the Knotplane mail ID as `Idempotency-Key`. A single Control process claims one
mail before contacting the provider, so overlapping scheduler ticks do not send
it twice. A request interrupted by a process restart is retried after a short
lease. The provider should honour `Idempotency-Key`, since a timeout after it
accepts a request cannot prove whether the provider received it.

HTTP 2xx changes a message to `accepted_by_provider`. This confirms only that
the configured provider accepted the request. It is not proof that the final
recipient received the mail. Providers that expose recipient delivery events
need a separate, authenticated integration before that outcome can be recorded.
Provider failure changes a message to `failed`; `mail/retry` places it back into
`accepted` after operator configuration is present. Deleted or expired Groups
cancel queued outbound mail before a provider request is started.

`mail/backup` exports mailbox settings and messages without its inbound token or
provider credentials. `mail/restore` always requires a new inbound token and
restores into the target group. `npm run test:e2e:mail-provider` is an opt-in,
local HTTPS integration test. It generates a temporary certificate, trusts it
only in its child process, and never contacts a public provider or recipient.
