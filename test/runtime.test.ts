import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execute, install, prepareBindingInvocation, prepareWorkerAppToolIntent, prepareWorkerBindingIntent, renderDynamicSite, resolveBinding, tick } from "../src/control/runtime.ts";
import { execute as dataExecute, install as installDataPlane, siteAsset } from "../src/control/data-plane.ts";
import type { PlatformContext } from "../src/control/platform-contract.ts";
import { Store } from "../src/control/store.ts";
import { Groups } from "../src/control/groups.ts";

const source = Buffer.from("async (input) => ({ answer: input.value + 1 })").toString("base64url");
const sandboxPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x80, 0x42]);

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-runtime-"));
  const store = new Store(directory);
  const project = store.createProject("Runtime project");
  const environment = store.createEnvironment(project.id, "Development");
  const group = new Groups(store).create(environment.id, { name: "runtime" });
  const calls: Array<Record<string, unknown>> = [];
  const context: PlatformContext = {
    store,
    agent: {
      platform: async (domain: string, action: string, input: Record<string, unknown>) => {
        calls.push({ domain, action, ...input });
        if (action === "gc") return { removed: 0 };
        if (action === "sandbox") {
          const artifacts = Array.isArray(input.artifacts) ? input.artifacts : [];
          if (artifacts.length === 0) return { status: "succeeded", durationMs: 12, stdout: "sandbox works", exitCode: 0, artifacts: {} };
          if (artifacts.includes("too-large.bin")) return { status: "succeeded", durationMs: 12, stdout: "sandbox works", exitCode: 0, artifacts: { "too-large.bin": Buffer.alloc(64 * 1024 + 1, 1).toString("base64url") } };
          if (artifacts.includes("image.png")) return { status: "succeeded", durationMs: 12, stdout: "sandbox works", exitCode: 0, artifacts: { "index.html": Buffer.from("<main>built</main>").toString("base64url"), "image.png": sandboxPng.toString("base64url") } };
          return { status: "succeeded", durationMs: 12, stdout: "sandbox works", exitCode: 0, artifacts: { "index.html": Buffer.from("<main>built</main>").toString("base64url") } };
        }
        if (action === "sandbox-preview") return { status: "succeeded", durationMs: 12, statusCode: 200, contentType: "text/html", body: Buffer.from("<main>local preview</main>").toString("base64url") };
        return { status: "succeeded", durationMs: 12, output: { answer: 2 } };
      },
    } as never,
    backups: {} as never,
    changes: {} as never,
    environmentId: environment.id,
    projectId: project.id,
    groupId: group.id,
    owner: true,
  };
  install(store);
  return { directory, store, context, calls };
}

