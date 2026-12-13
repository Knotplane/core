# GitHub deployment integration

Knotplane can make a Git-backed service behave like a Railway or Vercel
project. A selected branch is deployed when GitHub sends a signed `push`
event. Pull requests from the same repository receive their own preview
environment, which is updated on each commit and closed when the pull request
closes.

## Connect a service

Create an authenticated connection with the service ID, GitHub repository ID,
the deployment branch, and a fresh webhook secret. The service must already
use an `https://github.com/OWNER/REPOSITORY.git` source. This endpoint accepts
the standard GitHub HTTPS URL.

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

This is an operator-side credential boundary. The archive mirror does not yet
install a GitHub App, create webhooks, or fetch commits by itself. Those remain
separate GitHub integration work.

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
at rest and is never returned by Knotplane.

`autoDeploy` controls production branch updates. `previews` controls PR
previews independently. Turning either off preserves the connection while
events for that feature are ignored or left staged.

## Delivery rules

The webhook endpoint verifies the raw request body with GitHub's
`X-Hub-Signature-256` HMAC before it parses JSON or starts deployment work.
It also persists `X-GitHub-Delivery`, so a retry of the same delivery cannot
start a second deployment.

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
