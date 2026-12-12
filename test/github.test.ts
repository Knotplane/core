import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GitHub, type ChangeCoordinator } from "../src/control/github.ts";
import { Store } from "../src/control/store.ts";

const sha = "a".repeat(40);
const secret = "a sufficiently long webhook secret";

function fixture(): { store: Store; github: GitHub; changes: FakeChanges; serviceId: string } {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-github-"));
  const store = new Store(directory);
  const project = store.createProject("Git project");
  const environment = store.createEnvironment(project.id, "development");
  const previewOne = store.createEnvironment(project.id, "preview-one", { sourceEnvironmentId: environment.id });
  const previewTwo = store.createEnvironment(project.id, "preview-two", { sourceEnvironmentId: environment.id });
  const created = store.createService(environment.id, "web", {
    source: { kind: "git", url: "https://github.com/knotplane/example.git", ref: "main" },
    kind: "web", port: 3000, domains: ["web.example.test"], variables: {}, bindings: {}, limits: {},
  }, null);
  const changes = new FakeChanges([previewOne.id, previewTwo.id]);
  const github = new GitHub(store, changes);
  github.connect({ serviceId: created.serviceId, repositoryId: 42, branch: "main", secret, autoDeploy: true, previews: true });
  return { store, github, changes, serviceId: created.serviceId };
}

class FakeChanges implements ChangeCoordinator {
  plans: unknown[] = [];
  closed: string[] = [];
  previews: string[] = [];
  previewNames: string[] = [];
  acts: string[] = [];
  private readonly environmentIds: string[];
  constructor(environmentIds: string[]) { this.environmentIds = environmentIds; }
  failPlans = false;
  plan(input: unknown) { if (this.failPlans) throw new Error("temporary change planner failure"); this.plans.push(input); return { id: "11111111-1111-4111-8111-111111111111", specHash: "hash", status: "awaiting_approval" }; }
  act(id: string, action: "approve" | "apply", specHash: string) { this.acts.push(action); return { id, specHash, status: action === "apply" ? "applying" : "approved" }; }
  gitPreview(_sourceEnvironmentId: string, name: string, _serviceId: string, gitSha: string, _existingPreviewId?: string) {
    this.previews.push(gitSha);
    this.previewNames.push(name);
    const id = this.environmentIds[this.previews.length - 1] ?? this.environmentIds.at(-1)!;
    return { environment: { id }, change: { id: "33333333-3333-4333-8333-333333333333", specHash: "preview", status: "applying" } };
  }
  close(id: string) { this.closed.push(id); }
}

function webhook(event: string, delivery: string, payload: unknown, signature = true): Request {
  const body = JSON.stringify(payload);
  const digest = createHmac("sha256", secret).update(body).digest("hex");
  return new Request("http://control.test/api/v1/webhooks/github/connection", {
    method: "POST", headers: {
      "x-github-event": event,
      "x-github-delivery": delivery,
      "x-hub-signature-256": signature ? `sha256=${digest}` : "sha256=deadbeef",
      "content-type": "application/json",
    }, body,
  });
}

function pushPayload(after = sha): Record<string, unknown> {
  return { ref: "refs/heads/main", after, deleted: false, repository: { id: 42, full_name: "knotplane/example", pushed_at: 100 } };
}

