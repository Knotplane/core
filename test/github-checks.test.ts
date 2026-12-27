import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GitHubChecks, type GitHubCheckRunClient, type GitHubCheckRunInput } from "../src/control/github-checks.ts";
import { GitHub } from "../src/control/github.ts";
import { Store } from "../src/control/store.ts";

const sha = "a".repeat(40);
const newerSha = "b".repeat(40);
const connectionId = "11111111-1111-4111-8111-111111111111";
const environmentId = "22222222-2222-4222-8222-222222222222";
const changeId = "33333333-3333-4333-8333-333333333333";
const newerChangeId = "44444444-4444-4444-8444-444444444444";

class Client implements GitHubCheckRunClient {
  created: GitHubCheckRunInput[] = [];
  updated: Array<{ id: number; input: GitHubCheckRunInput }> = [];
  fail = false;
  createFail = false;
  retryableCreate = false;
  createAttempts = 0;
  found: number | null = null;
  async find(): Promise<number | null> { return this.found; }
  async create(_repository: unknown, input: GitHubCheckRunInput): Promise<number> {
    this.createAttempts += 1;
    if (this.retryableCreate) {
      const error = new Error("rejected") as Error & { retryableCheckCreate?: true };
      error.retryableCheckCreate = true;
      throw error;
    }
    if (this.fail || this.createFail) throw new Error("network secret must never persist");
    this.created.push(input); return 99;
  }
  async update(_repository: unknown, id: number, input: GitHubCheckRunInput): Promise<void> {
    if (this.fail) throw new Error("network secret must never persist");
    this.updated.push({ id, input });
  }
}

