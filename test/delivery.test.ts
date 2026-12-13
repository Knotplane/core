import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DockerResponse, DockerTransport } from "../src/agent/docker.ts";
import {
  assertStreamSucceeded,
  ImageDelivery,
  privateGitMirrorOptionsFromEnvironment,
  remoteGitContext,
  TraefikRoutePublisher,
  validateBuild,
} from "../src/agent/delivery.ts";

class FakeDocker implements DockerTransport {
  readonly calls: Array<{ method: string; path: string }> = [];
  readonly buffers: Array<{ method: string; path: string; body: Buffer; contentType?: string }> = [];
  async request(method: string, path: string): Promise<DockerResponse> {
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
