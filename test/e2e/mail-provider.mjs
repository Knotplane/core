#!/usr/bin/env node
/**
 * Opt-in mail transport proof. It runs a local TLS-only provider with a
 * temporary certificate and trusts that certificate only in the child process.
 * No Docker, public hostname, recipient, or provider account is used.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

if (process.env.KNOTPLANE_E2E !== "1")
  throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 for the local mail transport proof.");

const temporary = await mkdtemp(resolve(tmpdir(), "knotplane-mail-provider-"));
const certificate = resolve(temporary, "provider-cert.pem");
const key = resolve(temporary, "provider-key.pem");
const requests = [];
const attempts = new Map();
let server;

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}
function close(server) {
  return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

try {
  await execFileAsync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-sha256", "-nodes",
    "-keyout", key, "-out", certificate, "-days", "1",
    "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ]);
  const [keyPem, certPem] = await Promise.all([readFile(key), readFile(certificate)]);
  server = https.createServer({ key: keyPem, cert: certPem }, (request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/send");
      assert.equal(request.headers.authorization, "Bearer local-test-token");
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const idempotencyKey = request.headers["idempotency-key"];
      assert.equal(idempotencyKey, payload.id);
      const seen = (attempts.get(payload.id) ?? 0) + 1;
      attempts.set(payload.id, seen);
      requests.push({ payload, idempotencyKey, seen });
      if (payload.body?.mode === "fail-once" && seen === 1) {
        response.writeHead(503);
        response.end("try again");
        return;
      }
      response.writeHead(202, { "x-provider-message-id": `local-${payload.id}` });
      response.end("accepted");
    });
  });
  await listen(server);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const child = String.raw`
    import assert from "node:assert/strict";
    import { mkdtemp, rm } from "node:fs/promises";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { Changes } from "./src/control/changes.ts";
    import { execute, tick } from "./src/control/automation.ts";
    import { Store } from "./src/control/store.ts";
    const directory = await mkdtemp(join(tmpdir(), "knotplane-mail-child-"));
    const store = new Store(directory);
    try {
      const project = store.createProject("Mail transport");
      const environment = store.createEnvironment(project.id, "Development");
      const context = { store, agent: {}, backups: {}, changes: new Changes(store), environmentId: environment.id, projectId: project.id, groupId: environment.id, owner: true };
      const run = (domain, action, input = {}) => execute(context, domain, action, input);
      const queue = await run("queues", "create", { name: "inbound" });
      const mailbox = await run("mail", "create", { name: "local", allowedFrom: ["noreply@example.invalid"], inboundToken: "inbound-local-token" });
      const accepted = await run("mail", "send", { mailboxId: mailbox.id, from: "noreply@example.invalid", to: "recipient@example.invalid", subject: "local", body: { mode: "ok" }, idempotencyKey: "first" });
      const inbound = await run("mail", "inbound", { mailboxId: mailbox.id, token: "inbound-local-token", queueId: queue.id, from: "reply@example.invalid", to: "noreply@example.invalid", body: { reply: true } });
      await Promise.all([tick(context), tick(context)]);
      const retryable = await run("mail", "send", { mailboxId: mailbox.id, from: "noreply@example.invalid", to: "recipient@example.invalid", body: { mode: "fail-once" }, idempotencyKey: "retry" });
      await tick(context);
      let listed = await run("mail", "list");
      assert.equal(listed.find((item) => item.id === retryable.id).state, "failed");
      await run("mail", "retry", { mailId: retryable.id });
      await tick(context);
      listed = await run("mail", "list");
      assert.equal(listed.find((item) => item.id === accepted.id).state, "accepted_by_provider");
      assert.equal(listed.find((item) => item.id === retryable.id).state, "accepted_by_provider");
      assert.equal(listed.find((item) => item.id === inbound.id).state, "received");
      const leased = await run("queues", "receive", { queueId: queue.id });
      assert.equal(leased.length, 1);
      console.log(JSON.stringify({ accepted: accepted.id, retryable: retryable.id, inbound: inbound.id }));
    } finally {
      store.close();
      await rm(directory, { recursive: true, force: true });
    }
  `;
  const result = await execFileAsync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", child],
    {
      cwd: coreDirectory,
      env: {
        ...process.env,
        NODE_EXTRA_CA_CERTS: certificate,
        KNOTPLANE_MAIL_PROVIDER_URL: `https://127.0.0.1:${address.port}/send`,
        KNOTPLANE_MAIL_PROVIDER_TOKEN: "local-test-token",
      },
    },
  );
  const ids = JSON.parse(result.stdout.trim());
  assert.equal(requests.filter((request) => request.payload.id === ids.accepted).length, 1);
  assert.equal(requests.filter((request) => request.payload.id === ids.retryable).length, 2);
  assert.ok(requests.every((request) => request.idempotencyKey === request.payload.id));
  console.log("Knotplane local HTTPS mail provider test passed.");
} finally {
  if (server?.listening) await close(server);
  await rm(temporary, { recursive: true, force: true });
}
