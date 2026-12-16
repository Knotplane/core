# Event streams, pipelines, and analytics

The `streams`, `pipelines`, and `analytics` Platform domains provide durable,
Group-scoped event processing. They use the ordinary Platform owner/capability
boundary; a Group cannot publish to, subscribe to, or inspect another Group's
stream.

`streams/create` takes a name, optional `retentionMs` (one minute to 30 days),
and an optional field schema. Schema fields declare `string`, `number`,
`boolean`, `object`, or `array`, plus whether the field is required.
`streams/publish` stores a validated object with an optional idempotent
`sourceId`. Invalid bodies go to the stream's durable dead-letter store rather
than being exposed to subscribers. Use `streams/deadLetters` to inspect that
bounded diagnostic data.

Every `streams/subscribe` creates its own durable offset. `streams/consume`
does not advance it; `streams/ack` advances only that subscriber, and
`streams/replay` moves it back to a requested sequence. Therefore two workers
can consume a stream independently, restart safely, and replay retained data.
Expired events are removed by the scheduler after the stream's retention
window, so a replay can only see retained events.

An owner creates a `pipelines` resource from one stream to a same-Group data
resource:

```json
{
  "name": "orders-to-documents",
  "streamId": "...",
  "transform": {
    "select": ["id", "amount"],
    "rename": { "amount": "total" },
    "defaults": { "source": "orders" }
  },
  "sink": { "domain": "documents", "resourceId": "..." }
}
```

`sink.domain` is `documents` or `buckets`. `pipelines/run` applies the
declarative transform, then calls the existing public data-plane API with the
caller's original Group context. It never writes SQL directly to a target, and
therefore cannot elevate a Pipeline into another Group. Transform/output errors
are persisted as stream dead letters. Each Pipeline records an event delivery
key before it is counted, so retries do not duplicate its sink output or its
analytics counter.

`analytics/query` returns bounded, minute-bucketed event counts for one
Pipeline or the current Group. Queries require a range no longer than the
maximum retention period and a limit of at most 1,000 points. Creates, publishes,
subscriptions, acknowledgements, pipeline runs, and cleanup are audit logged.
Deleting or expiring a Group removes only that Group's streams, subscribers,
pipelines, offsets, dead letters, analytics rows, and Group memberships.

Verify locally with:

```sh
node --test --experimental-strip-types test/event-streams.test.ts
```
