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
repository installed through the App is built from a short-lived, exact-commit
archive. Control verifies and stages that archive beside the Agent socket, then
Agent receives only an archive reference and SHA-256. Agent opens and verifies
that staged archive itself before turning it into the rootless Docker context.
The installation token and GitHub redirect URL never reach Agent or the service
container.

The **Import repository** flow accepts only an installed repository ID and any
valid branch in that repository, including its default branch. Control checks
the branch through GitHub's `refs/heads` API and resolves it to an immutable
SHA before it creates the service and App connection; arbitrary repository
URLs, tokens, or image build arguments are not accepted. Imported services can
enable push deploys and same-repository PR previews in the normal way. Fork PRs
remain excluded. The import marker persists the App-source boundary: after an
App disconnect, a new source build without its staged App archive is rejected
rather than falling back to the manual Git or mirror path.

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

## Monorepo watch paths

The Git panel on a service exposes `監視パス`. Each entry is a repository-relative
file or directory path. Globs, absolute paths, empty segments, `.` and `..` are
rejected. A maximum of 32 paths, each up to 256 Unicode characters, can be stored.
Saving an empty list selects every push.

The same setting is available from the API and the SDK/CLI.
The API requires an authenticated owner session. Browser requests with an `Origin`
header must be same-origin (or an explicitly configured browser origin); the CLI uses
the authenticated Control URL without adding a cross-origin header.

```http
POST /api/v1/git/connections/<connection-id>/watch-paths
Content-Type: application/json

{"watchPaths":["apps/web","packages/common","package-lock.json"]}
```

```bash
# Run from the sibling sdk checkout after `npm ci && npm run build`.
npm run knotplane -- git watch <connection-id> \
  --paths apps/web,packages/common,package-lock.json
npm run knotplane -- git watch <connection-id> --all
```

Knotplane skips a production push only when the signed event proves a complete,
continuous commit chain from the saved push SHA and every changed path is outside
the configured entries. A first push, an unknown or broken predecessor, a forced
or truncated event, malformed change data, or an event that touches a watched path
goes through the normal change verification path. This setting never filters PR
Preview events. Updating the watch list clears the saved predecessor so the next
push is handled conservatively. A stale or reversed delivery is ignored as an
out-of-order event. It is never treated as a successful path-only skip.

## Manual private repository archive mirror

The opt-in deployment-local archive mirror is for legacy/manual Git sources,
or an operator deliberately not using a GitHub App. It is separate from the
App import archive handoff above. The host operator prepares an archive from a
local private clone, then the Agent uploads that archive to Docker's ordinary
build endpoint. Docker receives no GitHub URL, SSH key, token, credential
helper, or mounted checkout.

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

This is an operator-side credential boundary. It does not grant GitHub App
permissions or replace its repository-selection and webhook checks.

## GitHub App build selection

For an imported App source, Agent verifies the staged archive and applies the
configured service subdirectory before building. A `Dockerfile` at that selected
root takes priority, followed by a lowercase `dockerfile`. If neither exists,
the Agent runs Railpack's pinned build path. This automatic detection is limited
to the already authorized App archive; it does not make a manual Git remote or
an untrusted URL a fallback.

The Agent image contains Docker CLI 28.5.2, Buildx 0.39.1, and Railpack 0.46.1.
Railpack uses a pinned BuildKit frontend, an empty temporary Docker configuration,
fixed command paths, bounded build context and output, and a timeout. GitHub
credentials, SSH files, user Docker configuration, and service secrets are not
copied into the build context or passed as build arguments. `compose.yaml` keeps
these tools in the `agent` target and leaves the `control` target without them.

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

## Optional PR Checks

Set `KNOTPLANE_GITHUB_CHECKS=1` on the Control service before registering a
new GitHub App to request the optional `Checks: write` permission. It is off
by default. Existing Apps keep their existing read-only permissions until the
owner updates and reinstalls them with that permission.

For an installed App connection, same-repository PR previews can then create a
`Knotplane Preview / <service>` Check Run. The check stays in progress while
the current preview revision deploys. It becomes successful only after its
exact Change is applied and the matching Git SHA is running. Failed changes
fail the check. Closed, expired, disconnected, or superseded previews are
cancelled.

Knotplane records each Check Run by connection, PR, SHA, and preview Change.
Webhook handling and deployment continue if GitHub is unavailable. Delivery is
retried with bounded backoff and only stores a generic error. It does not send
comments, logs, secrets, or `.localhost` preview URLs to GitHub. A Check Run
URL will be added only when an operator-configured public HTTPS preview URL is
available.

If an App is disconnected, Knotplane stops writing to that former installation
and closes its local delivery record. It does not send a remote cancellation
with revoked credentials. To avoid a duplicate after a create request loses
its response, Knotplane first searches Check Runs by its deterministic external
ID and does not repeat that POST while its outcome is uncertain. The search is
bounded to 1,000 runs for one SHA. A run outside that bound remains unresolved
until an operator resolves it, which is safer than creating a second Check.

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

`test/e2e/github-import-docker.mjs` is a separate opt-in integration proof for
GitHub App imports. It mocks every GitHub response in-process, configures an
actual local App credential record, resolves an installed repository branch to
an immutable SHA, and hands a gzip archive to the real Control-to-Agent Unix
socket path. The local Docker daemon builds and starts the resulting bot image
without ingress, so no existing Compose ingress/network is required.
No GitHub account, external App registration, repository, token, existing
Knotplane data, fixed port, or ingress is used. The test creates only random,
label-scoped Docker resources and removes them in `finally`; cleanup failures
are reported without widening deletion scope.

```bash
KNOTPLANE_E2E=1 \
KNOTPLANE_E2E_GITHUB_IMPORT_DOCKER=1 \
node --experimental-strip-types test/e2e/github-import-docker.mjs
```

`test/e2e/github-railpack.mjs` exercises the Dockerfile-free App archive path with
the real Agent socket, Railpack, Buildx, and a local Docker daemon. The outer
test process builds a disposable Linux `agent` target and runs the inner proof
with the Docker socket mounted. It has no GitHub account dependency and removes
only its own label-scoped Docker resources.

```bash
KNOTPLANE_E2E=1 \
KNOTPLANE_E2E_RAILPACK=1 \
node --experimental-strip-types test/e2e/github-railpack.mjs
```
