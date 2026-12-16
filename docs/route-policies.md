# Route access, limits, and cache

Route policies put a managed ingress proxy in front of a public Web service. The
proxy is selected as the Traefik target, so a service domain cannot bypass a
configured route policy. It only forwards to that service's current revision
alias on the same environment network; it is not a general-purpose proxy.

Use the platform domains below with `environmentId`, and optionally `groupId`:

- `access.create` / `access.update`: `serviceId`, `pathPrefix`, `mode` (`public`
  or `member`), plus optional `rateLimitId` and `cachePolicyId`.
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
`Vary`, `Cache-Control: private` or `no-store` are passed through and not
retained. Cache keys contain the route policy, epoch, path, and query string.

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
