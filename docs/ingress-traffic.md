# Ingress traffic collection

Knotplane can retain anonymous, per-minute HTTP traffic aggregates for each
currently configured service. This is a local observability feature. It does
not enable blocking, filtering, WAF rules, bot decisions, or DDoS mitigation.

## What is collected

The ingress writes a deliberately restricted JSON access log. The Agent reads a
bounded time window and returns only the service route identifier, request and
status-class counts, `403` and `429` counts, response bytes, and total response
duration. Control stores those per service and minute for at most 24 hours.

It does not retain client IP addresses, request paths, query strings, headers,
cookies, request or response bodies, user agents, or application logs. Traffic
that bypasses Knotplane ingress is absent. Egress traffic is also absent.

The owner-only endpoint is:

```text
GET /api/v1/observability/traffic?serviceId=<UUID>&minutes=60
GET /api/v1/observability/traffic?serviceId=<UUID>&minutes=1440
```

Responses have `Cache-Control: no-store`. A query can only select an existing
service and never returns another service's buckets.

## Signals and states

The response marks a minute as a signal when it has at least 100 requests, 20
responses with status 403, 20 with status 429, or 10 responses with status 5xx.
Signals only show a condition worth inspecting. They do not prove that an
attack occurred. A `403` can be an intended access rule, a `429` can be an
expected application limit, and `5xx` can be an application failure.

`waiting` means no successful collection has completed. `ok` means the selected
period has no known collection gap. `partial` means the Agent reported a
bounded or truncated read that overlaps the selected period. `unavailable`
means the most recent Agent request failed. Existing retained buckets remain
visible in that state, but may be stale.

## Operation and upgrades

Control polls the local Agent about every 15 seconds. Each poll reads at most
2,001 Docker log lines and 1 MiB of their content. Ingress keeps Docker logs at
10 MiB per file with at most three files. These limits prevent the analytics
feature from exhausting host storage or Control memory. They also mean that a
busy ingress can exceed the readable history or a poll's result limit. In that
case, Knotplane marks the interval partial, and it may be unable to collect
every request. Do not use this feature as a billing counter or as proof of a
complete incident timeline.

It stores a durable exclusive cursor and updates both buckets and cursor in one
SQLite transaction, so a Control restart does not double-count a successful
batch. When a request cannot cover the requested interval or its result limit,
it declares the data incomplete and Control retains the gap marker until it
ages out of the 24-hour window.

This needs the current release composition's ingress JSON access-log settings.
After upgrading an existing installation, recreate the `ingress` Compose service
so it receives those settings. If the Agent is disconnected, inspect the
Control-to-Agent socket and ingress container state first. If a period is
`partial`, inspect the gap before using it for capacity or security decisions.
