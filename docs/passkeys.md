# Passkeys

Knotplane keeps password setup/login/logout as a recovery path and adds owner-only
WebAuthn passkeys. Registration and removal require the current owner session,
same-origin browser request, and password confirmation. Authentication is
discoverable: the browser selects a resident credential without an account-name
field.

## Configure the relying party

Set both variables for every non-loopback deployment. Do not derive these from
`Host`, `X-Forwarded-Host`, or another request header.

```sh
KNOTPLANE_WEBAUTHN_ORIGIN=https://control.example.com
KNOTPLANE_WEBAUTHN_RP_ID=control.example.com
KNOTPLANE_WEBAUTHN_RP_NAME=Knotplane
```

The configured origin must be an HTTPS origin without a path, query, fragment,
or credentials, and the RP ID must match that host or a registrable suffix of
it. `localhost` and `127.0.0.1` may use HTTP for development. The bundled
Compose file explicitly defaults to `http://localhost:4310` and `localhost` so
the local dashboard works while the container still binds on `0.0.0.0`.

## Ceremony and data handling

Registration requires discoverable credentials and user verification. A
challenge is short-lived (five minutes), single-use, and attached to the
current owner session. Authentication uses another five-minute, single-use
challenge bound to an HttpOnly, SameSite=Strict browser cookie. State-changing
routes require an `Origin` header exactly equal to the configured origin.

Only credential ID, public key, signature counter, transports, backup flags,
and non-sensitive display metadata are stored in the control SQLite database.
Responses listing credentials never include key material. User verification is
required at registration and authentication. Counters advance atomically: a
credential revoked or used concurrently while a signature is checked cannot
create a session. A zero counter remains valid because synced passkeys may not
provide a monotonic signature counter.

The implementation follows the official SimpleWebAuthn guidance for
[registration](https://simplewebauthn.dev/docs/packages/server#verifyregistrationresponse),
[discoverable authentication](https://simplewebauthn.dev/docs/advanced/passkeys),
and [authentication verification](https://simplewebauthn.dev/docs/packages/server#verifyauthenticationresponse).
