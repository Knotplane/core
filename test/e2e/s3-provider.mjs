#!/usr/bin/env node
/**
 * Opt-in S3-provider proof. It uses only a temporary TLS S3rver on loopback,
 * disposable test credentials, and helper dependencies outside core.
 * S3rver's V4 verifier is incomplete, therefore this also compares our exact
 * signature against the AWS SDK S3RequestPresigner before issuing requests.
 */
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Groups } from "../../src/control/groups.ts";
import { execute, install } from "../../src/control/s3-storage.ts";
import { Store } from "../../src/control/store.ts";

const execFileAsync = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const helperDirectory = process.env.KNOTPLANE_S3_HELPER_DIR;
if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Refusing to run. Set KNOTPLANE_E2E=1.");
if (!helperDirectory || !isAbsolute(helperDirectory)) throw new Error("KNOTPLANE_S3_HELPER_DIR must be an absolute helper directory");

const requireHelper = createRequire(resolve(helperDirectory, "package.json"));
const S3rver = requireHelper("s3rver");
const AWSAccount = requireHelper("s3rver/lib/models/account");
const { S3RequestPresigner } = requireHelper("@aws-sdk/s3-request-presigner");
const { HttpRequest } = requireHelper("@smithy/core/protocols");
const temporary = await mkdtemp(resolve(tmpdir(), "knotplane-s3-provider-"));
const certificate = resolve(temporary, "s3-cert.pem");
const key = resolve(temporary, "s3-key.pem");
const objectDirectory = resolve(temporary, "objects");
const stateDirectory = resolve(temporary, "state");
const bucket = "knotplane-e2e-assets";
const credentials = { accessKeyId: "KNOTPLANETEST", secretAccessKey: "knotplane-s3rver-secret" };
AWSAccount.DUMMY_ACCOUNT.createKeyPair(credentials.accessKeyId, credentials.secretAccessKey);
let s3rver;
let store;
let certificateAuthority;

class NodeSha256 {
  constructor(secret) {
    this.value = secret === undefined
      ? createHash("sha256")
      : createHmac("sha256", secret);
  }
  update(value) { this.value.update(value); return this; }
  digest() { return Promise.resolve(this.value.digest()); }
}

function parseAmzDate(value) {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value ?? "");
  if (!match) throw new Error("presigned URL did not include a valid X-Amz-Date");
  return new Date(Date.UTC(...match.slice(1).map(Number).map((part, index) => index === 1 ? part - 1 : part)));
}

