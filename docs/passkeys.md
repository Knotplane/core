# Passkeys

The first Knotplane owner must register a WebAuthn passkey. Existing owners
can still sign in using their existing password, and new owners can sign in
using a recovery key. Adding or removing a passkey requires a current owner
session, a same-origin browser request, and password or recovery-key
confirmation. WebAuthn sign-in uses discoverable credentials; there is no
account-name field.

## First owner setup

Open the installer's setup link in a passkey-capable browser on the configured
WebAuthn origin. Choose **パスキーで設定** (Set up with a passkey), save the
generated recovery key in a password manager or other secure location, and
confirm that you saved it before creating the passkey. Knotplane finishes setup
only after the credential passes verification. The setup token is required for
both steps; the passkey challenge is single-use and bound to the setup token and
the browser. The first credential and its owner are created together.

The recovery key is a reusable, high-entropy alternative to your passkey. Enter
it in the **パスワードまたは復旧キー** (Password or recovery key) field to sign
in if you lose access to the passkey, and use it to confirm adding a replacement
passkey. Knotplane stores a salted hash of the key, not the key itself, and does
not show it again after setup. Keep it secret and separate from the device you
might lose. Registering a second passkey on another device adds a separate way
to sign in.

If the browser does not support WebAuthn, use a supported browser. No password
setup mode or HTTP password enrollment endpoint is provided. The setup page
only offers enrollment on the exact configured WebAuthn origin. If you follow
its link to another origin, the setup token is **not** forwarded; open the
installer's setup link on the configured origin, or enter the token yourself.

## First setup on a remote Linux host

The managed installer defaults to WebAuthn at `http://localhost:4310`. An
HTTPS route on the bare server IP does not make that IP usable as the
passkey's relying party. Keep the management port on loopback and set up
an SSH tunnel from your own computer (use your SSH user and host):

```sh
ssh -N -L 127.0.0.1:4310:127.0.0.1:4310 user@your-server
```

While the tunnel is running, open `http://localhost:4310/setup` using a
passkey-capable browser. Use the installer’s localhost setup link, or
paste the setup token from the host console on that page. Keep the
token private. Use the same origin for future passkey sign-ins; a
credential registered on localhost does not carry over to another RP ID.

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

For a manually configured Compose deployment, set both variables in its
environment before starting Control. If using the managed public-IP routing
configuration (`KNOTPLANE_ADMIN_IP` and the routes volume), point the admin
domain's DNS A record directly to the configured IP before starting; Control
validates the address and publishes the matching HTTPS admin route before
registration. Wait for HTTPS to be trusted by the browser, then use
`https://control.example.com/setup` and enter the setup token there. For
this managed route use port 443. An external TLS reverse proxy can instead
serve the configured HTTPS origin itself.

Existing accounts and saved credentials are not reset by this change.
Existing owners who need to change the RP should keep their password or
recovery key available, configure the new origin, and register a replacement
passkey from the new origin.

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
