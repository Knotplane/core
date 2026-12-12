import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DockerResponse, DockerTransport } from "../src/agent/docker.ts";
import {
  assertStreamSucceeded,
  ImageDelivery,
  remoteGitContext,
  TraefikRoutePublisher,
  validateBuild,
} from "../src/agent/delivery.ts";

class FakeDocker implements DockerTransport {
  readonly calls: Array<{ method: string; path: string }> = [];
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
