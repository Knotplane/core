# GitHub deployment integration

Knotplane can make a Git-backed service behave like a Railway or Vercel
project. A selected branch is deployed when GitHub sends a signed `push`
event. Pull requests from the same repository receive their own preview
environment, which is updated on each commit and closed when the pull request
closes.

## Initial GitHub App setup

The first administrator setup can optionally connect GitHub for the whole
Knotplane instance. The setup screen offers two paths.

- **Create and connect a GitHub App** opens GitHub's App Manifest flow. Choose
  a personal account or organization, review the requested repository access,
  and install the App on the repositories that Knotplane may deploy. The
  manifest uses one App webhook for `push` and `pull_request` events and the
  Knotplane callback and setup URLs. GitHub returns the App ID, private key,
  and webhook secret to the callback. The temporary manifest `code` and state
  must be completed within GitHub's one-hour flow window.
- **Connect an existing GitHub App** accepts the App ID, private-key PEM,
  webhook secret, and the HTTPS public URL of this Knotplane instance. The
  setup form displays the current browser origin as the public URL and checks
  that value against the request origin. Knotplane verifies the App ID against
  GitHub before saving the values.

For an existing App, configure its webhook in GitHub before connecting a
repository. Use `<public-origin>/api/v1/webhooks/github-app`, enable the
`push` and `pull_request` events, and use a random webhook secret of at least
24 characters. The App needs read access to repository contents, pull
requests, and metadata. The App ID, RSA private-key PEM, webhook secret, and
public URL are the only values entered into Knotplane. The public URL must be
the origin shown by the setup form, including its HTTPS scheme and port when a
non-default port is used.

The public URL must be the same browser-facing origin used to open the
Knotplane dashboard. It must be an externally reachable HTTPS origin for
GitHub callbacks in production. `localhost` and `127.0.0.1` are development
exceptions and cannot receive callbacks from GitHub without a tunnel or other
public ingress. Forwarded host and protocol headers are not trusted for this
check.

This step is optional. **Set up later** leaves Docker-image, local source, and
existing manual Git webhook workflows available. The App can be opened again
from the account or GitHub settings area after initial setup. Reconnecting or
disconnecting the App removes the App-created service connections from
Knotplane, but it does not uninstall, delete, or change the App on GitHub.

After installation, the GitHub repository list is read through a short-lived
installation token. Select a repository and branch from the service's Git tab,
then enable production push deploys and PR previews as needed. The App webhook
is a single endpoint at `/api/v1/webhooks/github-app`; Knotplane matches the
installation, repository ID, repository name, branch, and immutable commit
SHA before creating a deployment. Existing per-repository webhooks remain
supported for services that use the manual connection form.

The App requests only the permissions and events needed for this flow, such as
read access to repository contents and pull requests plus `push` and
`pull_request` delivery events. Keep the private key and webhook secret in
Knotplane's encrypted store. They are never returned in status responses,
included in generated SDK output, or passed to service containers. A private
repository still needs the deployment-local archive mirror described below.

