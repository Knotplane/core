# P2K configuration services

`secrets` and `flags` are Group-scoped configuration domains. They are not
service environment variables and do not require a redeploy to change.

## Secrets

Owner-only actions are `secrets/create`, `secrets/rotate`, `secrets/revoke`,
and `secrets/list`.

- `create` takes `{ name, value, serviceId, expiresInSeconds? }`.
- `rotate` takes `{ secretId, value, expiresInSeconds? }`. It creates the next
  immutable version and invalidates the preceding active version immediately.
- `revoke` takes `{ secretId, versionId? }`. Without a version it invalidates
  every active version for that secret.
- `list` returns metadata only: names, target service, state, version/expiry,
  and aggregate read metering. It never returns plaintext, ciphertext, hashes,
  or older values.

The only value-returning action is `secrets/read` with `{ name }`. It is for a
service capability, never an owner/dashboard session. The platform must have
validated the `secrets.read` capability and attached its verified audience to
the context. The audience must be exactly `service:<bound-service-id>`; the
request does not accept a caller or service ID. Knotplane independently checks
that this target is an active, running service in the current environment and
that the secret is in the current Group. A service therefore cannot claim a
different service identity by changing an input field.

Values are encrypted with the control vault before persistence. Audit events
record only secret name, target service, version, and expiry. They never record
plaintext, ciphertext, hashes, or prior values. Each successful read increments
per-secret/per-service metadata-only usage metering.

## Flags

Owner-only actions are `flags/create`, `flags/update`, `flags/list`,
`flags/history`, and `flags/remove`.

- `create` accepts `{ name, serviceId, enabled?, rolloutPercent?, targets? }`.
- `update` accepts `{ flagId, enabled?, rolloutPercent?, targets? }` and adds
  an immutable history record.
- `history` returns prior non-secret definitions.

`flags/evaluate` accepts `{ name, subject }` only through a validated
`flags.evaluate` capability whose audience is `service:<bound-service-id>`.
An enabled Flag is true for an explicit target or when a SHA-256-derived,
per-flag/per-subject bucket falls below `rolloutPercent`; the result is stable
for the same subject. Turning `enabled` off is immediate and needs no service
redeploy, so it is the emergency stop mechanism.

Secrets and Flags each consume one owned Group member (`secrets` or `flags`),
so normal Group quotas apply. Expired secret versions are invalidated during
the control tick and release their membership. Group cleanup removes encrypted
versions, read metering, flags, and flag history. Capability grants, secret
values, and service identities are not copied across Groups.