test("GitHub push pins a verified SHA, excludes duplicate and rejects bad signatures", async () => {
  const { store, github, changes } = fixture();
  try {
    const id = github.list()[0].id;
    const first = await github.webhook(id, webhook("push", "11111111-1111-4111-8111-111111111111", pushPayload()));
    assert.equal(first.status, 202);
    assert.equal(changes.plans.length, 1);
    assert.match(JSON.stringify(changes.plans[0]), new RegExp(sha));
    const duplicate = await github.webhook(id, webhook("push", "11111111-1111-4111-8111-111111111111", pushPayload()));
    assert.equal(duplicate.status, 202);
    assert.equal(changes.plans.length, 1);
    const invalid = await github.webhook(id, webhook("push", "22222222-2222-4222-8222-222222222222", pushPayload(), false));
    assert.equal(invalid.status, 401);
    assert.equal(changes.plans.length, 1);
    assert.equal(JSON.stringify(github.list()).includes(secret), false);
  } finally { const directory = store.dataDir; store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("GitHub ignores repository and fork PRs, then closes an owned preview", async () => {
  const { store, github, changes } = fixture();
  try {
    const id = github.list()[0].id;
    const pr = {
      action: "opened", number: 7,
      repository: { id: 42, full_name: "knotplane/example" },
      pull_request: { base: { ref: "main", repo: { id: 42 } }, head: { sha, repo: { id: 42 } } },
    };
    assert.equal((await github.webhook(id, webhook("pull_request", "33333333-3333-4333-8333-333333333333", pr))).status, 202);
    const fork = { ...pr, pull_request: { ...pr.pull_request, head: { sha, repo: { id: 99 } } } };
    assert.equal((await github.webhook(id, webhook("pull_request", "44444444-4444-4444-8444-444444444444", fork))).status, 202);
    const closed = { ...pr, action: "closed" };
    assert.equal((await github.webhook(id, webhook("pull_request", "55555555-5555-4555-8555-555555555555", closed))).status, 202);
    assert.equal(changes.closed.length, 1);
  } finally { const directory = store.dataDir; store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("an older PR update cannot replace a newer preview commit", async () => {
  const { store, github, changes } = fixture();
  try {
    const id = github.list()[0].id;
    const base = {
      number: 12, repository: { id: 42, full_name: "knotplane/example" },
      pull_request: { base: { ref: "main", repo: { id: 42 } }, head: { sha, repo: { id: 42 } }, updated_at: "2026-01-02T00:00:00Z" },
    };
    await github.webhook(id, webhook("pull_request", "66666666-6666-4666-8666-666666666666", { ...base, action: "opened" }));
    const older = "b".repeat(40);
    const stale = { ...base, action: "synchronize", pull_request: { ...base.pull_request, head: { sha: older, repo: { id: 42 } }, updated_at: "2026-01-01T00:00:00Z" } };
    const response = await github.webhook(id, webhook("pull_request", "77777777-7777-4777-8777-777777777777", stale));
    assert.equal(response.status, 202);
    assert.deepEqual(changes.previews, [sha]);
  } finally { const directory = store.dataDir; store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a closed PR ignores synchronize, then reopens in a distinct preview name", async () => {
  const { store, github, changes } = fixture();
  try {
    const id = github.list()[0].id;
    const base = { number: 19, repository: { id: 42, full_name: "knotplane/example" }, pull_request: { base: { ref: "main", repo: { id: 42 } }, head: { sha, repo: { id: 42 } } } };
    await github.webhook(id, webhook("pull_request", "88888888-8888-4888-8888-888888888888", { ...base, action: "opened" }));
    await github.webhook(id, webhook("pull_request", "99999999-9999-4999-8999-999999999999", { ...base, action: "closed" }));
    await github.webhook(id, webhook("pull_request", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", { ...base, action: "synchronize" }));
    assert.equal(changes.previews.length, 1);
    await github.webhook(id, webhook("pull_request", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", { ...base, action: "reopened" }));
    assert.equal(changes.previews.length, 2);
    assert.notEqual(changes.previewNames[0], changes.previewNames[1]);
  } finally { const directory = store.dataDir; store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a temporary webhook processing failure releases its delivery for retry", async () => {
  const { store, github, changes } = fixture();
  try {
    const id = github.list()[0].id;
    const delivery = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    changes.failPlans = true;
    assert.equal((await github.webhook(id, webhook("push", delivery, pushPayload()))).status, 422);
    changes.failPlans = false;
    assert.equal((await github.webhook(id, webhook("push", delivery, pushPayload()))).status, 202);
    assert.equal(changes.plans.length, 1);
  } finally { const directory = store.dataDir; store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("disabled auto-deploy stages a verified push without approving or applying it", async () => {
  const { store, github, changes, serviceId } = fixture();
  try {
    github.disconnect(github.list()[0].id);
    const connection = github.connect({ serviceId, repositoryId: 42, branch: "main", secret, autoDeploy: false, previews: true });
    assert.equal((await github.webhook(connection.id, webhook("push", "dddddddd-dddd-4ddd-8ddd-dddddddddddd", pushPayload()))).status, 202);
    assert.equal(changes.plans.length, 1);
    assert.deepEqual(changes.acts, []);
  } finally { const directory = store.dataDir; store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a connection stops accepting pushes after its service source changes", async () => {
  const { store, github, changes, serviceId } = fixture();
  try {
    store.deploy(serviceId, { source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 3000, domains: ["web.example.test"], variables: {}, bindings: {}, limits: {} }, null, false, false);
    const id = github.list()[0].id;
    const response = await github.webhook(id, webhook("push", "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", pushPayload()));
    assert.equal(response.status, 202);
    assert.equal(changes.plans.length, 0);
  } finally { const directory = store.dataDir; store.close(); rmSync(directory, { recursive: true, force: true }); }
});
