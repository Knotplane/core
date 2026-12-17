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

`cron/create` has `name`, `queueId`, `body`, a five-field cron expression, and
an IANA `timezone`, which defaults to `UTC`. It accepts numbers, ranges, comma
lists, and steps in each field. For example, `0 9 * * 1-5` with
`Asia/Tokyo` creates one weekday morning queue message in that timezone. The
scheduler records each UTC minute slot before it emits the queue message,
preventing duplicate delivery during a control-plane restart. Day-of-month and
weekday use the usual cron rule. When both are specific, either match runs the
schedule.
`cron/run` is the explicit manual trigger and `cron/list` gives run state.

`actors/call` stores state by `name` and `key`. A write may include `revision`.
It rejects a stale revision, which gives callers optimistic concurrency instead
of silently overwriting actor state. `actors/scheduleAlarm` persists a due time
and payload for one Actor. `actors/receiveAlarms` leases due alarms, and
`actors/ackAlarm` completes that exact lease. Expired leases return to the
scheduled state after a Control restart. This is a durable pull alarm for an
Actor consumer. It does not run application code inside the Control Plane.

`workflows/start` accepts a bounded `steps` list. Queue steps send with a
workflow-step idempotency key, sleep steps persist a wake time, and complete is
terminal. The scheduler resumes elapsed waits after a restart and advances one
step at a time. A failed step has bounded retries before the workflow becomes
failed. `resume`, `wait`, `complete`, and `cancel` remain available for an
operator-controlled workflow. `workflows/events` returns the durable lifecycle
events for that scoped workflow. Event details contain scheduling metadata and
failure classes. They do not contain queue or workflow bodies.

## Templates

Templates are supplied by the separately versioned
[`Knotplane/templates`](https://github.com/Knotplane/templates) catalog. Core
vendors a reviewed catalog revision in `src/bundled/templates`, so an operator
does not build the catalog repository independently. `templates/catalog` lists
the bundled entries and `templates/createFromCatalog` stores a selected entry
as a local template. The initial catalog contains only a supported Docker-image
source. Git copying, existing-Git registration, and OCI digest selection are
not represented as available operations.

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

Providers that offer delivery webhooks may use the public callback adapter.
It accepts an exact JSON body at `/api/v1/webhooks/mail/provider`, with
`mailId`, `eventId`, and one of `delivered`, `bounced`, or `complained`. Set
`KNOTPLANE_MAIL_PROVIDER_WEBHOOK_SIGNING_KEY` to a dedicated value of at least
32 characters and send its HMAC-SHA256 hex digest over the raw request bytes in
`x-knotplane-signature`. The callback resolves the Environment and Group from
the mail ID, so a provider never chooses the target scope. Its event ID is
idempotent. Bounces and complaints add a hashed recipient to the scoped
suppression list, so later sends are rejected until an operator calls
`mail/unsuppress`.

Inbound providers may use `/api/v1/webhooks/mail/inbound` with a JSON body
containing `mailboxId`, an idempotent provider `eventId`, message metadata,
and optionally an owned `queueId`.
It uses the separate `KNOTPLANE_MAIL_INBOUND_SIGNING_KEY` and the same raw-body
signature header. Both callback secrets are operator settings, are never shown
by the Control API, and must be rotated at the provider and Control together.
Both public callbacks accept only JSON UTF-8 bodies up to 256 KiB. Declared
`Content-Length` is treated as an early check, not proof: missing lengths are
streamed and counted, malformed lengths are rejected, and an over-limit stream
is cancelled before its full body is retained. The HMAC is verified over the
unchanged valid UTF-8 request bytes.
The authenticated `mail/providerEvent` and `mail/inbound` actions remain useful
for a private adapter that has already verified provider credentials.

`mail/backup` exports mailbox settings and messages without its inbound token or
provider credentials. `mail/restore` always requires a new inbound token and
restores into the target group. `npm run test:e2e:mail-provider` is an opt-in,
local HTTPS integration test. It generates a temporary certificate, trusts it
only in its child process, and never contacts a public provider or recipient.

`npm run test:e2e:ethereal` is a separate opt-in smoke test. It requires
`KNOTPLANE_ETHEREAL_E2E=1` and an absolute
`KNOTPLANE_ETHEREAL_HELPER_DIR` containing test-only `nodemailer` and
`imapflow`. It creates one Ethereal test account, accepts one exact synthetic
message through a loopback HTTPS adapter, confirms the provider receipt and
IMAP visibility, then proves Knotplane's authenticated inbound Mail API. It
does not send to a real recipient or log credentials, addresses, or preview
URLs.
