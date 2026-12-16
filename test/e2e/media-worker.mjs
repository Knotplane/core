import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (process.env.KNOTPLANE_E2E !== "1") {
  console.log("skip: set KNOTPLANE_E2E=1");
  process.exit(0);
}
const { UnixDockerTransport } = await import("../../src/agent/docker.ts");
const { executeMedia } = await import("../../src/agent/media.ts");
const docker = new UnixDockerTransport(
  process.env.DOCKER_SOCKET ?? "/var/run/docker.sock",
  30_000,
);
const ids = {
  instanceId: randomUUID(),
  groupId: randomUUID(),
  operationId: randomUUID(),
};
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII",
  "base64",
).toString("base64url");
const transformed = await executeMedia(docker, "transform", {
  ...ids,
  kind: "image",
  input: png,
  format: "webp",
  width: 1,
  height: 1,
  quality: 80,
});
assert.equal(transformed.contentType, "image/webp");
assert.ok(Buffer.from(transformed.body, "base64url").length > 10);
const capture = await executeMedia(docker, "capture", {
  ...ids,
  operationId: randomUUID(),
  kind: "browser",
  input: Buffer.from("<main><h1>isolated</h1></main>").toString("base64url"),
  format: "png",
  width: 320,
  height: 200,
  url: "https://fixture.example/",
});
assert.equal(capture.contentType, "image/png");
assert.ok(
  Buffer.from(capture.body, "base64url").subarray(0, 8).equals(
    Buffer.from("89504e470d0a1a0a", "hex"),
  ),
);
const pdf = await executeMedia(docker, "pdf", {
  ...ids,
  operationId: randomUUID(),
  kind: "browser",
  input: Buffer.from("<main>pdf</main>").toString("base64url"),
  format: "pdf",
  width: 320,
  height: 200,
  url: "https://fixture.example/",
});
assert.equal(pdf.contentType, "application/pdf");
assert.ok(
  Buffer.from(pdf.body, "base64url").subarray(0, 4).equals(Buffer.from("%PDF")),
);
console.log("media worker image and isolated browser verified");
