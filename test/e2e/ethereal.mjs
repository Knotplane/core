#!/usr/bin/env node
/**
 * Opt-in external smoke test. Knotplane sends one synthetic message to a
 * loopback HTTPS provider adapter. The adapter relays only to the temporary
 * Ethereal account created for this run and never logs credentials or URLs.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import https from "node:https";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
if (process.env.KNOTPLANE_ETHEREAL_E2E !== "1")
  throw new Error("Refusing to run. Set KNOTPLANE_ETHEREAL_E2E=1 for the Ethereal-only smoke test.");
const helperDirectory = process.env.KNOTPLANE_ETHEREAL_HELPER_DIR;
if (!helperDirectory || !isAbsolute(helperDirectory))
  throw new Error("KNOTPLANE_ETHEREAL_HELPER_DIR must be an absolute temporary workspace with nodemailer installed.");
let nodemailer;
let ImapFlow;
try {
  const requireHelper = createRequire(resolve(helperDirectory, "package.json"));
  nodemailer = requireHelper("nodemailer");
  ({ ImapFlow } = requireHelper("imapflow"));
} catch {
  throw new Error("nodemailer and imapflow must be installed in KNOTPLANE_ETHEREAL_HELPER_DIR only.");
}

const temporary = await mkdtemp(resolve(tmpdir(), "knotplane-ethereal-"));
const certificate = resolve(temporary, "provider-cert.pem");
const key = resolve(temporary, "provider-key.pem");
let server;
let relayed = false;
let etherealMessageId;
const providerBearer = "knotplane-ethereal-test-provider-token";
function listen(value) {
  return new Promise((resolveListen, reject) => {
    value.once("error", reject);
    value.listen(0, "127.0.0.1", () => {
      value.off("error", reject);
      resolveListen();
    });
  });
}
function close(value) {
  return new Promise((resolveClose, reject) => value.close((error) => (error ? reject(error) : resolveClose())));
}

try {
  const account = await nodemailer.createTestAccount();
  const transport = nodemailer.createTransport({
    host: "smtp.ethereal.email", port: 587, secure: false, requireTLS: true,
    auth: { user: account.user, pass: account.pass },
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 10_000,
  });
  await execFileAsync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-sha256", "-nodes",
    "-keyout", key, "-out", certificate, "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ]);
  const [keyPem, certPem] = await Promise.all([readFile(key), readFile(certificate)]);
  server = https.createServer({ key: keyPem, cert: certPem }, async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== "/send") throw new Error("Unexpected provider request");
      assert.equal(request.headers.authorization, `Bearer ${providerBearer}`);
      if (relayed) throw new Error("The Ethereal adapter accepts one relay only");
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(request.headers["idempotency-key"], payload.id);
      assert.match(payload.id, /^[0-9a-f-]{36}$/i);
      assert.deepEqual({ ...payload, id: "message-id" }, {
        id: "message-id", from: "noreply@example.invalid", to: "recipient@example.invalid",
        subject: "synthetic", body: { synthetic: true },
      });
      const info = await transport.sendMail({
        from: account.user, to: account.user, subject: payload.subject,
        text: JSON.stringify(payload.body),
      });
      assert.ok(nodemailer.getTestMessageUrl(info), "Ethereal did not return a test receipt URL");
      relayed = true;
      etherealMessageId = String(info.messageId);
      response.writeHead(202, { "x-provider-message-id": String(info.messageId) });
      response.end("accepted");
    } catch {
      response.writeHead(502);
      response.end("provider relay failed");
    }
  });
  await listen(server);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const child = String.raw`
    import assert from "node:assert/strict";
    import { mkdtemp, rm } from "node:fs/promises";
    import { tmpdir } from "node:os";
    import { join, resolve } from "node:path";
    import { createApp } from "./src/control/app.ts";
    import { Backups } from "./src/control/backups.ts";
    import { Changes } from "./src/control/changes.ts";
    import { Platform } from "./src/control/platform.ts";
    import { Store } from "./src/control/store.ts";
    const directory = await mkdtemp(join(tmpdir(), "knotplane-ethereal-control-"));
    const store = new Store(directory);
    const agent = { healthy: async () => true, logs: async () => ({ logs: "" }) };
    const changes = new Changes(store);
    const backups = new Backups(store, store.resources, agent);
    const platform = new Platform({ store, agent, backups, changes });
    const app = createApp({ allowPasswordSetupForTests: true, store, agent, changes, backups, platform, resources: store.resources, reconciler: { reconcileOne: async () => undefined }, resourceReconciler: { reconcileOne: async () => undefined }, publicDir: resolve("public"), sessionTtlMs: 60000 });
    const request = (path, body, cookie) => new Request("http://control.test" + path, { method: "POST", headers: { "content-type": "application/json", origin: "http://control.test", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
    try {
      const setup = await app.request(request("/api/v1/setup", { token: store.setupToken(), password: "a safely long ethereal password" }));
      assert.equal(setup.status, 201);
      const cookie = setup.headers.get("set-cookie").split(";")[0];
      const projectResponse = await app.request(request("/api/v1/projects", { name: "Ethereal" }, cookie));
      const project = await projectResponse.json();
      const environmentResponse = await app.request(request("/api/v1/environments", { projectId: project.id, name: "E2E" }, cookie));
      const environment = await environmentResponse.json();
      const call = async (domain, action, body) => {
        const response = await app.request(request("/api/v1/platform/" + domain + "/" + action, { environmentId: environment.id, ...body }, cookie));
        assert.equal(response.status, 200);
        return response.json();
      };
      const mailbox = await call("mail", "create", { name: "ethereal", allowedFrom: ["noreply@example.invalid"], inboundToken: "ethereal-inbound-token" });
      const sent = await call("mail", "send", { mailboxId: mailbox.id, from: "noreply@example.invalid", to: "recipient@example.invalid", subject: "synthetic", body: { synthetic: true }, idempotencyKey: "ethereal-one" });
      await platform.tick();
      const listed = await call("mail", "list", {});
      assert.equal(listed.find((item) => item.id === sent.id).state, "accepted_by_provider");
      const inbound = await call("mail", "inbound", { mailboxId: mailbox.id, token: "ethereal-inbound-token", from: "ethereal@example.invalid", to: "noreply@example.invalid", body: { providerReceipt: true } });
      assert.equal(inbound.state, "received");
      console.log(JSON.stringify({ sent: sent.id, inbound: inbound.id }));
    } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
  `;
  const result = await execFileAsync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", child], {
    cwd: coreDirectory,
    env: { ...process.env, NODE_EXTRA_CA_CERTS: certificate, KNOTPLANE_MAIL_PROVIDER_URL: `https://127.0.0.1:${address.port}/send`, KNOTPLANE_MAIL_PROVIDER_TOKEN: providerBearer },
  });
  const ids = JSON.parse(result.stdout.trim());
  assert.match(ids.sent, /^[0-9a-f-]{36}$/i);
  assert.match(ids.inbound, /^[0-9a-f-]{36}$/i);
  assert.equal(relayed, true, "The loopback provider did not relay the synthetic message to Ethereal");
  const imap = new ImapFlow({
    host: "imap.ethereal.email", port: 993, secure: true,
    auth: { user: account.user, pass: account.pass }, socketTimeout: 10_000, logger: false,
  });
  try {
    await imap.connect();
    await imap.mailboxOpen("INBOX");
    let found = false;
    for (let attempt = 0; attempt < 10 && !found; attempt += 1) {
      const matches = await imap.search({ header: { "message-id": etherealMessageId } }, { uid: true });
      found = Array.isArray(matches) && matches.length > 0;
      if (!found) await new Promise((resolveWait) => setTimeout(resolveWait, 1_000));
    }
    assert.equal(found, true, "Ethereal IMAP did not expose the synthetic message within ten seconds");
  } finally {
    await imap.logout().catch(() => undefined);
  }
  console.log("Knotplane Ethereal mail smoke test passed.");
} finally {
  if (server?.listening) await close(server);
  await rm(temporary, { recursive: true, force: true });
}
