import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import type { DockerResponse, DockerTransport } from "../src/agent/docker.ts";
import {
  assertStreamSucceeded,
  ImageDelivery,
  privateGitMirrorOptionsFromEnvironment,
  remoteGitContext,
  secretPolicyFromEnvironment,
  TraefikRoutePublisher,
  validateBuild,
} from "../src/agent/delivery.ts";
import { githubBuildContext, githubArchiveContextFromGzip } from "../src/agent/github-archive.ts";

class FakeDocker implements DockerTransport {
  readonly calls: Array<{ method: string; path: string }> = [];
  readonly buffers: Array<{ method: string; path: string; body: Buffer; contentType?: string }> = [];
  readonly headers: Array<Record<string, string>> = [];
  async request(method: string, path: string, _body?: unknown): Promise<DockerResponse> {
    this.calls.push({ method, path });
    if (path.startsWith("/images/") && path.endsWith("/json")) {
      return {
        status: 200,
        body: {
          Id: "sha256:test",
          RepoDigests: ["registry.example/app@sha256:abc"],
        },
      };
    }
    if (path.startsWith("/images/create") || path.startsWith("/build")) {
      return { status: 200, body: "" };
    }
    return { status: 500, body: { message: "unexpected" } };
  }
  async requestWithHeaders(method: string, path: string, body: unknown, headers: Record<string, string>): Promise<DockerResponse> {
    this.headers.push(headers);
    return this.request(method, path, body);
  }
  async requestBuffer(method: string, path: string, body?: unknown, contentType?: string) {
    this.buffers.push({ method, path, body: Buffer.isBuffer(body) ? body : Buffer.alloc(0), contentType });
    return { status: 200, body: Buffer.from("{\"stream\":\"done\"}\n") };
  }
}

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, "0") + "\0";
}

function tar(entries: Array<{ name: string; body?: string; type?: string }>): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const body = Buffer.from(entry.body ?? "");
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, "utf8");
    header.write(octal(0o644, 8), 100, "ascii");
    header.write(octal(body.length, 12), 124, "ascii");
    header.write(octal(Math.floor(Date.now() / 1000), 12), 136, "ascii");
    header.fill(0x20, 148, 156);
    header[156] = (entry.type ?? "0").charCodeAt(0);
    header.write("ustar", 257, "ascii");
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(octal(checksum, 8), 148, "ascii");
    chunks.push(header, body);
    const padding = (512 - (body.length % 512)) % 512;
    if (padding) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

test("builds a bounded public HTTPS Git context and returns the immutable image identity", async () => {
  const docker = new FakeDocker();
  const delivery = new ImageDelivery(docker);
  const result = await delivery.buildFromTrustedGit({
    repository: "https://github.com/acme/demo.git",
    ref: "9f1e2d3",
    subdirectory: "apps/web",
    image: "knotplane/demo:9f1e2d3",
  });
  assert.deepEqual(result, {
    image: "knotplane/demo:9f1e2d3",
    imageId: "sha256:test",
    digest: "registry.example/app@sha256:abc",
  });
  assert.match(docker.calls[0].path, /^\/build\?/);
  assert.match(
    decodeURIComponent(docker.calls[0].path),
    /remote=https:\/\/github.com\/acme\/demo.git#9f1e2d3:apps\/web/,
  );
});

