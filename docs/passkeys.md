# Passkeys

Knotplane keeps password setup/login/logout as a recovery path and adds owner-only
WebAuthn passkeys. Registration and removal require the current owner session,
same-origin browser request, and password or recovery-key confirmation. Authentication is
discoverable: the browser selects a resident credential without an account-name
field.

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

Password setup still works in browsers without passkey support and when opening
the console on an origin other than the configured WebAuthn origin. If you're
changing the console to a custom domain during setup, use password setup first,
then use the new HTTPS origin and its matching RP configuration to register a
passkey. A credential created on localhost does not carry over to another RP ID.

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
