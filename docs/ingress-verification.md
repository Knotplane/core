# Ingress and TLS verification

Knotplane has two intentionally separate checks for HTTPS ingress. Neither
check changes a user's DNS zone or starts the normal local `knotplane` Compose
project.

## Isolated ACME HTTP-01 proof

The opt-in command below starts a unique `knotplane-e2e-acme-*` Compose project
on loopback-only random ports. It uses the official Let's Encrypt Pebble test
CA and its challenge test server. Traefik receives the same HTTP-01 resolver
shape as `compose.acme.yaml`, obtains a certificate for a unique `.test`
hostname, and serves a unique application body over a TLS connection verified
against the per-run Pebble root. It first checks the production composition's
HTTP-01 entrypoint, ACME storage path, and Agent resolver setting. It then
uses a separately generated Traefik configuration and Pebble test CA, never
the production composition or a public CA. The check also requires one
Traefik access-log entry whose hostname, HTTP-01 path, and successful status
occur together, so a certificate cannot pass by bypassing the challenge.

The same isolated run proves timer-driven renewal. Pebble issues a 9.6-minute
test certificate while Traefik is configured with its one-hour renewal
duration. The test records the initial served SHA-256 fingerprint and expiry,
waits for `acme.json` to hold a different certificate with a strictly later
expiry, then opens a fresh TLS connection and requires its fingerprint and
expiry to match that persisted certificate. The unique application response
must remain reachable over the trusted TLS connection. Traefik is not restarted
for this proof: persistence and live certificate replacement are observed from
the running isolated process. If and only if every healthy observation during a
30-second live-replacement grace period still returns the recorded initial
certificate, the test restarts its isolated Traefik container and verifies that
the persisted renewed certificate is loaded and reaches the application. That
fallback has a distinct success message and proves persistence plus restart
reload, not live replacement. A certificate that matches neither the initial
nor the renewed persisted fingerprint fails the test rather than taking the
fallback.

```sh
KNOTPLANE_E2E=1 node test/e2e/ingress-acme.mjs
```

Pebble is an insecure test CA with public keys. The command copies its trust
material only into a mode-0700 temporary directory, removes the Compose
project and its volumes afterwards, and never adds it to the system trust
store. It proves Knotplane's Traefik HTTP-01 integration. It does not issue a
public certificate, prove DNS ownership, or test a production host.

## Temporary public HTTPS reachability

For a one-time check that a public HTTPS client can reach a loopback service,
run the following manually. It exposes only a random non-secret response for
the lifetime of the process and stops the Quick Tunnel on exit.

```sh
KNOTPLANE_E2E_PUBLIC_TUNNEL=1 node test/e2e/ingress-tunnel.mjs
```

The check verifies the `trycloudflare.com` name resolves and that an external
HTTPS fetch receives the exact random body. A Quick Tunnel does not configure a
custom domain, a stable DNS record, an ACME certificate, WebAuthn origin, or a
GitHub App callback.

The checker does bounded DNS and HTTPS retries. It reports only the failure
kind and HTTP status for a failed Quick Tunnel, never the tunnel hostname. It
does not accept an arbitrary URL, so it cannot be used to probe private or
reserved network addresses.

## Production custom DNS and ACME

Use a host that owns the intended DNS name and accepts public TCP 80 and 443.
Set `KNOTPLANE_ROUTE_BIND=0.0.0.0`, `KNOTPLANE_ACME_EMAIL`,
`KNOTPLANE_WEBAUTHN_ORIGIN=https://<hostname>`, and
`KNOTPLANE_WEBAUTHN_RP_ID=<hostname>`, then start the production composition:

```sh
docker compose -f compose.yaml -f compose.acme.yaml up -d
```

Only after DNS has resolved to that host should an operator create a service
route for the hostname and verify the final certificate chain from a network
outside the host. A GitHub App webhook uses the same browser-facing HTTPS
origin. Do not point a production App at a Quick Tunnel.

## Explicit certificate observation

`scripts/tls-check.mjs` observes one DNS hostname supplied by the operator. It
does not discover hosts, follow redirects, make an HTTP request, or accept IP
addresses. The TLS handshake validates the public certificate chain and the
hostname. Use it only for a hostname that the operator owns.

```sh
node scripts/tls-check.mjs control.example.com \
  --state /var/lib/knotplane/tls-observations.json --record
```

The state file is optional for a one-time check. When used, its existing parent
directory and file must be owner-controlled. The script rejects symlinks and
group/world-writable state. A later observation reports `unchanged`, `renewed`,
or `changed`. SHA-256 fingerprints are normalized only from an exact 64-hex
value or the canonical 32-pair colon-separated form; otherwise the value is
calculated from the certificate bytes. A renewed certificate has a new
fingerprint and a strictly later expiry. An unexpected replacement is reported
as `changed`; investigate it before accepting it. This check does not write DNS
records, request a certificate, or modify the running ingress.

For a scheduled renewal audit, retain the first observation and require a
renewal only when the expected renewal window has passed:

```sh
node scripts/tls-check.mjs control.example.com \
  --state /var/lib/knotplane/tls-observations.json \
  --record --min-valid-days 14
```

`--require-renewal` is useful for a separate renewal drill. It fails unless a
new certificate with a later expiry is observed than the saved one. Do not put
this mode in a frequent uptime check, because normal certificate continuity is
expected between renewals.
