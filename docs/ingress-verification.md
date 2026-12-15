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
