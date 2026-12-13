# Platform API

P1D and P2 use `POST /api/v1/platform/:domain/:action`. An owner uses the
same-origin management session. An application must use a short-lived opaque
bearer capability through an operator-scoped localhost or reverse-proxy path.
It never receives an owner cookie, a Docker socket, or management networking.

Capabilities are returned once from `grants.issue`; Knotplane stores only a
hash. They are exact to one environment, group, audience, expiry and an
allowlist such as `databases.list`. An `Authorization` header never falls back
to a management cookie. It cannot administer groups or grants, reissue a
capability, or mutate a protected Environment.

Protected owner writes first return HTTP 202 with
`{approvalRequired:true,approval:{id,specHash,expiresAt}}`. Resend with the
same route and `approval`; Knotplane decrypts the stored declaration, so a
changed body cannot change the approved operation. Plans are single-use and
expire after 15 minutes.

Groups define lifecycle, ownership and a `maxResources` quota from 1 to 10,000.
They are not OS isolation. A share is same-environment, read-operation scoped,
expires, cannot be re-shared and is revoked if either group ends.

## Named application tools

`app-tools.create` registers one short-lived, named operation for one trusted
Worker in its Group. A tool fixes the Worker ID, target Resource, and one
read-only operation. The initial target allowlist is `databases.select`,
`databases.getRow`, `databases.export`, `documents.get`, `documents.export`,
`buckets.get`, and `buckets.export`.

The Worker requests it by returning the following declarative result. It cannot
choose a Resource, action, Group, environment, or another Worker.

```js
{ appTool: { name: "guild-read", input: { key: "guild-123" } } }
```

Knotplane resolves that name only when the registered Worker, source Group,
target Resource, and tool lifetime are still active. A Worker result may request
one Custom Binding or one application tool. It cannot chain both. Owner callers
or a capability with `app-tools.invoke` can invoke a tool directly. A caller in
another Group additionally needs the matching, explicit read share for that
Resource. Tool calls are audit-recorded without input values.

Tools never provide arbitrary code execution, network access, secrets, or a
write operation. Revocation, expiration, Group deletion, source Worker changes,
and Resource deletion make them unavailable before the target is dispatched.

Public static sites are served only by the cookie-free origin configured with
`KNOTPLANE_SITES_URL` and `KNOTPLANE_SITES_PORT`, defaulting to
`http://sites.localhost:4311`. The route is `/sites/<publicId>/`; it accepts
GET/HEAD at the exact site host, sets restrictive CSP and `no-store`, and has no
management routes.
