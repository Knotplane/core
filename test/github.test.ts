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

function fixture(checks?: { queue(input: { sha: string; changeId: string }): void; close(connectionId: string, pullNumber: number): void }): { store: Store; github: GitHub; changes: FakeChanges; serviceId: string } {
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
  const github = new GitHub(store, changes, checks);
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
function watchedPush(before: string, after: string, paths: string[], pushedAt: number): Record<string, unknown> {
  return {
    ref: "refs/heads/main", before, after, created: false, deleted: false, forced: false,
    commits: [{ id: after, added: [], modified: paths, removed: [] }],
    head_commit: { id: after },
    repository: { id: 42, full_name: "knotplane/example", pushed_at: pushedAt },
  };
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

test("only a verified same-repository App PR queues a durable preview Check", async () => {
  const queued: Array<{ sha: string; changeId: string }> = [];
  const closed: string[] = [];
  const { store, github, changes, serviceId } = fixture({ queue(input) { queued.push(input); }, close(id, pull) { closed.push(`${id}:${pull}`); } });
  try {
    github.disconnect(github.list()[0].id);
    const app = github.connectApp({ serviceId, repositoryId: 42, repository: "Knotplane/Example", installationId: 9, branch: "main", autoDeploy: true, previews: true });
    const payload = { action: "opened", number: 55, installation: { id: 9 }, repository: { id: 42, full_name: "Knotplane/Example" }, pull_request: {
      base: { ref: "main", repo: { id: 42 } }, head: { sha, repo: { id: 42 } }, updated_at: "2026-01-01T00:00:00Z",
    } };
    const body = JSON.stringify(payload);
    const digest = createHmac("sha256", secret).update(body).digest("hex");
    const request = new Request("http://control.test/api/v1/webhooks/github-app", { method: "POST", headers: { "x-github-event": "pull_request", "x-github-delivery": "f1111111-1111-4111-8111-111111111111", "x-hub-signature-256": `sha256=${digest}` }, body });
    assert.equal((await github.appWebhook(request, secret)).status, 202);
    assert.deepEqual(queued.map((entry) => ({ sha: entry.sha, changeId: entry.changeId })), [{ sha, changeId: "33333333-3333-4333-8333-333333333333" }]);
    const row = store.db.prepare("SELECT preview_change_id FROM github_previews WHERE connection_id = ? AND pull_number = 55").get(app.id) as { preview_change_id: string };
    assert.equal(row.preview_change_id, "33333333-3333-4333-8333-333333333333");
    const fork = { ...payload, action: "synchronize", pull_request: { ...payload.pull_request, head: { sha: "b".repeat(40), repo: { id: 99 } } } };
    const forkBody = JSON.stringify(fork); const forkDigest = createHmac("sha256", secret).update(forkBody).digest("hex");
    await github.appWebhook(new Request("http://control.test/api/v1/webhooks/github-app", { method: "POST", headers: { "x-github-event": "pull_request", "x-github-delivery": "f2222222-2222-4222-8222-222222222222", "x-hub-signature-256": `sha256=${forkDigest}` }, body: forkBody }), secret);
    assert.equal(queued.length, 1);
    const close = { ...payload, action: "closed" }; const closeBody = JSON.stringify(close); const closeDigest = createHmac("sha256", secret).update(closeBody).digest("hex");
    await github.appWebhook(new Request("http://control.test/api/v1/webhooks/github-app", { method: "POST", headers: { "x-github-event": "pull_request", "x-github-delivery": "f3333333-3333-4333-8333-333333333333", "x-hub-signature-256": `sha256=${closeDigest}` }, body: closeBody }), secret);
    assert.deepEqual(closed, [`${app.id}:55`]);
    assert.equal(changes.previews.length, 1);
  } finally { const directory = store.dataDir; store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("an unrelated verified App event preserves the latest push deployment outcome", async () => {
  const { store, github, changes, serviceId } = fixture();
  try {
    github.disconnect(github.list()[0].id);
    const connection = github.connectApp({ serviceId, repositoryId: 42, repository: "Knotplane/Example", installationId: 9, branch: "main", autoDeploy: true, previews: false });
    const deliver = async (event: string, delivery: string, payload: Record<string, unknown>) => {
      const body = JSON.stringify(payload);
      const digest = createHmac("sha256", secret).update(body).digest("hex");
      return github.appWebhook(new Request("http://control.test/api/v1/webhooks/github-app", {
        method: "POST", headers: { "x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": `sha256=${digest}` }, body,
      }), secret);
    };
    const push = {
      installation: { id: 9 }, ref: "refs/heads/main", after: sha, before: "0".repeat(40), deleted: false,
      repository: { id: 42, full_name: "Knotplane/Example", pushed_at: 100 },
    };
    assert.equal((await deliver("push", "f4111111-1111-4111-8111-111111111111", push)).status, 202);
    assert.equal(changes.plans.length, 1);
    const deployed = github.list().find((item) => item.id === connection.id)!;
    assert.deepEqual({ event: deployed.lastEvent, status: deployed.lastStatus, sha: deployed.lastSha, changeId: deployed.lastChangeId }, {
      event: "push", status: "applying", sha, changeId: "11111111-1111-4111-8111-111111111111",
    });
    assert.equal((await deliver("check_suite", "f4222222-2222-4222-8222-222222222222", {
      installation: { id: 9 }, repository: { id: 42, full_name: "Knotplane/Example" },
    })).status, 202);
    const afterCheckSuite = github.list().find((item) => item.id === connection.id)!;
    assert.deepEqual({ event: afterCheckSuite.lastEvent, status: afterCheckSuite.lastStatus, sha: afterCheckSuite.lastSha, changeId: afterCheckSuite.lastChangeId }, {
      event: "push", status: "applying", sha, changeId: "11111111-1111-4111-8111-111111111111",
    });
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

test("a close tombstone rejects delayed opened events and only a later reopen may create a preview", async () => {
  const queued: Array<{ sha: string; changeId: string }> = [];
  const closed: string[] = [];
  const { store, github, changes, serviceId } = fixture({ queue(input) { queued.push(input); }, close(id, pull) { closed.push(`${id}:${pull}`); } });
  try {
    github.disconnect(github.list()[0].id);
    const connection = github.connectApp({ serviceId, repositoryId: 42, repository: "Knotplane/Example", installationId: 9, branch: "main", autoDeploy: true, previews: true });
    const payload = (action: string, updatedAt: string, headSha = sha) => ({
      action, number: 73, installation: { id: 9 }, repository: { id: 42, full_name: "Knotplane/Example" },
      pull_request: { base: { ref: "main", repo: { id: 42 } }, head: { sha: headSha, repo: { id: 42 } }, updated_at: updatedAt },
    });
    let activeGithub = github;
    const deliver = async (delivery: string, value: Record<string, unknown>) => {
      const body = JSON.stringify(value);
      const digest = createHmac("sha256", secret).update(body).digest("hex");
      return activeGithub.appWebhook(new Request("http://control.test/api/v1/webhooks/github-app", { method: "POST", headers: { "x-github-event": "pull_request", "x-github-delivery": delivery, "x-hub-signature-256": `sha256=${digest}` }, body }), secret);
    };
    const firstClose = payload("closed", "2026-01-02T00:00:00Z");
    await deliver("73111111-1111-4111-8111-111111111111", firstClose);
    activeGithub = new GitHub(store, changes, { queue(input) { queued.push(input); }, close(id, pull) { closed.push(`${id}:${pull}`); } });
    await deliver("73111111-1111-4111-8111-111111111111", firstClose);
    await deliver("73222222-2222-4222-8222-222222222222", payload("opened", "2026-01-01T00:00:00Z"));
    await deliver("73333333-3333-4333-8333-333333333333", payload("synchronize", "2026-01-01T00:00:00Z", "b".repeat(40)));
    assert.equal(changes.previews.length, 0);
    assert.deepEqual(queued, []);
    assert.deepEqual(closed, [`${connection.id}:73`]);
    await deliver("73333333-3333-4333-8333-333333333334", payload("reopened", "", "b".repeat(40)));
    assert.equal(changes.previews.length, 0, "an un-timestamped reopen cannot weaken a timestamped close");
    await deliver("73444444-4444-4444-8444-444444444444", payload("reopened", "2026-01-03T00:00:00Z", "c".repeat(40)));
    assert.deepEqual(changes.previews, ["c".repeat(40)]);
    assert.equal(queued.length, 1);
    await deliver("73444444-4444-4444-8444-444444444443", payload("closed", "2026-01-03T00:00:00Z", "c".repeat(40)));
    await deliver("73444444-4444-4444-8444-444444444442", payload("closed", "", "c".repeat(40)));
    assert.deepEqual(changes.closed, [], "same-second or un-timestamped closes cannot defeat a timestamped reopen");
    await deliver("73444444-4444-4444-8444-444444444445", payload("opened", "2026-01-01T00:00:00Z", "d".repeat(40)));
    assert.equal(changes.previews.length, 1, "a delayed opened event cannot update a reopened preview");
    await deliver("73555555-5555-4555-8555-555555555555", payload("closed", "2026-01-02T00:00:00Z"));
    assert.deepEqual(changes.closed, [], "an older close cannot shut the reopened preview");
    await deliver("73666666-6666-4666-8666-666666666666", payload("closed", "2026-01-04T00:00:00Z", "c".repeat(40)));
    assert.equal(changes.closed.length, 1);
    assert.deepEqual(closed, [`${connection.id}:73`, `${connection.id}:73`]);
    const row = store.db.prepare("SELECT closed_updated_at, reopened_updated_at FROM github_preview_closures WHERE connection_id = ? AND pull_number = ?").get(connection.id, 73) as { closed_updated_at: number; reopened_updated_at: number | null };
    assert.equal(row.closed_updated_at, Date.parse("2026-01-04T00:00:00Z"));
    assert.equal(row.reopened_updated_at, null);
  } finally { const directory = store.dataDir; store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("an un-timestamped close and reopen still permit later synchronization", async () => {
  const { store, github, changes } = fixture();
  try {
    const id = github.list()[0].id;
    const payload = (action: string, headSha = sha) => ({
      action, number: 75, repository: { id: 42, full_name: "knotplane/example" },
      pull_request: { base: { ref: "main", repo: { id: 42 } }, head: { sha: headSha, repo: { id: 42 } } },
    });
    await github.webhook(id, webhook("pull_request", "75111111-1111-4111-8111-111111111111", payload("closed")));
    await github.webhook(id, webhook("pull_request", "75222222-2222-4222-8222-222222222222", payload("reopened", "b".repeat(40))));
    await github.webhook(id, webhook("pull_request", "75333333-3333-4333-8333-333333333333", payload("synchronize", "c".repeat(40))));
    await github.webhook(id, webhook("pull_request", "75444444-4444-4444-8444-444444444444", payload("opened", "d".repeat(40))));
    assert.deepEqual(changes.previews, ["b".repeat(40), "c".repeat(40)]);
    const row = store.db.prepare("SELECT reopened_at, reopened_updated_at FROM github_preview_closures WHERE connection_id = ? AND pull_number = ?").get(id, 75) as { reopened_at: number; reopened_updated_at: number | null };
    assert.ok(row.reopened_at > 0);
    assert.equal(row.reopened_updated_at, null);
  } finally { const directory = store.dataDir; store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a reopened legacy active preview rejects delayed closes until a newer close arrives", async () => {
  const { store, github, changes } = fixture();
  try {
    const id = github.list()[0].id;
    const payload = (action: string, updatedAt: string, headSha = sha) => ({
      action, number: 76, repository: { id: 42, full_name: "knotplane/example" },
      pull_request: { base: { ref: "main", repo: { id: 42 } }, head: { sha: headSha, repo: { id: 42 } }, updated_at: updatedAt },
    });
    await github.webhook(id, webhook("pull_request", "76111111-1111-4111-8111-111111111111", payload("opened", "2026-01-01T00:00:00Z")));
    assert.equal((store.db.prepare("SELECT COUNT(*) AS count FROM github_preview_closures WHERE connection_id = ? AND pull_number = ?").get(id, 76) as { count: number }).count, 0);
    await github.webhook(id, webhook("pull_request", "76222222-2222-4222-8222-222222222222", payload("reopened", "2026-01-02T00:00:00Z", "b".repeat(40))));
    await github.webhook(id, webhook("pull_request", "76333333-3333-4333-8333-333333333333", payload("closed", "2026-01-01T00:00:00Z", "b".repeat(40))));
    await github.webhook(id, webhook("pull_request", "76444444-4444-4444-8444-444444444444", payload("closed", "2026-01-02T00:00:00Z", "b".repeat(40))));
    await github.webhook(id, webhook("pull_request", "76555555-5555-4555-8555-555555555555", payload("closed", "", "b".repeat(40))));
    await github.webhook(id, webhook("pull_request", "76666666-6666-4666-8666-666666666666", payload("opened", "2026-01-01T00:00:00Z", "c".repeat(40))));
    assert.equal(changes.closed.length, 0);
    assert.deepEqual(changes.previews, [sha, "b".repeat(40)]);
    await github.webhook(id, webhook("pull_request", "76777777-7777-4777-8777-777777777777", payload("closed", "2026-01-03T00:00:00Z", "b".repeat(40))));
    assert.equal(changes.closed.length, 1);
  } finally { const directory = store.dataDir; store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a foreign PR close cannot create a tombstone for an owned PR", async () => {
  const { store, github, changes } = fixture();
  try {
    const id = github.list()[0].id;
    const base = { number: 74, repository: { id: 42, full_name: "knotplane/example" }, pull_request: { base: { ref: "main", repo: { id: 42 } }, head: { sha, repo: { id: 42 } }, updated_at: "2026-01-02T00:00:00Z" } };
    const foreign = { ...base, action: "closed", pull_request: { ...base.pull_request, head: { sha, repo: { id: 99 } } } };
    await github.webhook(id, webhook("pull_request", "74111111-1111-4111-8111-111111111111", foreign));
    await github.webhook(id, webhook("pull_request", "74222222-2222-4222-8222-222222222222", { ...base, action: "opened" }));
    assert.equal(changes.previews.length, 1);
    assert.equal((store.db.prepare("SELECT COUNT(*) AS count FROM github_preview_closures WHERE connection_id = ? AND pull_number = ?").get(id, 74) as { count: number }).count, 0);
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

test("watch paths skip only a continuous, complete unrelated push and reset after a rule change", async () => {
  const { store, github, changes } = fixture();
  try {
    const id = github.list()[0].id;
    assert.deepEqual(github.setWatchPaths(id, ["apps/api"]).watchPaths, ["apps/api"]);
    const first = "a".repeat(40), second = "b".repeat(40), third = "c".repeat(40), fourth = "d".repeat(40);
    await github.webhook(id, webhook("push", "10111111-1111-4111-8111-111111111111", watchedPush("0".repeat(40), first, ["docs/readme.md"], 100)));
    assert.equal(changes.plans.length, 1, "the first delivery establishes continuity and deploys");
    const skipped = await github.webhook(id, webhook("push", "10222222-2222-4222-8222-222222222222", watchedPush(first, second, ["docs/readme.md"], 101)));
    assert.equal(skipped.status, 202);
    assert.equal(changes.plans.length, 1);
    assert.equal(github.list()[0].lastStatus, "skipped");
    await github.webhook(id, webhook("push", "10333333-3333-4333-8333-333333333333", watchedPush(second, third, ["apps/api/index.ts"], 102)));
    assert.equal(changes.plans.length, 2, "a watched directory is deployable");
    github.setWatchPaths(id, ["packages/web"]);
    await github.webhook(id, webhook("push", "10444444-4444-4444-8444-444444444444", watchedPush(third, fourth, ["docs/readme.md"], 103)));
    assert.equal(changes.plans.length, 3, "changing rules clears the prior SHA continuity proof");
  } finally { const directory = store.dataDir; store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("watch skips retain an independent push chain across PR updates and reject stale or incomplete data", async () => {
  const { store, github, changes } = fixture();
  try {
    const id = github.list()[0].id;
    github.setWatchPaths(id, ["apps/api"]);
    const first = "a".repeat(40), second = "b".repeat(40), stale = "c".repeat(40), incomplete = "d".repeat(40);
    await github.webhook(id, webhook("push", "20111111-1111-4111-8111-111111111111", watchedPush("0".repeat(40), first, ["docs/a.md"], 200)));
    const pr = { action: "opened", number: 91, repository: { id: 42, full_name: "knotplane/example" }, pull_request: { base: { ref: "main", repo: { id: 42 } }, head: { sha: "e".repeat(40), repo: { id: 42 } } } };
    await github.webhook(id, webhook("pull_request", "20222222-2222-4222-822222222222", pr));
    await github.webhook(id, webhook("push", "20333333-3333-4333-8333-333333333333", watchedPush(first, second, ["docs/b.md"], 201)));
    assert.equal(changes.plans.length, 1, "a PR result does not overwrite the last push SHA used for continuity");
    await github.webhook(id, webhook("push", "20444444-4444-4444-8444-444444444444", watchedPush(second, stale, ["docs/c.md"], 199)));
    assert.equal(changes.plans.length, 1, "a stale push cannot be skipped or deployed");
    const incompletePayload = watchedPush(second, incomplete, ["docs/d.md"], 202);
    delete incompletePayload.commits;
    await github.webhook(id, webhook("push", "20555555-5555-4555-8555-555555555555", incompletePayload));
    assert.equal(changes.plans.length, 2, "missing diff data is conservatively deployable");
  } finally { const directory = store.dataDir; store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("same-second reverse deliveries cannot roll a branch backward while adjacent and replayed deliveries stay safe", async () => {
  const { store, github, changes } = fixture();
  try {
    const id = github.list()[0].id;
    github.setWatchPaths(id, ["apps/api"]);
    const first = "a".repeat(40), second = "b".repeat(40), third = "c".repeat(40), fourth = "d".repeat(40);
    await github.webhook(id, webhook("push", "21111111-1111-4111-8111-111111111111", watchedPush("0".repeat(40), first, ["docs/a.md"], 400)));
    // C arrives before its adjacent predecessor B in the same pushed_at
    // second. It is newer than the prior A event, so it deploys normally and
    // becomes the only future continuity anchor.
    await github.webhook(id, webhook("push", "21222222-2222-4222-8222-222222222222", watchedPush(second, third, ["docs/c.md"], 401)));
    assert.equal(changes.plans.length, 2);
    await github.webhook(id, webhook("push", "21333333-3333-4333-8333-333333333333", watchedPush(first, second, ["docs/b.md"], 401)));
    assert.equal(changes.plans.length, 2, "the delayed predecessor cannot deploy or replace C");
    assert.equal((store.db.prepare("SELECT last_push_sha FROM github_connections WHERE id = ?").get(id) as { last_push_sha: string }).last_push_sha, third);
    await github.webhook(id, webhook("push", "21444444-4444-4444-8444-444444444444", watchedPush(third, fourth, ["docs/d.md"], 401)));
    assert.equal(changes.plans.length, 2, "a same-second successor with before === saved SHA remains eligible for skip");
    await github.webhook(id, webhook("push", "21555555-5555-4555-8555-555555555555", watchedPush(third, fourth, ["docs/d.md"], 401)));
    assert.equal(changes.plans.length, 2, "a redelivery with a fresh delivery ID cannot rewind or deploy the already-recorded SHA");
  } finally { const directory = store.dataDir; store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("an ambiguous same-second delivery preserves the known head and disables skip until a coherent successor deploys", async () => {
  const { store, github, changes } = fixture();
  try {
    const id = github.list()[0].id;
    github.setWatchPaths(id, ["apps/api"]);
    const first = "a".repeat(40), known = "c".repeat(40), ambiguousBefore = "d".repeat(40), ambiguousAfter = "e".repeat(40), successor = "f".repeat(40);
    await github.webhook(id, webhook("push", "22111111-1111-4111-8111-111111111111", watchedPush("0".repeat(40), first, ["docs/a.md"], 500)));
    await github.webhook(id, webhook("push", "22222222-2222-4222-8222-222222222222", watchedPush("b".repeat(40), known, ["docs/c.md"], 501)));
    await github.webhook(id, webhook("push", "22333333-3333-4333-8333-333333333333", watchedPush(ambiguousBefore, ambiguousAfter, ["docs/e.md"], 501)));
    await github.webhook(id, webhook("push", "22444444-4444-4444-8444-444444444444", watchedPush(ambiguousBefore, ambiguousAfter, ["docs/e.md"], 501)));
    assert.equal(changes.plans.length, 2, "ambiguous and redelivered same-second events do not deploy");
    assert.equal((store.db.prepare("SELECT last_push_sha, last_push_chain_invalid FROM github_connections WHERE id = ?").get(id) as { last_push_sha: string; last_push_chain_invalid: number }).last_push_sha, known);
    assert.equal((store.db.prepare("SELECT last_push_chain_invalid FROM github_connections WHERE id = ?").get(id) as { last_push_chain_invalid: number }).last_push_chain_invalid, 1);
    await github.webhook(id, webhook("push", "22555555-5555-4555-8555-555555555555", watchedPush(known, successor, ["docs/f.md"], 501)));
    assert.equal(changes.plans.length, 3, "a coherent successor deploys rather than skipping after ambiguity");
    assert.equal((store.db.prepare("SELECT last_push_sha, last_push_chain_invalid FROM github_connections WHERE id = ?").get(id) as { last_push_sha: string; last_push_chain_invalid: number }).last_push_sha, successor);
    assert.equal((store.db.prepare("SELECT last_push_chain_invalid FROM github_connections WHERE id = ?").get(id) as { last_push_chain_invalid: number }).last_push_chain_invalid, 0);
  } finally { const directory = store.dataDir; store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("App webhook fan-out evaluates watch continuity independently for every same-repository service", async () => {
  const { store, github, changes, serviceId } = fixture();
  try {
    github.disconnect(github.list()[0].id);
    const second = store.createService(store.state().services.find((service) => service.id === serviceId)!.environmentId, "worker", {
      source: { kind: "git", url: "https://github.com/knotplane/example.git", ref: "main" },
      kind: "bot", domains: [], variables: {}, bindings: {}, limits: {},
    }, null);
    const firstConnection = github.connectApp({ serviceId, repositoryId: 42, repository: "Knotplane/Example", installationId: 9, branch: "main", autoDeploy: true, previews: false });
    const secondConnection = github.connectApp({ serviceId: second.serviceId, repositoryId: 42, repository: "Knotplane/Example", installationId: 9, branch: "main", autoDeploy: true, previews: false });
    github.setWatchPaths(firstConnection.id, ["apps/api"]);
    github.setWatchPaths(secondConnection.id, ["apps/api"]);
    const appWebhook = (delivery: string, payload: Record<string, unknown>) => {
      const body = JSON.stringify({ installation: { id: 9 }, ...payload });
      const digest = createHmac("sha256", secret).update(body).digest("hex");
      return new Request("http://control.test/api/v1/webhooks/github-app", { method: "POST", headers: { "x-github-event": "push", "x-github-delivery": delivery, "x-hub-signature-256": `sha256=${digest}` }, body });
    };
    const first = "a".repeat(40), secondSha = "b".repeat(40);
    assert.equal((await github.appWebhook(appWebhook("30111111-1111-4111-8111-111111111111", watchedPush("0".repeat(40), first, ["docs/a.md"], 300)), secret)).status, 202);
    assert.equal(changes.plans.length, 2);
    assert.equal((await github.appWebhook(appWebhook("30222222-2222-4222-8222-222222222222", watchedPush(first, secondSha, ["docs/b.md"], 301)), secret)).status, 202);
    assert.equal(changes.plans.length, 2, "both App connections skip only after their own continuous prior SHA");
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