The App Manifest flow follows [GitHub's official registration flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest).

When TLS terminates at a reverse proxy, set the browser-facing origin and RP
ID explicitly before using passkeys. For example, set
`KNOTPLANE_WEBAUTHN_ORIGIN=https://control.example.com` and
`KNOTPLANE_WEBAUTHN_RP_ID=control.example.com`; never derive either value from
forwarded headers. See [Passkeys](passkeys.md) for the complete configuration.

## Legacy manual connection

The per-repository webhook form remains available for installations that do
not use a GitHub App. Create an authenticated connection with the service ID,
GitHub repository ID, deployment branch, and a fresh random webhook secret of
at least 24 characters. The service must already use an
`https://github.com/OWNER/REPOSITORY.git` source.

```http
POST /api/v1/git/connections
Content-Type: application/json

{
  "serviceId": "service UUID",
  "repositoryId": 123456,
  "branch": "main",
  "secret": "a-new-random-webhook-secret",
  "autoDeploy": true,
  "previews": true
}
```

The response provides `webhookPath`. Create a GitHub repository webhook for
that path and subscribe to `push` and `pull_request`. The secret is encrypted
at rest and is never returned by Knotplane. Existing manual connections are
independent of the GitHub App and remain usable after the App is disconnected.

`autoDeploy` controls production branch updates. `previews` controls PR
previews independently. Turning either off preserves the connection while
events for that feature are ignored or left staged.

## Private repository archive mirror

Private GitHub builds can use an opt-in, deployment-local archive mirror. The
host operator prepares an archive from a local private clone, then the Agent
uploads that archive to Docker's ordinary build endpoint. Docker receives no
GitHub URL, SSH key, token, credential helper, or mounted checkout.

Enable the Agent-only mount with Compose's optional file. The host directory
must be an absolute directory owned by the operator and must not be writable by
the Agent container.

```sh
export KNOTPLANE_PRIVATE_GIT_HOST_DIRECTORY=/srv/knotplane/private-git
export KNOTPLANE_PRIVATE_GIT_REPOSITORIES=owner/private-repository
docker compose -f compose.yaml -f compose.git-mirror.yaml up -d --build
```

For each deployment, prepare the exact commit named by GitHub's signed event.
The helper confirms the local clone's `origin`, confirms that the supplied value
resolves to the same full 40-character commit SHA, and writes the archive
atomically. It reads no credentials and it does not send anything to GitHub.

```sh
node scripts/prepare-private-git-archive.mjs \
  --source /srv/git/private-repository \
  --mirror-root /srv/knotplane/private-git \
  --repository owner/private-repository \
  --commit 0123456789abcdef0123456789abcdef01234567 \
  --subdirectory apps/web
```

The resulting file is
`/private-git/owner/private-repository/COMMIT/apps/web.tar` inside the Agent.
For a repository-root build it is `__root__.tar` below the commit directory.
Only an exact allowlisted GitHub `owner/repository`, a full immutable SHA, a
validated subdirectory, a regular size-bounded tar file, and safe regular tar
entries are accepted. Symlinks, special tar entries, path traversal, redirects,
and a missing archive are rejected. A configured private repository with a
branch name or abbreviated SHA is rejected rather than falling back to a remote
Docker Git build.

This is an operator-side credential boundary. The archive mirror does not
replace the GitHub App or webhook integration. It only supplies an immutable
private-repository archive to the Agent after the App has authorized the
repository event.

## Delivery rules

The webhook endpoint verifies the raw request body with GitHub's
`X-Hub-Signature-256` HMAC before it parses JSON or starts deployment work.
It also persists `X-GitHub-Delivery`, so a retry of the same delivery cannot
start a second deployment.

For the shared GitHub App webhook, a processing failure returns `422` without
exposing internal details. GitHub does not automatically retry that result, so
an operator can redeliver it from GitHub after resolving the issue. Services
that already completed that delivery remain deduplicated; only the failed
service work is retried.

A push is eligible only when all of these match the connection.

- The repository numeric ID and `owner/repository` name match.
- The event is for the configured branch and is not a branch deletion.
- `after` is an immutable full commit SHA.

The commit SHA replaces the configured Git ref for that deployment. A PR is
eligible only when both its head and base repositories are the connected
repository. Fork pull requests are not built. Opened and updated PRs share one
preview environment. Reopening a closed PR creates a fresh uniquely named
environment, so retained data and routes from its prior preview cannot collide.
A closed PR stops its services and resources. A later `synchronize` for that
closed PR is ignored until GitHub sends `reopened`.

Knotplane keeps the event name, status, commit SHA, deployment change ID, and
the last safe error in the connection summary. This is enough to show a
deployment timeline in the console without exposing the webhook secret.

## Security notes

Use one high-entropy random secret per GitHub webhook. The Webhook URL alone
does not grant access. Knotplane never uses GitHub's `sender` field as an
authorization signal. It admits only the exact repository and branch selected
by the owner, then creates a deployment from the event's immutable SHA.

For production, use the protected environment workflow. A direct console or
CLI deploy becomes a staged change. GitHub's verified `autoDeploy` flow
approves and applies the exact change created from its push SHA.

## Local end-to-end check

`test/e2e/github.mjs` is an opt-in check for a dedicated local Compose test
instance. It logs in using the supplied mode-0600 password file, connects a
fresh in-memory webhook secret, signs local push and PR payloads, then removes
only that connection in `finally`.

It expects a pre-created `welcome` web service in a `production` environment.
Its source is `https://github.com/docker/welcome-to-docker.git` at
`f974ab3da81ff1a9aac3c88f5d4848e5f8e486c8`, port `3000`, with
`p1a-git.localhost` as its domain.

```bash
KNOTPLANE_E2E=1 \
KNOTPLANE_E2E_URL=http://127.0.0.1:14310/api/v1/ \
KNOTPLANE_E2E_HTTPS_PORT=18443 \
KNOTPLANE_E2E_PASSWORD_FILE=/private/tmp/knotplane-owner-password \
KNOTPLANE_E2E_GIT_SERVICE_ID='service UUID' \
node test/e2e/github.mjs
```

The script does not register an external GitHub webhook or change a GitHub
repository. It verifies the local HTTPS ingress for the production service and
for one stable PR preview URL.