function fixture(domains: string[] = []) {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-github-checks-"));
  const store = new Store(directory);
  const github = new GitHub(store, { plan() { throw new Error("unused"); }, act() { throw new Error("unused"); }, gitPreview() { throw new Error("unused"); }, close() {} });
  store.db.exec("CREATE TABLE changes (id TEXT PRIMARY KEY, status TEXT NOT NULL);");
  const project = store.createProject("checks");
  const source = store.createEnvironment(project.id, "source");
  const environment = store.createEnvironment(project.id, "preview", { sourceEnvironmentId: source.id });
  const service = store.createService(environment.id, "web", {
    source: { kind: "git", url: "https://github.com/Knotplane/core.git", ref: sha }, kind: "web", port: 3000,
    domains, variables: {}, bindings: {}, limits: {},
  }, null);
  const connection = github.connectApp({ serviceId: service.serviceId, repositoryId: 5, repository: "Knotplane/core", installationId: 12, branch: "main", autoDeploy: false, previews: true });
  const client = new Client();
  const checks = new GitHubChecks(store, client);
  const insert = (head = sha, change = changeId, status = "applying") => {
    store.db.prepare("INSERT OR REPLACE INTO changes(id, status) VALUES (?, ?)").run(change, status);
    store.db.prepare(`INSERT OR REPLACE INTO github_previews(connection_id, pull_number, environment_id, head_sha, preview_change_id, closed_at)
      VALUES (?, 7, ?, ?, ?, NULL)`).run(connection.id, environment.id, head, change);
  };
  const queue = (head = sha, change = changeId) => checks.queue({
    connectionId: connection.id, pullNumber: 7, sha: head, environmentId: environment.id, changeId: change, serviceName: "web",
    installationId: 12, repositoryId: 5, repository: "Knotplane/core",
  });
  return { store, service, connectionId: connection.id, client, checks, insert, queue, dispose() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test("a preview stays in progress until its exact applied revision is running", async () => {
  const value = fixture();
  try {
    value.insert(); value.queue();
    await value.checks.tick();
    assert.deepEqual(value.client.created.map((input) => [input.status, input.sha]), [["in_progress", sha]]);
    value.store.db.prepare("UPDATE changes SET status = 'applied' WHERE id = ?").run(changeId);
    value.store.db.prepare("UPDATE services SET state = 'running', desired = 'running' WHERE id = ?").run(value.service.serviceId);
    await value.checks.tick();
    assert.deepEqual(value.client.updated.map((entry) => [entry.id, entry.input.status, entry.input.conclusion, entry.input.sha]), [[99, "completed", "success", sha]]);
  } finally { value.dispose(); }
});

test("a GitHub Check links a configured preview domain but never a localhost-only URL", async () => {
  const publicPreview = fixture(["pr-7.preview.example.test"]);
  try {
    publicPreview.insert(); publicPreview.queue();
    await publicPreview.checks.tick();
    assert.equal(publicPreview.client.created[0]?.detailsUrl, "https://pr-7.preview.example.test");
  } finally { publicPreview.dispose(); }

  const localPreview = fixture(["pr-7-web.localhost"]);
  try {
    localPreview.insert(); localPreview.queue();
    await localPreview.checks.tick();
    assert.equal(localPreview.client.created[0]?.detailsUrl, undefined);
  } finally { localPreview.dispose(); }
});

test("newer and closed previews cancel old runs and cannot report old success", async () => {
  const value = fixture();
  try {
    value.insert(); value.queue(); await value.checks.tick();
    value.insert(newerSha, newerChangeId); value.queue(newerSha, newerChangeId);
    await value.checks.tick();
    assert.equal(value.client.updated.some((entry) => entry.input.conclusion === "cancelled" && entry.input.sha === sha), true);
    assert.equal(value.client.created.some((entry) => entry.sha === newerSha && entry.status === "in_progress"), true);
    value.store.db.prepare("UPDATE github_previews SET closed_at = ? WHERE connection_id = ? AND pull_number = 7").run(Date.now(), value.connectionId);
    value.checks.close(value.connectionId, 7);
    await value.checks.tick();
    assert.equal(value.client.updated.some((entry) => entry.input.conclusion === "cancelled" && entry.input.sha === newerSha), true);
  } finally { value.dispose(); }
});

test("transport failures are generic, durable, and never fail preview execution", async () => {
  const value = fixture();
  try {
    value.insert(); value.queue(); value.client.fail = true;
    await value.checks.tick();
    const row = value.store.db.prepare("SELECT attempts, next_attempt_at, last_error FROM github_preview_checks").get() as { attempts: number; next_attempt_at: number; last_error: string };
    assert.equal(row.attempts, 1); assert.equal(row.last_error, "GitHub Checks update failed"); assert.equal(row.next_attempt_at > Date.now(), true);
  } finally { value.dispose(); }
});

test("a lost create response is recovered by external ID after restart without another POST", async () => {
  const value = fixture();
  try {
    value.insert(); value.queue();
    value.client.createFail = true;
    await value.checks.tick();
    value.client.createFail = false;
    value.client.found = 84;
    value.store.db.prepare("UPDATE github_preview_checks SET next_attempt_at = 0").run();
    const restarted = new GitHubChecks(value.store, value.client);
    await restarted.tick();
    assert.equal(value.client.created.length, 0);
    assert.deepEqual(value.client.updated.map((entry) => entry.id), [84]);
  } finally { value.dispose(); }
});

test("a clear GitHub create rejection releases the claim and retries once", async () => {
  const value = fixture();
  try {
    value.insert(); value.queue(); value.client.retryableCreate = true;
    await value.checks.tick();
    value.client.retryableCreate = false;
    value.store.db.prepare("UPDATE github_preview_checks SET next_attempt_at = 0").run();
    await value.checks.tick();
    assert.equal(value.client.createAttempts, 2);
    assert.equal(value.client.created.length, 1);
  } finally { value.dispose(); }
});

test("disabled checks do not queue outbound work", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-github-checks-disabled-"));
  const store = new Store(directory);
  try {
    const checks = new GitHubChecks(store, null);
    checks.queue({ connectionId, pullNumber: 7, sha, environmentId, changeId, serviceName: "web", installationId: 12, repositoryId: 5, repository: "Knotplane/core" });
    await checks.tick();
    assert.equal((store.db.prepare("SELECT COUNT(*) AS count FROM github_preview_checks").get() as { count: number }).count, 0);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
