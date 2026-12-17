import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
const read = (...parts: string[]) => readFileSync(join(root, ...parts), "utf8");

test("release Compose pulls pinned GHCR images without a local build", () => {
  const compose = read("compose.release.yaml");
  assert.doesNotMatch(compose, /^\s*build:/m, "the release file must work without source or a local build");
  assert.match(compose, /KNOTPLANE_CONTROL_IMAGE:-ghcr\.io\/knotplane\/control:\$\{KNOTPLANE_VERSION:/);
  assert.match(compose, /KNOTPLANE_AGENT_IMAGE:-ghcr\.io\/knotplane\/agent:\$\{KNOTPLANE_VERSION:/);
  assert.match(compose, /KNOTPLANE_MEDIA_WORKER_IMAGE:-ghcr\.io\/knotplane\/media-worker:\$\{KNOTPLANE_VERSION:/);
  assert.match(compose, /KNOTPLANE_CONTROL_IMAGE: \$\{KNOTPLANE_CONTROL_IMAGE:-ghcr\.io\/knotplane\/control:/);
  assert.match(compose, /KNOTPLANE_MEDIA_WORKER_IMAGE: \$\{KNOTPLANE_MEDIA_WORKER_IMAGE:-ghcr\.io\/knotplane\/media-worker:/);
  assert.match(compose, /\$\{KNOTPLANE_ADMIN_BIND:-127\.0\.0\.1\}:\$\{KNOTPLANE_ADMIN_PORT:-4310\}:4310/);
  assert.match(compose, /KNOTPLANE_ADMIN_IP: \$\{KNOTPLANE_ADMIN_IP:-\}/);
  assert.match(compose, /KNOTPLANE_ADMIN_ROUTE_DIRECTORY: \/routes/);
  assert.match(compose, /knotplane-routes:\/routes/);
  assert.match(compose, /KNOTPLANE_ACME_RESOLVER: \$\{KNOTPLANE_ACME_RESOLVER:-\}/);
  assert.match(compose, /\/var\/run\/docker\.sock:\/var\/run\/docker\.sock/);
  assert.match(compose, /image: traefik:v3\.8@sha256:[a-f0-9]{64}/);
  assert.doesNotMatch(compose, /:latest(?:\s|$)/m);
  assert.match(compose, /record the three published image digests/);
  for (const option of [
    "certificatesresolvers.ipcert.acme.storage=/certificates/ipcert.json",
    "certificatesresolvers.ipcert.acme.httpchallenge.entrypoint=web",
    "certificatesresolvers.ipcert.acme.profile=shortlived",
    "certificatesresolvers.ipcert.acme.certificatesduration=160",
    "certificatesresolvers.letsencrypt.acme.storage=/certificates/acme.json",
    "certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=web",
  ]) assert.match(compose, new RegExp(option.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")));
  for (const environment of [
    "KNOTPLANE_ALERT_MIN_FREE_BYTES",
    "KNOTPLANE_ALERT_TLS_INGRESS_HOST",
    "KNOTPLANE_ALERT_TLS_INGRESS_PORT",
    "KNOTPLANE_ALERT_TLS_WARNING_MS",
    "KNOTPLANE_ALERT_MONITOR_INTERVAL_MS",
    "KNOTPLANE_ALERT_TLS_PROBE_LIMIT",
  ]) {
    assert.match(compose, new RegExp(`${environment}: \\$\\{${environment}:-`));
  }
  const documentation = read("docs", "release-images.md");
  assert.match(documentation, /gh api/);
  assert.match(documentation, /repos\/Knotplane\/core\/contents\/compose\.release\.yaml\?ref=vX\.Y\.Z/);
  assert.match(documentation, /Git tagとOCI tagは、技術的には同名へ付け替えられます/);
  assert.match(documentation, /KNOTPLANE_CONTROL_IMAGE=ghcr\.io\/knotplane\/control@sha256/);
  assert.match(documentation, /SBOMとprovenance/);
  assert.match(documentation, /publicに設定/);
  assert.match(documentation, /IP address certificates/);
  assert.match(documentation, /shortlived/);
});

test("release images include the license and third-party notices", () => {
  const runtime = read("Dockerfile");
  const mediaWorker = read("Dockerfile.media-worker");
  for (const dockerfile of [runtime, mediaWorker]) {
    assert.match(dockerfile, /^COPY LICENSE THIRD_PARTY_NOTICES\.md \.\/$/m);
  }
  assert.match(runtime, /licenses\/RAILPACK-MIT\.txt licenses\/SHARP-LIBVIPS-THIRD-PARTY-NOTICES\.md/);
  assert.match(runtime, /DEBIAN-PACKAGES\.tsv/);
  assert.match(runtime, /DEBIAN-SOURCE-URLS\.txt/);
  assert.match(runtime, /LGPL-3\.0\.txt/);
  assert.match(runtime, /GPL-3\.0\.txt/);
  assert.match(read("licenses", "RAILPACK-MIT.txt"), /Copyright \(c\) 2025 Railway Corp\./);
  assert.match(read("licenses", "SHARP-LIBVIPS-THIRD-PARTY-NOTICES.md"), /libvips\s+\| LGPLv3/);
});

test("release workflow publishes only explicit version tags with minimal permissions", () => {
  const workflow = read(".github", "workflows", "publish-images.yml");
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /group: ghcr-release-\$\{\{ github\.ref_name \}\}/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /preflight:/);
  assert.match(workflow, /needs: preflight/);
  assert.match(workflow, /npm run verify:bundled/);
  assert.doesNotMatch(workflow, /npm ci/);
  assert.match(workflow, /release:\n    needs: preflight\n    permissions:\n      contents: read\n      packages: write/);
  assert.match(workflow, /- "v\*"/);
  assert.doesNotMatch(workflow, /workflow_dispatch:/);
  assert.match(workflow, /\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+/);
  assert.match(workflow, /docker\/login-action@[0-9a-f]{40}/);
  assert.match(workflow, /docker\/setup-qemu-action@[0-9a-f]{40}/);
  assert.match(workflow, /docker\/build-push-action@[0-9a-f]{40}/);
  for (const image of ["control", "agent", "media-worker"]) {
    assert.match(workflow, new RegExp(`image: ${image}`));
  }
  assert.match(workflow, /tags: ghcr\.io\/knotplane\/\$\{\{ matrix\.image \}\}:\$\{\{ steps\.version\.outputs\.version \}\}/);
  assert.doesNotMatch(workflow, /ghcr\.io\/[^\s]+:latest/);
  assert.match(workflow, /platforms: linux\/amd64,linux\/arm64/);
  assert.match(workflow, /provenance: mode=max/);
  assert.match(workflow, /sbom: true/);
  assert.match(workflow, /org\.opencontainers\.image\.licenses=Apache-2\.0/);
  assert.match(workflow, /Refuse to overwrite an existing image tag/);
  assert.match(workflow, /Could not establish whether image tag already exists/);
});