function request(urlText, method, body) {
  const url = new URL(urlText);
  return new Promise((resolve, reject) => {
    const request = https.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      ca: certificateAuthority,
      rejectUnauthorized: true,
      headers: body === undefined ? undefined : { "content-length": Buffer.byteLength(body) },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({ status: response.statusCode ?? 500, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.on("error", reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

function operation(context, action, input) {
  return execute(context, "s3", action, input);
}

async function compareSdkSignature(signed) {
  const url = new URL(signed.url);
  const query = Object.fromEntries([...url.searchParams.entries()].filter(([key]) => !key.startsWith("X-Amz-")));
  const signer = new S3RequestPresigner({
    credentials,
    region: "us-east-1",
    sha256: NodeSha256,
    uriEscapePath: false,
  });
  const expected = await signer.presign(new HttpRequest({
    protocol: "https:", hostname: url.hostname, port: Number(url.port),
    method: signed.method, path: url.pathname, query, headers: { host: url.host },
  }), {
    expiresIn: Number(url.searchParams.get("X-Amz-Expires")),
    signingDate: parseAmzDate(url.searchParams.get("X-Amz-Date")),
  });
  assert.equal(expected.query["X-Amz-Signature"], url.searchParams.get("X-Amz-Signature"), "Control signature must match the AWS SDK presigner");
}

try {
  await execFileAsync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-sha256", "-nodes",
    "-keyout", key, "-out", certificate, "-days", "1",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ]);
  const [keyPem, certPem] = await Promise.all([readFile(key), readFile(certificate)]);
  certificateAuthority = certPem;
  s3rver = new S3rver({
    address: "127.0.0.1", port: 0, key: keyPem, cert: certPem,
    directory: objectDirectory, configureBuckets: [{ name: bucket }],
    vhostBuckets: false, allowMismatchedSignatures: false, resetOnClose: true, silent: true,
  });
  const address = await s3rver.run();
  const endpoint = `https://127.0.0.1:${address.port}`;

  store = new Store(stateDirectory);
  const project = store.createProject("S3 provider E2E");
  const environment = store.createEnvironment(project.id, `development-${randomUUID().slice(0, 8)}`);
  const group = new Groups(store).create(environment.id, { name: "assets" });
  install(store);
  const context = { store, agent: {}, backups: {}, changes: {}, environmentId: environment.id, projectId: project.id, groupId: group.id, owner: true };
  const external = await operation(context, "create", {
    name: "external", provider: { endpoint, bucket, prefix: "tenant/", region: "us-east-1", ...credentials },
  });
  const scope = { storeId: external.id };

  const put = await operation(context, "presign", { ...scope, operation: "put", key: "docs/hello.txt" });
  await compareSdkSignature(put);
  let response = await request(put.url, put.method, "hello external S3");
  assert.equal(response.status, 200, "signed PUT should reach the local HTTPS provider");

  const get = await operation(context, "presign", { ...scope, operation: "get", key: "docs/hello.txt" });
  await compareSdkSignature(get);
  response = await request(get.url, get.method);
  assert.equal(response.status, 200);
  assert.equal(response.body.toString(), "hello external S3");

  const list = await operation(context, "presign", { ...scope, operation: "list", prefix: "docs/" });
  await compareSdkSignature(list);
  response = await request(list.url, list.method);
  assert.equal(response.status, 200);
  assert.match(response.body.toString(), /docs\/hello\.txt/);

  const begin = await operation(context, "presign", { ...scope, operation: "multipart-create", key: "docs/full.txt" });
  response = await request(begin.url, begin.method);
  assert.equal(response.status, 200, "provider should create an external multipart upload");
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(response.body.toString())?.[1];
  assert.ok(uploadId, "provider should return an opaque multipart upload ID");
  const parts = [];
  for (const [partNumber, body] of [[1, "hello "], [2, "multipart"]]) {
    const part = await operation(context, "presign", { ...scope, operation: "multipart-upload", key: "docs/full.txt", uploadId, partNumber });
    await compareSdkSignature(part);
    response = await request(part.url, part.method, body);
    assert.equal(response.status, 200);
    parts.push({ partNumber, etag: String(response.headers.etag ?? "").replaceAll('"', "") });
  }
  const complete = await operation(context, "presign", { ...scope, operation: "multipart-complete", key: "docs/full.txt", uploadId });
  await compareSdkSignature(complete);
  const completeBody = `<CompleteMultipartUpload>${parts.map((part) => `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>\"${part.etag}\"</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
  response = await request(complete.url, complete.method, completeBody);
  assert.equal(response.status, 200, "provider should complete a signed multipart upload");
  const full = await operation(context, "presign", { ...scope, operation: "get", key: "docs/full.txt" });
  response = await request(full.url, full.method);
  assert.equal(response.status, 200);
  assert.equal(response.body.toString(), "hello multipart");

  const remove = await operation(context, "presign", { ...scope, operation: "delete", key: "docs/hello.txt" });
  await compareSdkSignature(remove);
  response = await request(remove.url, remove.method);
  assert.ok(response.status === 200 || response.status === 204, "signed DELETE should reach the provider");
  process.stdout.write("Knotplane local HTTPS S3 provider test passed.\n");
} finally {
  store?.close();
  if (s3rver?.httpServer?.listening) await s3rver.close();
  await rm(temporary, { recursive: true, force: true });
}