test("passes private registry authentication only in Docker's auth header", async () => {
  const docker = new FakeDocker();
  const directory = await mkdtemp(join(tmpdir(), "knotplane-registry-policy-"));
  try {
    await chmod(directory, 0o700);
    const usernameFile = join(directory, "username");
    const passwordFile = join(directory, "password");
    const policyFile = join(directory, "policy.json");
    await writeFile(usernameFile, "robot\n", { mode: 0o600 });
    await writeFile(passwordFile, "very-secret-token\n", { mode: 0o600 });
    await writeFile(policyFile, JSON.stringify({ registries: [{ serviceId: "c9ad69e5-5609-4d29-a462-31436b2b9e2f", registry: "registry.example", usernameFile, passwordFile }] }), { mode: 0o600 });
    const policy = secretPolicyFromEnvironment({ KNOTPLANE_AGENT_SECRET_POLICY_FILE: policyFile });
    const delivery = new ImageDelivery(docker, undefined, { registryCredentials: policy?.credentials("c9ad69e5-5609-4d29-a462-31436b2b9e2f") });
    await delivery.pull("registry.example/team/app:1.0.0");
    assert.deepEqual(policy?.credentials("d342bb18-a1ec-49c2-b9da-bc53a83b7af9"), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  assert.equal(docker.headers.length, 1);
  const header = docker.headers[0]?.["x-registry-auth"];
  assert.ok(header);
  const decoded = Buffer.from(header!, "base64").toString("utf8");
  assert.deepEqual(JSON.parse(decoded), { username: "robot", password: "very-secret-token", serveraddress: "registry.example" });
  assert.ok(!docker.calls.some((call) => call.path.includes("very-secret-token")));
});

test("rejects unsupported build sources with the control-plane grammar", () => {
  assert.throws(
    () =>
      validateBuild({
        repository: "https://token@github.com/acme/demo.git",
        ref: "main",
        image: "demo:1",
      }),
    /public HTTPS/,
  );
  for (
    const repository of [
      "git@github.com:acme/demo.git",
      "https://github.com/acme/demo",
      "https://github.com:8443/acme/demo.git",
      "https://github.com/acme/demo.git?ref=main",
      "https://github.com/acme/demo.git#main",
    ]
  ) {
    assert.throws(
      () => validateBuild({ repository, ref: "main", image: "demo:1" }),
      /public HTTPS/,
    );
  }
  assert.throws(
    () =>
      validateBuild({
        repository: "https://github.com/acme/demo.git",
        ref: "main",
        subdirectory: "../secrets",
        image: "demo:1",
      }),
    /relative repository path/,
  );
  assert.throws(
    () =>
      validateBuild({
        repository: "https://github.com/acme/demo.git",
        ref: "bad ref",
        image: "demo:1",
      }),
    /Build ref is invalid/,
  );
  assert.throws(
    () =>
      validateBuild({
        repository: "https://github.com/acme/demo.git",
        ref: "main",
        image: "Bad:tag",
      }),
    /Build image tag is invalid/,
  );
  assert.equal(
    remoteGitContext({
      repository: "https://github.com/acme/demo.git",
      ref: "main",
      image: "demo:1",
    }),
    "https://github.com/acme/demo.git#main",
  );
});

test("builds an allowlisted private GitHub commit from an operator-prepared archive", async () => {
  const root = await mkdtemp(join(tmpdir(), "knotplane-private-git-"));
  const sha = "a".repeat(40);
  const archive = tar([{ name: "Dockerfile", body: "FROM scratch\n" }]);
  const archivePath = join(root, "acme", "private-demo", sha, "apps", "web.tar");
  await mkdir(join(root, "acme", "private-demo", sha, "apps"), { recursive: true });
  await writeFile(archivePath, archive, { mode: 0o640 });
  const docker = new FakeDocker();
  const delivery = new ImageDelivery(docker, {
    directory: root,
    repositories: ["acme/private-demo"],
    maximumBytes: 4096,
  });
  const result = await delivery.buildFromApprovedPrivateGit({
    repository: "https://github.com/acme/private-demo.git",
    ref: sha,
    subdirectory: "apps/web",
    image: "knotplane/private:sha",
  });
  assert.equal(result.imageId, "sha256:test");
  assert.equal(docker.buffers.length, 1);
  assert.equal(docker.buffers[0]?.contentType, "application/x-tar");
  assert.deepEqual(docker.buffers[0]?.body, archive);
  assert.match(decodeURIComponent(docker.buffers[0]?.path ?? ""), /^\/build\?t=knotplane\/private:sha/);
  assert.equal(docker.buffers[0]?.path.includes("remote="), false);
  await assert.rejects(
    () => delivery.buildFromApprovedPrivateGit({
      repository: "https://github.com/acme/private-demo.git",
      ref: "main",
      image: "knotplane/private:main",
    }),
    /full immutable commit SHA/,
  );
});

test("builds a digest-bound GitHub App archive without forwarding GitHub details", async () => {
  const root = await mkdtemp(join(tmpdir(), "knotplane-github-build-"));
  const id = "b3f3e7b5-412e-4be3-bc3b-15ccb96288a4";
  const archive = gzipSync(tar([
    { name: "Knotplane-core-deadbeef/", type: "5" },
    { name: "Knotplane-core-deadbeef/apps/web/Dockerfile", body: "FROM scratch\n" },
    { name: "Knotplane-core-deadbeef/README.md", body: "outside selected build\n" },
  ]));
  const directory = join(root, "github-builds");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${id}.tar.gz`), archive, { mode: 0o600 });
  const docker = new FakeDocker();
  try {
    const result = await new ImageDelivery(docker).buildFromGitHubArchive({
      repository: "https://github.com/Knotplane/core.git",
      ref: "a".repeat(40), subdirectory: "apps/web", image: "knotplane/core:test",
    }, directory, { id, sha256: createHash("sha256").update(archive).digest("hex") });
    assert.equal(result.imageId, "sha256:test");
    assert.equal(docker.buffers.length, 1);
    assert.equal(docker.buffers[0]?.contentType, "application/x-tar");
    assert.equal(docker.buffers[0]?.path.includes("remote="), false);
    const sent = docker.buffers[0]?.body.toString("utf8") ?? "";
    assert.match(sent, /Dockerfile/);
    assert.doesNotMatch(sent, /README\.md|Knotplane-core-deadbeef/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("uses Railpack once for a Dockerfile-free GitHub App subdirectory without falling back to Docker", async () => {
  const root = await mkdtemp(join(tmpdir(), "knotplane-github-railpack-"));
  const id = "c4f3e7b5-412e-4be3-bc3b-15ccb96288a4";
  const archive = gzipSync(tar([
    { name: "Knotplane-core-deadbeef/", type: "5" },
    { name: "Knotplane-core-deadbeef/Dockerfile", body: "FROM scratch\n" },
    { name: "Knotplane-core-deadbeef/apps/web/package.json", body: "{\"scripts\":{\"start\":\"node server.mjs\"}}" },
    { name: "Knotplane-core-deadbeef/apps/web/server.mjs", body: "console.log('ok')" },
    { name: "Knotplane-core-deadbeef/apps/web/.env", body: "must-not-reach-build" },
  ]));
  const directory = join(root, "github-builds");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${id}.tar.gz`), archive, { mode: 0o600 });
  const docker = new FakeDocker();
  const railpackCalls: Array<{ files: readonly { path: string; body: Buffer }[]; image: string }> = [];
  try {
    const result = await new ImageDelivery(docker, undefined, {
      railpackBuild: async (files, image) => { railpackCalls.push({ files, image }); },
    }).buildFromGitHubArchive({
      repository: "https://github.com/Knotplane/core.git",
      ref: "b".repeat(40), subdirectory: "apps/web", image: "knotplane/core:railpack",
    }, directory, { id, sha256: createHash("sha256").update(archive).digest("hex") });
    assert.equal(result.imageId, "sha256:test");
    assert.equal(railpackCalls.length, 1);
    assert.deepEqual(railpackCalls[0]?.files.map((file) => file.path), ["package.json", "server.mjs", ".env"]);
    assert.equal(railpackCalls[0]?.image, "knotplane/core:railpack");
    assert.equal(docker.buffers.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("prefers a root Dockerfile over Railpack and recognizes lowercase dockerfile", async () => {
  const root = await mkdtemp(join(tmpdir(), "knotplane-github-dockerfile-"));
  const id = "d5f3e7b5-412e-4be3-bc3b-15ccb96288a4";
  const archive = gzipSync(tar([
    { name: "Knotplane-core-deadbeef/", type: "5" },
    { name: "Knotplane-core-deadbeef/Dockerfile", body: "FROM scratch\n" },
    { name: "Knotplane-core-deadbeef/dockerfile", body: "FROM scratch\n" },
  ]));
  const directory = join(root, "github-builds");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${id}.tar.gz`), archive, { mode: 0o600 });
  const docker = new FakeDocker();
  try {
    await new ImageDelivery(docker, undefined, {
      railpackBuild: async () => { throw new Error("Railpack must not be called"); },
    }).buildFromGitHubArchive({
      repository: "https://github.com/Knotplane/core.git", ref: "c".repeat(40), image: "knotplane/core:dockerfile",
    }, directory, { id, sha256: createHash("sha256").update(archive).digest("hex") });
    assert.equal(docker.buffers.length, 1);
    assert.equal(docker.buffers[0]?.path.includes("dockerfile=dockerfile"), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("uses a lowercase root dockerfile when Dockerfile is absent", async () => {
  const root = await mkdtemp(join(tmpdir(), "knotplane-github-lowercase-dockerfile-"));
  const id = "f7f3e7b5-412e-4be3-bc3b-15ccb96288a4";
  const archive = gzipSync(tar([
    { name: "Knotplane-core-deadbeef/", type: "5" },
    { name: "Knotplane-core-deadbeef/dockerfile", body: "FROM scratch\n" },
  ]));
  const directory = join(root, "github-builds");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${id}.tar.gz`), archive, { mode: 0o600 });
  const docker = new FakeDocker();
  try {
    await new ImageDelivery(docker, undefined, {
      railpackBuild: async () => { throw new Error("Railpack must not be called"); },
    }).buildFromGitHubArchive({
      repository: "https://github.com/Knotplane/core.git", ref: "e".repeat(40), image: "knotplane/core:lowercase",
    }, directory, { id, sha256: createHash("sha256").update(archive).digest("hex") });
    assert.match(decodeURIComponent(docker.buffers[0]?.path ?? ""), /dockerfile=dockerfile/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("does not fall back when a Railpack build fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "knotplane-github-railpack-failure-"));
  const id = "e6f3e7b5-412e-4be3-bc3b-15ccb96288a4";
  const archive = gzipSync(tar([
    { name: "Knotplane-core-deadbeef/", type: "5" },
    { name: "Knotplane-core-deadbeef/package.json", body: "{}" },
  ]));
  const directory = join(root, "github-builds");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${id}.tar.gz`), archive, { mode: 0o600 });
  const docker = new FakeDocker();
  try {
    await assert.rejects(() => new ImageDelivery(docker, undefined, {
      railpackBuild: async () => { throw new Error("Railpack build failed"); },
    }).buildFromGitHubArchive({
      repository: "https://github.com/Knotplane/core.git", ref: "d".repeat(40), image: "knotplane/core:failed",
    }, directory, { id, sha256: createHash("sha256").update(archive).digest("hex") }), /Railpack build failed/);
    assert.equal(docker.buffers.length, 0);
    assert.equal(docker.calls.some((call) => call.path.startsWith("/images/")), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("GitHub archive parsing supports PAX metadata and refuses swapped or unsafe shared files", async () => {
  const pax = paxRecord("comment=created by git archive\n");
  const gzipped = gzipSync(tar([
    { name: "pax_global_header", body: pax, type: "g" },
    { name: "repo-commit/", type: "5" },
    { name: "repo-commit/Dockerfile", body: "FROM scratch\n" },
  ]));
  assert.match(githubArchiveContextFromGzip(gzipped).toString("utf8"), /Dockerfile/);
  const root = await mkdtemp(join(tmpdir(), "knotplane-github-build-"));
  const directory = join(root, "github-builds");
  const id = "c9ad69e5-5609-4d29-a462-31436b2b9e2f";
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, `${id}.tar.gz`), gzipped, { mode: 0o600 });
    const digest = createHash("sha256").update(gzipped).digest("hex");
    await assert.rejects(() => githubBuildContext(directory, { id, sha256: "0".repeat(64) }), /digest/);
    await rm(join(directory, `${id}.tar.gz`));
    await symlink("/etc/passwd", join(directory, `${id}.tar.gz`));
    await assert.rejects(() => githubBuildContext(directory, { id, sha256: digest }), /invalid|escapes/i);
    await rm(join(directory, `${id}.tar.gz`));
    const unsafe = gzipSync(tar([{ name: "repo/file", type: "2" }]));
    await writeFile(join(directory, `${id}.tar.gz`), unsafe, { mode: 0o600 });
    await assert.rejects(() => githubBuildContext(directory, { id, sha256: createHash("sha256").update(unsafe).digest("hex") }), /unsafe entry/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

function paxRecord(value: string): string {
  for (let length = value.length + 3; length < value.length + 20; length += 1) {
    const result = `${length} ${value}`;
    if (Buffer.byteLength(result) === length) return result;
  }
  throw new Error("Could not make PAX fixture");
}

test("private Git archives reject unapproved repositories and symlink contexts", async () => {
  const root = await mkdtemp(join(tmpdir(), "knotplane-private-git-"));
  const sha = "b".repeat(40);
  const target = join(root, "acme", "private-demo", sha, "__root__.tar");
  await mkdir(join(root, "acme", "private-demo", sha), { recursive: true });
  await writeFile(target, tar([{ name: "link", type: "2" }]), { mode: 0o640 });
  const delivery = new ImageDelivery(new FakeDocker(), {
    directory: root,
    repositories: ["acme/private-demo"],
  });
  await assert.rejects(
    () => delivery.buildFromApprovedPrivateGit({
      repository: "https://github.com/acme/private-demo.git",
      ref: sha,
      image: "private:test",
    }),
    /unsafe entry/,
  );
  await assert.rejects(
    () => delivery.buildFromApprovedPrivateGit({
      repository: "https://github.com/acme/other.git",
      ref: sha,
      image: "private:test",
    }),
    /not approved/,
  );
});

test("private Git mirror configuration requires both an absolute archive directory and allowlist", () => {
  assert.deepEqual(
    privateGitMirrorOptionsFromEnvironment({
      KNOTPLANE_PRIVATE_GIT_MIRROR_DIRECTORY: "/srv/knotplane/private-git",
      KNOTPLANE_PRIVATE_GIT_REPOSITORIES: "acme/demo, Other/repo ",
      KNOTPLANE_PRIVATE_GIT_MIRROR_MAX_BYTES: "1024",
    }),
    {
      directory: "/srv/knotplane/private-git",
      repositories: ["acme/demo", "other/repo"],
      maximumBytes: 1024,
    },
  );
  assert.throws(
    () => privateGitMirrorOptionsFromEnvironment({ KNOTPLANE_PRIVATE_GIT_REPOSITORIES: "acme/demo" }),
    /requires both/,
  );
  assert.throws(
    () => privateGitMirrorOptionsFromEnvironment({
      KNOTPLANE_PRIVATE_GIT_MIRROR_DIRECTORY: "relative/private-git",
      KNOTPLANE_PRIVATE_GIT_REPOSITORIES: "acme/demo",
    }),
    /absolute path/,
  );
});

test("publishes and removes a one-service Traefik config", async () => {
  const directory = await mkdtemp(join(tmpdir(), "knotplane-routes-"));
  const publisher = new TraefikRoutePublisher(directory, 0);
  const serviceId = "cc641b9a-d1b1-4ec5-9f7c-5b63e5422af8";
  await publisher.publish({
    serviceId,
    hostnames: ["app.example.test", "www.example.test"],
    target: `knotplane-revision-${serviceId.replaceAll("-", "")}`,
    port: 3000,
    certificateResolver: "letsencrypt",
  });
  const content = await readFile(
    join(directory, `service-${serviceId}.yml`),
    "utf8",
  );
  assert.match(
    content,
    /Host\(`app.example.test`\) \|\| Host\(`www.example.test`\)/,
  );
  assert.match(
    content,
    /http:\/\/knotplane-revision-cc641b9ad1b14ec59f7c5b63e5422af8:3000/,
  );
  assert.match(content, /certResolver: letsencrypt/);
  await publisher.unpublish(serviceId);
  await assert.rejects(
    readFile(join(directory, `service-${serviceId}.yml`), "utf8"),
  );
});

test("DNS-01 wildcard routes are confined to the dedicated preview suffix", async () => {
  const directory = await mkdtemp(join(tmpdir(), "knotplane-dns01-routes-"));
  try {
    const publisher = new TraefikRoutePublisher(directory, 0, "previews.example.test");
    const serviceId = "cc641b9a-d1b1-4ec5-9f7c-5b63e5422af8";
    await publisher.publish({ serviceId, hostnames: ["pr-42.previews.example.test"], target: "knotplane-revision-cc641b9ad1b14ec59f7c5b63e5422af8", port: 3000, certificateResolver: "preview-dns01", dns01PreviewSuffix: "previews.example.test" });
    const content = await readFile(join(directory, `service-${serviceId}.yml`), "utf8");
    assert.match(content, /main: previews\.example\.test/);
    assert.match(content, /'\*\.previews\.example\.test'/);
    await assert.rejects(() => publisher.publish({ serviceId, hostnames: ["admin.example.test"], target: "knotplane-revision-cc641b9ad1b14ec59f7c5b63e5422af8", port: 3000, certificateResolver: "preview-dns01", dns01PreviewSuffix: "previews.example.test" }), /preview suffix/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("holds the configured propagation grace after an atomic route update", async () => {
  const directory = await mkdtemp(join(tmpdir(), "knotplane-routes-"));
  const publisher = new TraefikRoutePublisher(directory, 20);
  const startedAt = Date.now();
  await publisher.publish({
    serviceId: "cc641b9a-d1b1-4ec5-9f7c-5b63e5422af8",
    hostnames: ["app.example.test"],
    target: "knotplane-revision-cc641b9ad1b14ec59f7c5b63e5422af8",
    port: 3000,
  });
  assert.ok(Date.now() - startedAt >= 15);
});

test("treats Docker JSON-lines errors in a successful response as failures", () => {
  assert.throws(
    () =>
      assertStreamSucceeded(
        '{"status":"building"}\n{"errorDetail":{"message":"Dockerfile failed"}}\n',
      ),
    /Dockerfile failed/,
  );
  assert.throws(
    () => assertStreamSucceeded({ error: "registry credentials rejected" }),
    /registry credentials rejected/,
  );
  assert.throws(
    () =>
      assertStreamSucceeded({
        errorDetail: { message: "remote context failed" },
      }),
    /remote context failed/,
  );
  assert.doesNotThrow(() => assertStreamSucceeded('{"status":"done"}\n'));
});
