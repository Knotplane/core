# Security policy

Knotplane accepts vulnerability reports privately. Do not open a public issue,
discussion, pull request, or commit containing a suspected vulnerability,
exploit, credential, private key, backup archive, session, capability, or
production log.

## Report privately

Use the [Knotplane Core private vulnerability report form](https://github.com/Knotplane/core/security/advisories/new).
It is the shared intake for the public Knotplane repositories:

- `core`
- `sdk`
- `installer`
- `site`
- `providers`
- `runtime`
- `templates`

State the affected repository and revision, the smallest safe reproduction,
the security impact, relevant configuration assumptions, and a way to contact
you. Redact secrets and use placeholder accounts or locally generated data in
proofs of concept. If the report concerns a public repository other than
Core or SDK, use this Core form. The SDK also has its own private report form.

## What happens after a report

Maintainers acknowledge, investigate, and coordinate a fix through the
private report. They may request clarification or a reduced reproduction.
Timing depends on impact, exploitability, affected deployments, and a safe
upgrade path. Knotplane does not promise a fixed response or release time in
this policy.

When a fix is ready, maintainers coordinate an advisory and release notes as
appropriate. Please allow that process to finish before public disclosure.

## Deployment operators

Installations are responsible for their own host, DNS, GitHub App,
authentication, backup destination, alert endpoint, provider account, and
application-code boundaries. If a report involves one of these operator-owned
systems, include only the configuration details necessary to reproduce the
problem. Never submit a live endpoint credential or backup key.

Read [the threat model](docs/threat-model.md) before deploying Knotplane. It
describes the trusted single-host model and the boundaries this policy does not
claim to protect.
