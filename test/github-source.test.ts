import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GitHub } from "../src/control/github.ts";
import { GitHubSource } from "../src/control/github-source.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import { Reconciler } from "../src/control/reconciler.ts";
import { Store } from "../src/control/store.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-github-source-"));
  const store = new Store(directory);
  const project = store.createProject("Example");
  const environment = store.createEnvironment(project.id, "development");
  const created = store.createService(environment.id, "api", {
    source: { kind: "git", url: "https://github.com/Knotplane/core.git", ref: "a".repeat(40) },
    kind: "web", port: 3000, domains: [], variables: {}, bindings: {}, limits: {},
  }, null);
  const github = new GitHub(store, { plan: () => ({ id: "x", specHash: "x", status: "validated" }), act: () => ({ id: "x", specHash: "x", status: "applying" }), gitPreview: () => ({ environment: {}, change: { id: "x", specHash: "x", status: "applying" } }), close: () => undefined });
  github.connectApp({ serviceId: created.serviceId, installationId: 12, repositoryId: 5, repository: "Knotplane/Core", branch: "main", autoDeploy: true, previews: true });
  const socket = join(directory, "agent.sock");
  const calls: string[] = [];
  const app = {
    async resolveCommit() { calls.push("resolve"); return "b".repeat(40); },
    async downloadArchive(_repository: unknown, sha: string) { calls.push(`archive:${sha}`); return Buffer.from("test archive"); },
  };
  const source = new GitHubSource(store, app, socket);
  const service = store.serviceForOperation(store.getOperation(created.operationId)!);
  return { directory, store, source, service: service!, calls, dispose() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test("App-owned immutable Git revisions are copied to a short-lived Agent archive without resolution", async () => {
  const value = fixture();
  try {
    const prepared = await value.source.prepare(value.service);
    assert.ok(prepared);
    assert.equal(prepared.source.kind, "git");
    assert.equal(prepared.source.ref, "a".repeat(40));
    assert.deepEqual(value.calls, [`archive:${"a".repeat(40)}`]);
    const archive = join(value.directory, "github-builds", `${prepared.archive.id}.tar.gz`);
    assert.equal(statSync(archive).mode & 0o777, 0o600);
    await value.source.remove(prepared.archive);
    assert.throws(() => statSync(archive));
  } finally { value.dispose(); }
});

test("a disconnected App source fails closed while a manual Git source keeps its public build path", async () => {
  const value = fixture();
  try {
    value.store.markGitHubAppSource(value.service.id, "Knotplane/Core");
    assert.equal(value.store.requiresGitHubAppSource(value.service.id), true);
    value.store.db.prepare("DELETE FROM github_connections").run();
    await assert.rejects(() => value.source.prepare(value.service), /connection is unavailable/i);
    assert.equal(value.store.requiresGitHubAppSource(value.service.id), true);
    const environment = value.store.environment(value.service.environmentId)!;
    const manual = value.store.createService(environment.id, "manual", {
      source: { kind: "git", url: "https://github.com/Knotplane/manual.git", ref: "main" },
      kind: "web", port: 3000, domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    const manualService = value.store.serviceForOperation(value.store.getOperation(manual.operationId)!)!;
    assert.equal(await value.source.prepare(manualService), null);
    const stale = join(value.directory, "github-builds");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(stale, { recursive: true }));
    const file = join(stale, "11111111-1111-4111-8111-111111111111.tar.gz");
    writeFileSync(file, "stale");
    await value.source.cleanupStale();
    assert.throws(() => statSync(file));
  } finally { value.dispose(); }
});

test("an App source rechecks its authorization after archive download", async () => {
  const value = fixture();
  try {
    value.store.markGitHubAppSource(value.service.id, "Knotplane/Core");
    const source = new GitHubSource(value.store, {
      async resolveCommit() { return "a".repeat(40); },
      async downloadArchive() { value.store.db.prepare("DELETE FROM github_connections").run(); return Buffer.from("test archive"); },
    }, join(value.directory, "agent.sock"));
    await assert.rejects(() => source.prepare(value.service), /connection changed/i);
    assert.equal(value.store.requiresGitHubAppSource(value.service.id), true);
  } finally { value.dispose(); }
});

test("Control hands Agent only an immutable archive reference then removes it, never for restart", async () => {
  const value = fixture();
  try {
    const archive = { id: "11111111-1111-4111-8111-111111111111", sha256: "c".repeat(64) };
    let prepared = 0, removed = 0;
    const source = {
      async prepare() { prepared += 1; return { source: { kind: "git" as const, url: "https://github.com/Knotplane/core.git", ref: "b".repeat(40) }, archive }; },
      async remove(received: typeof archive) { assert.deepEqual(received, archive); removed += 1; },
    } as unknown as GitHubSource;
    const requests: Array<{ source: { kind: string; ref?: string }; githubArchive?: typeof archive }> = [];
    const reconciler = new Reconciler(value.store, {
      async reconcile(input: { source: { kind: string; ref?: string }; githubArchive?: typeof archive }) { requests.push(input); return { containerId: "container", state: "running" as const }; },
      async restart() { return { containerId: "container", state: "running" as const }; },
    } as unknown as AgentClient, source);
    await reconciler.reconcileOne();
    assert.equal(prepared, 1);
    assert.equal(removed, 1);
    assert.equal(requests[0].source.ref, "b".repeat(40));
    assert.deepEqual(requests[0].githubArchive, archive);
    const restart = value.store.restart(value.service.id, "restart");
    await reconciler.reconcileOne();
    assert.equal(prepared, 1, "restart reuses the running image without a download");
    assert.equal(value.store.getOperation(restart.operationId)?.state, "succeeded");
  } finally { value.dispose(); }
});

test("Control removes a downloaded archive when Agent rejects the deployment", async () => {
  const value = fixture();
  try {
    const archive = { id: "22222222-2222-4222-8222-222222222222", sha256: "d".repeat(64) };
    let removed = 0;
    const source = {
      async prepare() { return { source: { kind: "git" as const, url: "https://github.com/Knotplane/core.git", ref: "a".repeat(40) }, archive }; },
      async remove() { removed += 1; },
    } as unknown as GitHubSource;
    const reconciler = new Reconciler(value.store, {
      async reconcile() { throw new Error("Agent rejected archive"); },
    } as unknown as AgentClient, source);
    const operationId = value.store.nextOperation()!.id;
    await reconciler.reconcileOne();
    assert.equal(removed, 1);
    assert.match(value.store.getOperation(operationId)?.error ?? "", /Agent rejected archive/);
  } finally { value.dispose(); }
});

test("an App-marked Git service does not fall back when its reconciler lacks a source resolver", async () => {
  const value = fixture();
  try {
    value.store.markGitHubAppSource(value.service.id, "Knotplane/Core");
    let deployments = 0;
    const reconciler = new Reconciler(value.store, {
      async reconcile() { deployments += 1; return { containerId: "unexpected", state: "running" as const }; },
    } as unknown as AgentClient);
    const operationId = value.store.nextOperation()!.id;
    await reconciler.reconcileOne();
    assert.equal(deployments, 0);
    assert.match(value.store.getOperation(operationId)?.error ?? "", /GitHub App source connection is unavailable/);
  } finally { value.dispose(); }
});

test("a preview may fetch only the exact commit recorded for its GitHub App preview", async () => {
  const value = fixture();
  try {
    const project = value.store.state().environments.find((environment) => environment.id === value.service.environmentId)!.projectId;
    const previewEnvironment = value.store.createEnvironment(project, "pr-9", { sourceEnvironmentId: value.service.environmentId });
    const preview = value.store.createService(previewEnvironment.id, "api", {
      source: { kind: "git", url: "https://github.com/Knotplane/core.git", ref: "b".repeat(40) },
      kind: "web", port: 3000, domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    const connection = new GitHub(value.store, { plan: () => ({ id: "x", specHash: "x", status: "validated" }), act: () => ({ id: "x", specHash: "x", status: "applying" }), gitPreview: () => ({ environment: {}, change: { id: "x", specHash: "x", status: "applying" } }), close: () => undefined }).list()[0]!;
    value.store.db.prepare("INSERT INTO github_previews(connection_id, pull_number, environment_id, head_sha, closed_at) VALUES (?, ?, ?, ?, NULL)")
      .run(connection.id, 9, previewEnvironment.id, "a".repeat(40));
    const previewService = value.store.serviceForOperation(value.store.getOperation(preview.operationId)!)!;
    await assert.rejects(() => value.source.prepare(previewService), /preview source does not match/i);
    assert.deepEqual(value.calls, []);
  } finally { value.dispose(); }
});

test("a marked preview fails closed after its parent App connection is removed", async () => {
  const value = fixture();
  try {
    const project = value.store.environment(value.service.environmentId)!.projectId;
    const previewEnvironment = value.store.createEnvironment(project, "pr-10", { sourceEnvironmentId: value.service.environmentId });
    const preview = value.store.createService(previewEnvironment.id, "api", {
      source: { kind: "git", url: "https://github.com/Knotplane/core.git", ref: "a".repeat(40) },
      kind: "web", port: 3000, domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    value.store.markGitHubAppSource(preview.serviceId, "Knotplane/Core");
    value.store.db.prepare("DELETE FROM github_connections").run();
    const previewService = value.store.serviceForOperation(value.store.getOperation(preview.operationId)!)!;
    await assert.rejects(() => value.source.prepare(previewService), /connection is unavailable/i);
  } finally { value.dispose(); }
});
