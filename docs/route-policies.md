# Route access, limits, and cache

Route policies put a managed ingress proxy in front of a public Web service. The
proxy is selected as the Traefik target, so a service domain cannot bypass a
configured route policy. It only forwards to that service's current revision
alias on the same environment network; it is not a general-purpose proxy.

Use the platform domains below with `environmentId`, and optionally `groupId`:

- `access.create` / `access.update`: `serviceId`, `pathPrefix`, `mode` (`public`
  or `member`), plus optional `rateLimitId`, `cachePolicyId`,
  `sensitivePathAction` (`detect` or explicit `block`), and
  `maxConcurrentRequests` (1–10,000). On creation, omitted settings use
  detection and no concurrency limit. On update, omitted settings retain their
  current values. Send `detect` or `null` explicitly to remove blocking or a
  concurrency limit.
- `access.issue`: `policyId`, `userId`, optional `ttlSeconds` (60–3600). It
  returns a short-lived bearer token. Deliver it through a trusted login or SSO
  integration; the proxy never receives the Knotplane dashboard cookie.
- `rate-limits.create` / `update`: `serviceId`, `name`, `limit`,
  `windowSeconds`, `key` (`ip`, `token`, or `user`). Excess calls return `429`
  with `Retry-After`; counter keys include the route policy so unrelated routes
  do not share a budget.
- `http-cache.create` / `update`: `serviceId`, `name`, `ttlSeconds`;
  `http-cache.purge` increments its cache epoch and recreates the proxy
  configuration.

Cache is deliberately conservative: only unauthenticated, cookieless
`GET`/`HEAD` requests on a public route are eligible. Replies with `Set-Cookie`,
`Vary`, `Cache-Control: private`, `no-cache`, or `no-store` are passed through
and not retained; a request that asks for `no-cache`/`no-store` is also always
a pass-through. `Range`/`If-Range` requests and `206`/`Content-Range` replies
also bypass both cache reads and writes. Cache keys contain the route policy, epoch, public host, path,
and query string. Entries are LRU-bounded (1,024 entries and 2 MiB per reply),
and an oversized reply streams in full without caching rather than being
truncated. Rate-limit identities are likewise bounded in memory. `HEAD` never
returns a cached response body.

## Request safeguards

Every Route Access policy detects requests for `.env` and `.git` paths,
including bounded percent-encoded forms. Detection is the default and leaves
the request behavior unchanged. The proxy reports only a rate-limited policy
identifier and count, never the path, client address, headers, query, or token.
Set `sensitivePathAction` to `block` only after reviewing the service's
expected paths. It then returns `403` before the request is forwarded.

`maxConcurrentRequests` is also off by default. When set, it limits in-flight
requests for that route policy and returns `429` when full. The reservation is
released on normal completion, upstream failure, or client disconnect. These
safeguards are local ingress controls. They do not inspect application bodies,
classify SQL injection, or protect a host whose network bandwidth is already
exhausted.

## Ingress ownership and scaling

Route Access and scale-to-zero each replace the service's public ingress
target, so they are deliberately mutually exclusive. Enabling either one
atomically reserves that service's ingress owner; an active scale policy blocks
Route Access creation, and an active route policy blocks scaling. Removing a
policy releases its reservation only after its Agent transition has completed.

Older installations may contain both records. In that recovery case Knotplane
re-synchronizes the Route Access proxy first and then removes the scale record;
it never restores a direct/wake route while member access exists. The same
fail-closed order is used for scale-policy and Group cleanup. Remove Route
Access first only when intentionally returning the service to ordinary public
ingress.

The service receives neither ingress `Authorization` nor any cookies. Member
tokens are HMAC-signed by Control, include the target route policy and expiry,
and are verified before the upstream request is created. Create/update/delete
actions are normal protected-environment Platform writes and therefore require
the existing approval flow when applicable.

For Knotplane's own team login, `POST /api/v1/route-access/token` exchanges the
signed-in session for a token. It takes `policyId` and optional `ttlSeconds`,
requires same-origin requests, and verifies that the session has at least viewer
access to the policy environment before issuing a token with that session's user
ID. It cannot grant dashboard-owner privileges to a member.
