# Team access

Knotplane begins with one owner account. The owner can invite a member to one
Project or to one Environment. Invitations are time-limited, single-use, and
the plaintext token is returned only when the invitation is created.

`POST /api/v1/team/invitations` accepts an `email`, `role`, and either
`projectId` or `environmentId`. It is owner-only. A member redeems the token
through `POST /api/v1/team/invitations/redeem` with a password and optional
display name. The browser receives the ordinary HttpOnly session cookie.
If that email already has an account, redemption additionally requires either
that account's password or an already authenticated session for that same
account; an invitation token cannot replace an existing credential.

Roles are enforced server-side.

| Role | Scope | Access |
| --- | --- | --- |
| Viewer | Project or Environment | State, variables metadata, service logs, RPC usage |
| Developer | Project or Environment | Viewer access plus services, deployments, rollback, desired state, RPC change planning and Change planning |
| Admin | Project or Environment | Developer access plus Environment creation, resource creation and variable updates |
| Owner | Instance | Instance settings, invitations, Platform resources, GitHub connections, backups and protected approval |

An Environment-scoped role does not grant access to sibling Environments. A
Project-scoped role applies to the Project's Environments. Any missing,
expired, revoked, or mismatched scope is denied. Revoking a membership revokes
all current sessions for that member.

The owner can inspect invitations and memberships at `GET /api/v1/team`,
revoke an unused invitation with `DELETE /api/v1/team/invitations/:id`, and
remove a membership with `DELETE /api/v1/team/members/:userId`. The membership
delete body contains the exact `projectId` and optional `environmentId`.

Team credentials and invitation tokens are never returned from state, audit
records, logs, or the membership list. Existing owner password and passkey
flows are unchanged.