test("trusted worker pins encrypted revisions and runs only through the agent boundary", async () => {
  const { directory, store, context, calls } = fixture();
  try {
    await assert.rejects(() => execute(context, "workers", "create", { name: "nope", code: source }), /trusted/);
    const worker = await execute(context, "workers", "create", { name: "counter", trusted: true, code: source, expiresInSeconds: 60 }) as { id: string; revisionId: string };
    assert.match(worker.id, /^[0-9a-f-]{36}$/);
    assert.equal((await execute(context, "workers", "list", {} ) as Array<unknown>).length, 1);
    const revision = await execute(context, "workers", "revision", { workerId: worker.id, code: source }) as { revisionId: string };
    const run = await execute(context, "workers", "run", { workerId: worker.id, revisionId: revision.revisionId, input: { value: 1 }, idempotencyKey: "counter-1" }) as { id: string; status: string; durationMs: number; output: unknown; error: unknown };
    assert.equal(run.status, "succeeded"); assert.equal(run.durationMs, 12); assert.deepEqual(run.output, { answer: 2 }); assert.equal(run.error, null);
    assert.equal(calls.filter((call) => call.action === "run").length, 1);
    await assert.rejects(() => execute(context, "workers", "run", { workerId: worker.id, input: { value: 99 }, idempotencyKey: "counter-1" }), /conflicts/);
    // The original revision is deliberately non-runnable after an edit.
    await assert.rejects(() => execute(context, "workers", "run", { workerId: worker.id, revisionId: worker.revisionId, input: { value: 1 } }), /Superseded/);
    const encrypted = store.db.prepare("SELECT code_secret FROM runtime_revisions WHERE id = ?").get(revision.revisionId) as { code_secret: string };
    assert.equal(encrypted.code_secret.includes(source), false);
    assert.equal(calls[0]?.instanceId, store.instanceId());
    assert.equal(calls[0]?.trusted, true);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("trusted TypeScript workers compile one exported handler before it reaches the Agent", async () => {
  const { directory, store, context, calls } = fixture();
  try {
    const typeScript = Buffer.from("export default async (input: { value: number }): Promise<{ answer: number }> => ({ answer: input.value + 1 })").toString("base64url");
    const worker = await execute(context, "workers", "create", { name: "typed", trusted: true, language: "typescript", code: typeScript }) as { id: string; revisionId: string };
    await execute(context, "workers", "run", { workerId: worker.id, input: { value: 1 } });
    const supplied = String(calls.find((call) => call.action === "run")?.code);
    const compiled = Buffer.from(supplied, "base64url").toString("utf8");
    assert.match(compiled, /async \(input\)\s*=>/);
    assert.equal(compiled.includes("Promise<"), false);
    await assert.rejects(() => execute(context, "workers", "create", { name: "imports", trusted: true, language: "typescript", code: Buffer.from("import value from 'package'; export default async () => value").toString("base64url") }), /may not import/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("runtime idempotency is scoped and rejects a different payload in the same execution", async () => {
  const { directory, store, context } = fixture();
  try {
    const item = await execute(context, "workers", "create", { name: "scoped", trusted: true, code: source }) as { id: string };
    const first = await execute(context, "workers", "run", { workerId: item.id, input: { value: 1 }, idempotencyKey: "same" }) as { id: string };
    const second = await execute(context, "workers", "run", { workerId: item.id, input: { value: 1 }, idempotencyKey: "same" }) as { id: string };
    assert.equal(first.id, second.id);
    await assert.rejects(() => execute(context, "workers", "run", { workerId: item.id, input: { value: 2 }, idempotencyKey: "same" }), /conflicts/);
    const another = await execute({ ...context, groupId: crypto.randomUUID() }, "workers", "list", {});
    assert.deepEqual(another, []);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("runtime persists Agent measurements without treating missing metrics as zero", async () => {
  const { directory, store, context } = fixture();
  try {
    (context.agent as { platform: (domain: string, action: string, input: Record<string, unknown>) => Promise<unknown> }).platform = async () => ({ status: "succeeded", durationMs: 8, output: { answer: 2 }, metrics: { cpuTimeMs: 3, memoryBytes: 128, networkBytes: 0 } });
    const worker = await execute(context, "workers", "create", { name: "metered", trusted: true, code: source }) as { id: string };
    const run = await execute(context, "workers", "run", { workerId: worker.id }) as { id: string };
    const persisted = store.db.prepare("SELECT cpu_time_ms,memory_bytes,network_bytes FROM runtime_runs WHERE id = ?").get(run.id) as { cpu_time_ms: number; memory_bytes: number; network_bytes: number };
    assert.deepEqual({ ...persisted }, { cpu_time_ms: 3, memory_bytes: 128, network_bytes: 0 });
    (context.agent as { platform: (domain: string, action: string, input: Record<string, unknown>) => Promise<unknown> }).platform = async () => ({ status: "succeeded", durationMs: 8, output: { answer: 2 } });
    const unavailable = await execute(context, "workers", "create", { name: "unmetered", trusted: true, code: source }) as { id: string };
    const unmetered = await execute(context, "workers", "run", { workerId: unavailable.id }) as { id: string };
    const absent = store.db.prepare("SELECT cpu_time_ms FROM runtime_runs WHERE id = ?").get(unmetered.id) as { cpu_time_ms: number | null };
    assert.equal(absent.cpu_time_ms, null);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("runtime enforces the declared worker and group concurrency ceilings", async () => {
  const { directory, store, context } = fixture();
  try {
    const item = await execute(context, "workers", "create", { name: "limited", trusted: true, code: source, maxConcurrent: 1 }) as { id: string; revisionId: string; maxConcurrent: number };
    assert.equal(item.maxConcurrent, 1);
    store.db.prepare("INSERT INTO runtime_runs(id,project_id,environment_id,group_id,worker_id,revision_id,session_id,kind,status,request_key,input_hash,started_at) VALUES (?, ?, ?, ?, ?, ?, NULL, 'worker', 'running', NULL, 'test', ?)").run(crypto.randomUUID(), context.projectId, context.environmentId, context.groupId, item.id, item.revisionId, Date.now());
    await assert.rejects(() => execute(context, "workers", "run", { workerId: item.id }), /concurrency limit/);
    store.db.prepare("UPDATE runtime_runs SET status = 'failed', completed_at = ? WHERE worker_id = ?").run(Date.now(), item.id);
    const higher = await execute(context, "workers", "create", { name: "parallel", trusted: true, code: source, maxConcurrent: 2 }) as { maxConcurrent: number };
    assert.equal(higher.maxConcurrent, 2);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("runtime restart recovery releases abandoned execution and dynamic-site capacity only once", async () => {
  const { directory, store, context } = fixture();
  let reopened: Store | undefined;
  try {
    const worker = await execute(context, "workers", "create", { name: "restartable", trusted: true, code: source }) as { id: string; revisionId: string };
    const session = await execute(context, "sessions", "create", { name: "restart-session", workerId: worker.id }) as { id: string };
    const site = await execute(context, "sessions", "publishDynamic", { sessionId: session.id }) as { id: string };
    const runId = crypto.randomUUID();
    store.db.prepare("INSERT INTO runtime_runs(id,project_id,environment_id,group_id,worker_id,revision_id,session_id,kind,status,request_key,input_hash,started_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'worker', 'running', NULL, '', ?)").run(runId, context.projectId, context.environmentId, context.groupId, worker.id, worker.revisionId, session.id, Date.now() - 10);
    store.db.prepare("UPDATE runtime_dynamic_sites SET active_runs = 1 WHERE id = ?").run(site.id);
    // Repeated request-level install calls must leave live reservations alone.
    install(store);
    assert.equal((store.db.prepare("SELECT status FROM runtime_runs WHERE id = ?").get(runId) as { status: string }).status, "running");
    assert.equal((store.db.prepare("SELECT active_runs FROM runtime_dynamic_sites WHERE id = ?").get(site.id) as { active_runs: number }).active_runs, 1);
    store.close();
    reopened = new Store(directory);
    install(reopened);
    const recovered = reopened.db.prepare("SELECT status, completed_at, error FROM runtime_runs WHERE id = ?").get(runId) as { status: string; completed_at: number | null; error: string | null };
    assert.equal(recovered.status, "failed");
    assert.ok(recovered.completed_at); assert.match(String(recovered.error), /interrupted/);
    assert.equal((reopened.db.prepare("SELECT active_runs FROM runtime_dynamic_sites WHERE id = ?").get(site.id) as { active_runs: number }).active_runs, 0);
    // Recovery is startup-only. A second install does not rewrite settled rows.
    const completedAt = recovered.completed_at;
    install(reopened);
    assert.equal((reopened.db.prepare("SELECT completed_at FROM runtime_runs WHERE id = ?").get(runId) as { completed_at: number }).completed_at, completedAt);
  } finally {
    reopened?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a scoped capability context cannot register or revise executable source", async () => {
  const { directory, store, context } = fixture();
  try {
    const capability = { ...context, owner: false };
    await assert.rejects(() => execute(capability, "workers", "create", { name: "denied", trusted: true, code: source }), /owner/);
    const worker = await execute(context, "workers", "create", { name: "owned", trusted: true, code: source }) as { id: string };
    await assert.rejects(() => execute(capability, "workers", "revision", { workerId: worker.id, code: source }), /owner/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("trusted worker application-tool intents are declarative and reject invalid payloads", () => {
  assert.deepEqual(prepareWorkerAppToolIntent({ appTool: { name: "records", input: { key: "one" } } }), { name: "records", input: { key: "one" } });
  assert.equal(prepareWorkerAppToolIntent({ answer: 1 }), null);
  assert.throws(() => prepareWorkerAppToolIntent({ appTool: { name: "Bad" } }), /name/);
  assert.throws(() => prepareWorkerAppToolIntent({ appTool: { name: "records", input: [] } }), /object/);
});

test("sessions, function invocation, bindings and aggregate usage stay group scoped", async () => {
  const { directory, store, context } = fixture();
  try {
    const worker = await execute(context, "workers", "create", { name: "handler", trusted: true, code: source }) as { id: string };
    const session = await execute(context, "sessions", "create", { name: "build", workerId: worker.id }) as { id: string };
    await assert.rejects(() => execute(context, "sessions", "run", { sessionId: session.id }), /not running/);
    await execute(context, "sessions", "start", { sessionId: session.id });
    const written = await execute(context, "sessions", "files", { sessionId: session.id, fileAction: "write", path: "src/message.txt", content: "hello" }) as { revision: number };
    assert.equal(written.revision, 1);
    assert.deepEqual(await execute(context, "sessions", "files", { sessionId: session.id, fileAction: "read", path: "src/message.txt" }), { path: "src/message.txt", content: "hello", bytes: 5, revision: 1 });
    await assert.rejects(() => execute(context, "sessions", "files", { sessionId: session.id, fileAction: "write", path: "../escape", content: "x" }), /path/);
    const sessionRun = await execute(context, "sessions", "run", { sessionId: session.id, input: { value: 1 } }) as { status: string };
    assert.equal(sessionRun.status, "succeeded");
    const fn = await execute(context, "functions", "create", { name: "once", workerId: worker.id }) as { id: string };
    assert.equal((await execute(context, "functions", "run", { functionId: fn.id, input: { value: 1 } }) as { status: string }).status, "succeeded");
    store.db.exec("CREATE TABLE platform_data_resources (id TEXT PRIMARY KEY, domain TEXT NOT NULL, environment_id TEXT NOT NULL, group_id TEXT NOT NULL, name TEXT NOT NULL, expires_at INTEGER, public_id TEXT, revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)");
    const targetResourceId = crypto.randomUUID();
    store.db.prepare("INSERT INTO platform_data_resources(id,domain,environment_id,group_id,name,expires_at,revision,created_at,updated_at) VALUES (?, 'documents', ?, ?, 'notes', NULL, 1, ?, ?)").run(targetResourceId, context.environmentId, context.groupId, Date.now(), Date.now());
    const binding = await execute(context, "bindings", "create", { name: "records", workerId: worker.id, targetResourceId, targetDomain: "documents", targetAction: "put" }) as { id: string };
    assert.deepEqual(resolveBinding(context, binding.id), { targetDomain: "documents", targetAction: "put" });
    assert.deepEqual(prepareBindingInvocation(context, binding.id, { key: "one", value: { ok: true }, expectedRevision: 0 }), { domain: "documents", action: "put", input: { resourceId: targetResourceId, key: "one", value: { ok: true }, expectedRevision: 0 } });
    assert.deepEqual(prepareWorkerBindingIntent(context, worker.id, { binding: { bindingId: binding.id, input: { key: "two", value: {} } } }), { domain: "documents", action: "put", input: { resourceId: targetResourceId, key: "two", value: {} } });
    assert.throws(() => prepareBindingInvocation(context, binding.id, { resourceId: crypto.randomUUID() }), /reserved/);
    await execute(context, "bindings", "revoke", { bindingId: binding.id });
    assert.throws(() => resolveBinding(context, binding.id), /unavailable/);
    await assert.rejects(() => execute(context, "bindings", "create", { name: "bad", workerId: worker.id, targetResourceId, targetDomain: "runtime", targetAction: "run" }), /not allowed/);
    const summary = await execute(context, "usage", "list", {}) as { runs: number; durationMs: number; succeeded: number };
    assert.equal(summary.runs, 2); assert.equal(summary.durationMs, 24); assert.equal(summary.succeeded, 2);
    const foreign: PlatformContext = { ...context, groupId: crypto.randomUUID() };
    assert.equal((await execute(foreign, "workers", "list", {}) as unknown[]).length, 0);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("an owner can run a bounded trusted sandbox command from session files", async () => {
  const { directory, store, context, calls } = fixture();
  try {
    const session = await execute(context, "sessions", "create", { name: "sandbox" }) as { id: string };
    await execute(context, "sessions", "files", { sessionId: session.id, fileAction: "write", path: "package.json", content: '{"scripts":{"test":"node test.mjs"}}' });
    await execute(context, "sessions", "files", { sessionId: session.id, fileAction: "write", path: "test.mjs", content: 'console.log("sandbox works")' });
    const run = await execute(context, "sessions", "sandbox", { sessionId: session.id, command: ["npm", "run", "test"], artifacts: ["index.html", "image.png"] }) as { status: string; output: { command: string[]; stdout: string; exitCode: number; artifactPath: string; artifacts: string[] } };
    assert.equal(run.status, "succeeded"); assert.deepEqual(run.output.command, ["npm", "run", "test"]); assert.equal(run.output.exitCode, 0);
    assert.match(run.output.artifactPath, /^sandbox-results\/[0-9a-f-]+\.log$/);
    assert.deepEqual(await execute(context, "sessions", "files", { sessionId: session.id, fileAction: "read", path: run.output.artifactPath }), { path: run.output.artifactPath, content: "sandbox works", bytes: 13, revision: 1 });
    assert.deepEqual(run.output.artifacts, ["image.png", "index.html"]);
    assert.deepEqual(await execute(context, "sessions", "files", { sessionId: session.id, fileAction: "read", path: "index.html" }), { path: "index.html", content: "<main>built</main>", bytes: Buffer.byteLength("<main>built</main>"), revision: 1 });
    assert.deepEqual(await execute(context, "sessions", "files", { sessionId: session.id, fileAction: "read", path: "image.png" }), { path: "image.png", contentBase64: sandboxPng.toString("base64url"), bytes: sandboxPng.length, revision: 1 });
    await assert.rejects(() => execute(context, "sessions", "preview", { sessionId: session.id }), /explicit paths/);
    const preview = await execute(context, "sessions", "preview", { sessionId: session.id, paths: ["index.html", "image.png"] }) as { urlPath: string };
    const asset = siteAsset(store, preview.urlPath.split("/")[2]!, "index.html");
    assert.ok(asset); assert.equal(asset.body.toString("utf8"), "<main>built</main>");
    const image = siteAsset(store, preview.urlPath.split("/")[2]!, "image.png");
    assert.ok(image); assert.deepEqual(image.body, sandboxPng);
    const secondRun = await execute(context, "sessions", "sandbox", { sessionId: session.id, command: ["npm", "run", "test"] }) as { status: string };
    assert.equal(secondRun.status, "succeeded");
    const secondCall = calls.filter((entry) => entry.action === "sandbox").at(-1);
    assert.equal((secondCall?.files as Record<string, string>)["image.png"], sandboxPng.toString("base64url"));
    await assert.rejects(() => execute(context, "sessions", "files", { sessionId: session.id, fileAction: "write", path: "too-large.bin", contentBase64: Buffer.alloc(64 * 1024 + 1, 1).toString("base64url") }), /contentBase64 is invalid/);
    const oversizedArtifact = await execute(context, "sessions", "sandbox", { sessionId: session.id, command: ["npm", "run", "test"], artifacts: ["too-large.bin"] }) as { status: string; error: string | null };
    assert.equal(oversizedArtifact.status, "failed"); assert.match(String(oversizedArtifact.error), /Sandbox artifact is invalid/);
    const mismatch = await execute(context, "sessions", "create", { name: "sandbox-mismatch" }) as { id: string };
    const mismatchRun = await execute(context, "sessions", "sandbox", { sessionId: mismatch.id, command: ["npm", "run", "test"], artifacts: ["unexpected.html"] }) as { status: string; error: string | null };
    assert.equal(mismatchRun.status, "failed"); assert.match(String(mismatchRun.error), /unexpected artifact set/);
    const call = calls.find((entry) => entry.action === "sandbox"); assert.ok(call); assert.equal(call?.trusted, true); assert.equal(call?.sessionId, session.id);
    await assert.rejects(() => execute(context, "sessions", "sandbox", { sessionId: session.id, command: ["sh", "-c", "id"] }), /approved/);
    await assert.rejects(() => execute({ ...context, owner: false }, "sessions", "sandbox", { sessionId: session.id, command: ["npm", "run", "test"] }), /owner/);
    const usage = await execute(context, "usage", "list", {}) as { runs: number; succeeded: number };
    assert.equal(usage.runs, 4); assert.equal(usage.succeeded, 2);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a trusted sandbox HTTP preview captures one localhost response onto the cookie-free site origin", async () => {
  const { directory, store, context, calls } = fixture();
  try {
    const worker = await execute(context, "workers", "create", { name: "http-previewer", trusted: true, code: source }) as { id: string };
    const session = await execute(context, "sessions", "create", { name: "http-preview", workerId: worker.id }) as { id: string };
    await execute(context, "sessions", "files", { sessionId: session.id, fileAction: "write", path: "server.mjs", content: "// trusted server" });
    const preview = await execute(context, "sessions", "httpPreview", { sessionId: session.id, command: ["node", "server.mjs"], port: 3_000, path: "/" }) as { urlPath: string; runId: string; bytes: number };
    assert.equal(preview.bytes, 26);
    assert.equal(siteAsset(store, preview.urlPath.split("/")[2]!, "index.html")?.body.toString("utf8"), "<main>local preview</main>");
    const call = calls.find((entry) => entry.action === "sandbox-preview"); assert.ok(call); assert.equal(call?.trusted, true); assert.equal(call?.port, 3_000); assert.equal(call?.path, "/");
    await assert.rejects(() => execute({ ...context, owner: false }, "sessions", "httpPreview", { sessionId: session.id, command: ["node", "server.mjs"], port: 3_000 }), /owner/);
    const noWorker = await execute(context, "sessions", "create", { name: "no-http-worker" }) as { id: string };
    await assert.rejects(() => execute(context, "sessions", "httpPreview", { sessionId: noWorker.id, command: ["node", "server.mjs"], port: 3_000 }), /trusted session worker/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("runtime expiry removes availability and tick only asks the agent to collect this instance", async () => {
  const { directory, store, context, calls } = fixture();
  try {
    const worker = await execute(context, "workers", "create", { name: "short", trusted: true, code: source, expiresInSeconds: 60 }) as { id: string };
    store.db.prepare("UPDATE runtime_workers SET expires_at = ? WHERE id = ?").run(Date.now() - 1, worker.id);
    await assert.rejects(() => execute(context, "workers", "run", { workerId: worker.id }), /expired/);
    await tick(context);
    assert.equal(calls.at(-1)?.action, "gc"); assert.equal(calls.at(-1)?.instanceId, store.instanceId());
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a session preview is a real isolated static site and snapshots restore runtime declarations without grants", async () => {
  const { directory, store, context } = fixture();
  try {
    installDataPlane(store);
    const worker = await execute(context, "workers", "create", { name: "previewer", trusted: true, code: source, expiresInSeconds: 60 }) as { id: string };
    const session = await execute(context, "sessions", "create", { name: "preview", workerId: worker.id, expiresInSeconds: 60 }) as { id: string };
    await execute(context, "sessions", "files", { sessionId: session.id, fileAction: "write", path: "index.html", content: "<h1>preview</h1>" });
    await execute(context, "sessions", "files", { sessionId: session.id, fileAction: "write", path: "image.png", contentBase64: sandboxPng.toString("base64url") });
    const database = await dataExecute(context, "databases", "create", { name: "runtime-state" }) as { id: string };
    await execute(context, "functions", "create", { name: "preview-function", workerId: worker.id });
    await execute(context, "bindings", "create", { name: "read-state", workerId: worker.id, targetResourceId: database.id, targetDomain: "databases", targetAction: "getRow" });
    const preview = await execute(context, "sessions", "preview", { sessionId: session.id }) as { urlPath: string };
    const publicId = preview.urlPath.split("/")[2]!;
    assert.equal(siteAsset(store, publicId, "index.html")?.body.toString("utf8"), "<h1>preview</h1>");
    const snapshot = await dataExecute(context, "snapshots", "create", {}) as { id: string; workers: number; sessions: number };
    assert.deepEqual({ workers: snapshot.workers, sessions: snapshot.sessions }, { workers: 1, sessions: 1 });
    const targetGroupId = new Groups(store).create(context.environmentId, { name: "restored" }).id;
    const restored = await dataExecute(context, "snapshots", "restore", { snapshotId: snapshot.id, targetGroupId }) as { workers: number; sessions: number };
    assert.deepEqual(restored, { snapshotId: snapshot.id, targetGroupId, resources: 1, workers: 1, sessions: 1 });
    const target = { ...context, groupId: targetGroupId };
    const workers = await execute(target, "workers", "list", {}) as Array<{ id: string }>;
    const sessions = await execute(target, "sessions", "list", {}) as Array<{ id: string }>;
    assert.equal(workers.length, 1); assert.equal(sessions.length, 1);
    assert.equal((await execute(target, "functions", "list", {}) as Array<{ name: string }>)[0]?.name, "preview-function");
    const restoredBinding = (await execute(target, "bindings", "list", {}) as Array<{ name: string; targetResourceId: string }>)[0]!;
    assert.equal(restoredBinding.name, "read-state");
    assert.notEqual(restoredBinding.targetResourceId, database.id);
    assert.deepEqual(await execute(target, "sessions", "files", { sessionId: sessions[0]!.id, fileAction: "read", path: "index.html" }), { path: "index.html", content: "<h1>preview</h1>", bytes: 16, revision: 1 });
    assert.deepEqual(await execute(target, "sessions", "files", { sessionId: sessions[0]!.id, fileAction: "read", path: "image.png" }), { path: "image.png", contentBase64: sandboxPng.toString("base64url"), bytes: sandboxPng.length, revision: 1 });
    const memberKinds = store.db.prepare("SELECT resource_kind FROM platform_group_members WHERE group_id = ? ORDER BY resource_kind").all(targetGroupId) as Array<{ resource_kind: string }>;
    assert.deepEqual(memberKinds.map((member) => member.resource_kind), ["databases", "sessions", "workers"]);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a dynamic session site pins its active revision and is revoked when the session closes", async () => {
  const { directory, store, context, calls } = fixture();
  try {
    const worker = await execute(context, "workers", "create", { name: "renderer", trusted: true, code: source, expiresInSeconds: 60 }) as { id: string; revisionId: string };
    const session = await execute(context, "sessions", "create", { name: "render-session", workerId: worker.id, expiresInSeconds: 60 }) as { id: string };
    (context.agent as { platform: (domain: string, action: string, input: Record<string, unknown>) => Promise<unknown> }).platform = async (domain, action, input) => {
      calls.push({ domain, action, ...input });
      return { status: "succeeded", durationMs: 4, output: { body: `<p>${(input.input as { path: string }).path}</p>`, contentType: "text/html" } };
    };
    const site = await execute(context, "sessions", "publishDynamic", { sessionId: session.id, timeoutMs: 500, maxConcurrent: 1 }) as { publicId: string; revisionId: string; urlPath: string };
    assert.equal(site.revisionId, worker.revisionId);
    assert.match(site.urlPath, new RegExp(`/sites/${site.publicId}/`));
    const rendered = await renderDynamicSite(store, context.agent, { publicId: site.publicId, path: "news/today" });
    assert.deepEqual(rendered && { body: rendered.body.toString("utf8"), contentType: rendered.contentType }, { body: "<p>news/today</p>", contentType: "text/html; charset=utf-8" });
    const invocation = calls.at(-1)!;
    assert.deepEqual(invocation.input, { path: "news/today" });
    assert.equal("files" in invocation, false);
    const usage = await execute(context, "usage", "list", {}) as { runs: number; durationMs: number; succeeded: number; failed: number };
    assert.deepEqual(usage, {
      groupId: context.groupId, since: 0, runs: 1, durationMs: 4, succeeded: 1, failed: 0,
      metering: "runtime wall time is measured; host CPU and memory attribution is unavailable",
    });
    await execute(context, "sessions", "close", { sessionId: session.id });
    assert.equal(await renderDynamicSite(store, context.agent, { publicId: site.publicId, path: "index.html" }), null);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a dynamic site is not returned when its session closes during an isolated render", async () => {
  const { directory, store, context, calls } = fixture();
  try {
    const worker = await execute(context, "workers", "create", { name: "slow-renderer", trusted: true, code: source, expiresInSeconds: 60 }) as { id: string };
    const session = await execute(context, "sessions", "create", { name: "slow-session", workerId: worker.id }) as { id: string };
    const site = await execute(context, "sessions", "publishDynamic", { sessionId: session.id, timeoutMs: 500, maxConcurrent: 1 }) as { id: string; publicId: string };
    let started!: () => void; let release!: (value: Record<string, unknown>) => void;
    const began = new Promise<void>((resolve) => { started = resolve; });
    const result = new Promise<Record<string, unknown>>((resolve) => { release = resolve; });
    (context.agent as { platform: (domain: string, action: string, input: Record<string, unknown>) => Promise<unknown> }).platform = async (domain, action, input) => {
      calls.push({ domain, action, ...input });
      if (action === "run") { started(); return result; }
      return { removed: 0 };
    };
    const rendering = renderDynamicSite(store, context.agent, { publicId: site.publicId, path: "index.html" });
    await began;
    await execute(context, "sessions", "close", { sessionId: session.id });
    release({ status: "succeeded", durationMs: 5, output: { body: "late", contentType: "text/plain" } });
    assert.equal(await rendering, null);
    assert.equal((store.db.prepare("SELECT status, active_runs FROM runtime_dynamic_sites WHERE id = ?").get(site.id) as { status: string; active_runs: number }).status, "revoked");
    assert.equal((store.db.prepare("SELECT active_runs FROM runtime_dynamic_sites WHERE id = ?").get(site.id) as { active_runs: number }).active_runs, 0);
    const usage = await execute(context, "usage", "list", {}) as { runs: number; failed: number };
    assert.equal(usage.runs, 1); assert.equal(usage.failed, 1);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
