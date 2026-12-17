# Threat model

Knotplane is designed for one operator-controlled Docker host. Control, Agent,
Traefik, managed resources, and trusted application services share that host.
An Environment provides a private network boundary, not a security boundary
against a host administrator or Docker socket access.

## Assets

The important assets are owner and team sessions, passkey configuration,
GitHub App credentials and webhook secrets, resource credentials, capability
and Service Binding RPC credentials, Control state, encrypted backups and their
keys, service data in named Volumes, and deployment source metadata.

Knotplane attempts to keep credential values out of Control status responses,
Canvas state, audit records, generated configuration, and ordinary service
logs. This is a containment measure. Operators must still protect their host,
backups, browser, CLI environment, and source repository.

## Trust boundaries

| Boundary | Knotplane enforces | Operator responsibility |
| --- | --- | --- |
| Owner and team access | Session checks, role checks, passkey support, same-origin checks for browser mutations | Secure owner devices, WebAuthn RP and approved origins |
| Environment and Group | Scoped resources, private networks, capabilities, binding contracts, audit metadata | Correct membership, service configuration, application authorization |
| Service Binding RPC | Named contract, method allowlist, schema checks, timeout, concurrency and short-lived caller credential | Application handlers and data-level authorization |
| Agent and Docker | Managed-resource labels, constrained requests, trusted Control-to-Agent communication | Docker daemon, host filesystem, socket access, image trust and host updates |
| Backup and recovery | Authenticated encrypted archives, checksum verification, controlled restore targets | Key retention, off-host storage, restore drills and production data handling |
| Public ingress | Route policy, short-lived access tokens, rate limits, conservative cache policy | DNS, TLS, firewall, identity or SSO integration and application endpoint security |

## Explicit non-goals

Knotplane does not make a single host highly available. It does not protect
against a malicious host administrator, Docker daemon compromise, host kernel
compromise, stolen owner device, compromised application image, or application
logic that authorizes the wrong user. It does not guarantee external provider
delivery, billing, retention, residency, or availability.

Private service networking does not make arbitrary service code mutually
trusted. Services must validate their own user-level access to tenant data.
RPC method authorization identifies the calling service. It does not replace
application authorization for a user, Guild, account, or document.

Dynamic Workers and Sessions are for trusted operator-approved code. They are
not a public arbitrary-code execution service. Browser and media operations
use constrained network and resource settings, but operators must restrict
origins and treat fetched content as untrusted.

## Operational assumptions

Run supported images and installer releases, keep Docker and the host patched,
limit owner access, configure a real passkey RP ID and HTTPS origin for
production, and protect alert signing keys and GitHub App credentials.
Maintain encrypted backups and test restoration into a separate Environment or
host. Service Volume offsite copies need an Agent-only, permission-checked
directory and retained key material.

Use short-lived credentials, remove unused bindings and team access, and review
metadata-only audit events. Treat deployment source, template code, container
images, plugins, and provider configuration as privileged input.

## Reporting a concern

Follow [the security policy](../SECURITY.md). Public reports must omit exploit
details and sensitive material until maintainers have coordinated a fix.
