import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GitHubApp } from "../src/control/github-app.ts";
import { Store } from "../src/control/store.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

function fixture(fetcher: typeof fetch = async () => new Response(JSON.stringify({ id: 77, slug: "knotplane-control" })), checksEnabled = false) {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-github-app-"));
  const store = new Store(directory);
  const owner = store.completeSetup("test hash");
  const sessionId = store.createSession(owner, 60_000);
  return { store, sessionId, app: new GitHubApp(store, fetcher, checksEnabled), dispose() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

const input = () => ({ appId: 77, privateKey: pem, webhookSecret: "a webhook secret long enough", publicUrl: "https://control.example.test" });

test("manifest setup returns owner-bound GitHub registration details without credentials", async () => {
  const value = fixture();
  try {
    const flow = value.app.start({ name: "Knotplane Control", organization: "Knotplane", publicUrl: "https://control.example.test" }, value.sessionId);
    assert.match(flow.action, /^https:\/\/github\.com\/organizations\/Knotplane\/settings\/apps\/new\?state=/);
    assert.deepEqual(flow.manifest, {
      name: "Knotplane Control", url: "https://control.example.test", public: false, description: "Knotplane deployments",
      hook_attributes: { url: "https://control.example.test/api/v1/webhooks/github-app", active: true },
      redirect_url: "https://control.example.test/github-app/callback", setup_url: "https://control.example.test/github-app/installed", setup_on_update: true,
      default_events: ["push", "pull_request"], default_permissions: { contents: "read", pull_requests: "read", metadata: "read", issues: "write" },
    });
    const state = new URL(flow.action).searchParams.get("state")!;
    assert.equal(state.length >= 40, true);
    const other = value.store.createSession(value.store.owner()!.id, 60_000);
    await assert.rejects(() => value.app.complete({ state, code: "one" }, other), /expired|rejected/i);
  } finally { value.dispose(); }
});

test("starting another manifest registration invalidates every earlier state", async () => {
  const value = fixture();
  try {
    const first = value.app.start({ name: "Knotplane Control", publicUrl: "https://control.example.test" }, value.sessionId);
    const second = value.app.start({ name: "Knotplane Control", publicUrl: "https://control.example.test" }, value.sessionId);
    const firstState = new URL(first.action).searchParams.get("state")!;
    const secondState = new URL(second.action).searchParams.get("state")!;
    assert.notEqual(firstState, secondState);
    await assert.rejects(() => value.app.complete({ state: firstState, code: "first" }, value.sessionId), /expired|rejected/i);
  } finally { value.dispose(); }
});

test("Checks permission appears in a manifest only when the operator enables it", () => {
  const value = fixture(async () => new Response(JSON.stringify({ id: 77, slug: "knotplane-control" })), true);
  try {
    const flow = value.app.start({ name: "Knotplane Control", publicUrl: "https://control.example.test" }, value.sessionId);
    assert.equal((flow.manifest as { default_permissions: Record<string, string> }).default_permissions.checks, "write");
  } finally { value.dispose(); }
});

test("completion encrypts manifest credentials, verifies the App ID, and consumes state", async () => {
  const calls: string[] = [];
  const value = fixture(async (url) => {
    calls.push(String(url));
    if (String(url).includes("/conversions")) return new Response(JSON.stringify({ id: 77, pem, webhook_secret: "a webhook secret long enough" }));
    return new Response(JSON.stringify({ id: 77, slug: "knotplane-control" }));
  });
  try {
    const flow = value.app.start({ name: "Knotplane Control", publicUrl: "https://control.example.test" }, value.sessionId);
    const state = new URL(flow.action).searchParams.get("state")!;
    const status = await value.app.complete({ state, code: "temporary-code" }, value.sessionId);
    assert.equal(status.installUrl, "https://github.com/apps/knotplane-control/installations/new");
    assert.equal(status.webhookUrl, "https://control.example.test/api/v1/webhooks/github-app");
    assert.deepEqual(calls, ["https://api.github.com/app-manifests/temporary-code/conversions", "https://api.github.com/app"]);
    await assert.rejects(() => value.app.complete({ state, code: "repeat" }, value.sessionId));
    const encrypted = (value.store.db.prepare("SELECT credentials_encrypted FROM github_app_settings").get() as { credentials_encrypted: string }).credentials_encrypted;
    assert.equal(encrypted.includes("webhook secret"), false);
    assert.equal(JSON.stringify(status).includes("secret"), false);
  } finally { value.dispose(); }
});

test("manual configuration verifies App identity and origin constraints", async () => {
  const value = fixture(async () => new Response(JSON.stringify({ id: 77, slug: "knotplane-control" })));
  try {
    await value.app.configure(input());
    assert.equal(value.app.webhookSecret(), "a webhook secret long enough");
    await assert.rejects(() => value.app.configure(input()), /already/i);
    const invalid = fixture();
    try {
      await assert.rejects(() => invalid.app.configure({ ...input(), publicUrl: "http://control.example.test" }), /HTTPS/);
      await assert.rejects(() => invalid.app.configure({ ...input(), privateKey: "not-a-key" }), /RSA/);
    } finally { invalid.dispose(); }
  } finally { value.dispose(); }
});

test("repository discovery uses only app JWTs and ephemeral installation tokens", async () => {
  const authorizations: string[] = [];
  const value = fixture(async (url, init) => {
    const target = new URL(String(url)); authorizations.push(new Headers(init?.headers).get("authorization") ?? "");
    if (target.pathname === "/app") return new Response(JSON.stringify({ id: 77, slug: "knotplane-control" }));
    if (target.pathname === "/app/installations") return new Response(JSON.stringify([{ id: 12 }]));
    if (target.pathname === "/app/installations/12/access_tokens") return new Response(JSON.stringify({ token: "installation-token" }));
    if (target.pathname === "/installation/repositories") return new Response(JSON.stringify({ repositories: [{ id: 5, full_name: "Knotplane/core", default_branch: "main", private: true }] }));
    return new Response("{}", { status: 404 });
  });
  try {
    await value.app.configure(input());
    assert.deepEqual(await value.app.repositories(), [{ installationId: 12, repositoryId: 5, repository: "Knotplane/core", defaultBranch: "main", private: true }]);
    assert.match(authorizations[0], /^Bearer ey/);
    assert.equal(authorizations.includes("Bearer installation-token"), true);
  } finally { value.dispose(); }
});

test("Observability GitHub calls use the narrowest repository token permissions", async () => {
  const requests: Array<{ path: string; body: string }> = [];
  const value = fixture(async (url, init) => {
    const target = new URL(String(url)); const body = String(init?.body ?? "");
    requests.push({ path: target.pathname, body });
    if (target.pathname === "/app") return new Response(JSON.stringify({ id: 77, slug: "knotplane-control" }));
    if (target.pathname === "/app/installations/12/access_tokens") return new Response(JSON.stringify({ token: "installation-token" }));
    if (target.pathname === "/repos/Knotplane/core/issues") return new Response(JSON.stringify({ number: 91, html_url: "https://github.com/Knotplane/core/issues/91" }));
    if (target.pathname === `/repos/Knotplane/core/commits/${"a".repeat(40)}/pulls`) return new Response(JSON.stringify([{ number: 18, html_url: "https://github.com/Knotplane/core/pull/18", merged_at: "2026-01-01T00:00:00Z", merge_commit_sha: "b".repeat(40) }]));
    return new Response("{}", { status: 404 });
  });
  try {
    await value.app.configure(input());
    const repository = { installationId: 12, repositoryId: 5, repository: "Knotplane/core" };
    assert.deepEqual(await value.app.createIssue(repository, { title: "Observed failure", body: "safe body", labels: ["bug"] }), { number: 91, url: "https://github.com/Knotplane/core/issues/91" });
    assert.deepEqual(await value.app.pullRequestsForCommit(repository, "a".repeat(40)), [{ number: 18, url: "https://github.com/Knotplane/core/pull/18", merged: true, mergeCommitSha: "b".repeat(40) }]);
    const grants = requests.filter((request) => request.path.endsWith("/access_tokens")).map((request) => JSON.parse(request.body));
    assert.deepEqual(grants, [
      { repository_ids: [5], permissions: { issues: "write" } },
      { repository_ids: [5], permissions: { pull_requests: "read" } },
    ]);
  } finally { value.dispose(); }
});

test("commit resolution and archive download restrict the installation token to one repository", async () => {
  const requests: Array<{ url: URL; headers: Headers; body: string }> = [];
  const value = fixture(async (url, init) => {
    const target = new URL(String(url));
    requests.push({ url: target, headers: new Headers(init?.headers), body: String(init?.body ?? "") });
    if (target.pathname === "/app") return new Response(JSON.stringify({ id: 77, slug: "knotplane-control" }));
    if (target.pathname === "/app/installations/12/access_tokens") return new Response(JSON.stringify({ token: "installation-token" }));
    if (target.pathname === "/repos/Knotplane/core/git/ref/heads/main") return new Response(JSON.stringify({ object: { type: "commit", sha: "a".repeat(40) } }));
    if (target.pathname === `/repos/Knotplane/core/tarball/${"a".repeat(40)}`) return new Response(null, { status: 302, headers: { location: "https://codeload.github.com/Knotplane/core/tar.gz/" + "a".repeat(40) } });
    if (target.hostname === "codeload.github.com") return new Response(Buffer.from("archive"));
    return new Response("{}", { status: 404 });
  });
  try {
    await value.app.configure(input());
    const repository = { installationId: 12, repositoryId: 5, repository: "Knotplane/core" };
    const sha = await value.app.resolveCommit(repository, "main");
    assert.equal(sha, "a".repeat(40));
    assert.deepEqual(await value.app.downloadArchive(repository, sha), Buffer.from("archive"));
    const grants = requests.filter((request) => request.url.pathname.endsWith("/access_tokens"));
    assert.equal(grants.length, 2);
    assert.deepEqual(JSON.parse(grants[0].body), { repository_ids: [5], permissions: { contents: "read" } });
    const download = requests.find((request) => request.url.hostname === "codeload.github.com")!;
    assert.equal(download.headers.has("authorization"), false);
    assert.equal(requests.some((request) => request.url.pathname.includes("/commits/")), false);
  } finally { value.dispose(); }
});

test("archive retrieval rejects a redirect outside codeload without exposing the token", async () => {
  const value = fixture(async (url) => {
    const target = new URL(String(url));
    if (target.pathname === "/app") return new Response(JSON.stringify({ id: 77, slug: "knotplane-control" }));
    if (target.pathname.endsWith("/access_tokens")) return new Response(JSON.stringify({ token: "installation-token" }));
    if (target.pathname.includes("/tarball/")) return new Response(null, { status: 302, headers: { location: "https://attacker.example/archive" } });
    throw new Error("redirect target must not be requested");
  });
  try {
    await value.app.configure(input());
    await assert.rejects(() => value.app.downloadArchive({ installationId: 12, repositoryId: 5, repository: "Knotplane/core" }, "a".repeat(40)), /redirect was rejected/);
  } finally { value.dispose(); }
});

test("repository discovery pages installations and skips suspended installs", async () => {
  const calls: string[] = [];
  const value = fixture(async (url) => {
    const target = new URL(String(url)); calls.push(`${target.pathname}${target.search}`);
    if (target.pathname === "/app") return new Response(JSON.stringify({ id: 77, slug: "knotplane-control" }));
    if (target.pathname === "/app/installations") {
      if (target.searchParams.get("page") === "1") return new Response(JSON.stringify([
        { id: 12 },
        ...Array.from({ length: 29 }, (_, index) => ({ id: index + 100, suspended_at: "2026-01-01T00:00:00Z" })),
      ]));
      return new Response(JSON.stringify([]));
    }
    if (target.pathname === "/app/installations/12/access_tokens") return new Response(JSON.stringify({ token: "installation-token" }));
    if (target.pathname === "/installation/repositories") return new Response(JSON.stringify({ repositories: [{ id: 5, full_name: "Knotplane/core", default_branch: "main", private: true }] }));
    return new Response("{}", { status: 404 });
  });
  try {
    await value.app.configure(input());
    assert.equal((await value.app.repositories()).length, 1);
    assert.equal(calls.includes("/app/installations?per_page=30&page=2"), true);
    assert.equal(calls.some((call) => call.includes("/app/installations/100/access_tokens")), false);
  } finally { value.dispose(); }
});

test("repository discovery rejects an installation list beyond the explicit limit", async () => {
  const value = fixture(async (url) => {
    const target = new URL(String(url));
    if (target.pathname === "/app") return new Response(JSON.stringify({ id: 77, slug: "knotplane-control" }));
    if (target.pathname === "/app/installations") return new Response(JSON.stringify(Array.from({ length: 30 }, (_, index) => ({ id: index + 1, suspended_at: "2026-01-01T00:00:00Z" }))));
    return new Response("{}", { status: 404 });
  });
  try {
    await value.app.configure(input());
    await assert.rejects(() => value.app.repositories(), /too many installations/i);
  } finally { value.dispose(); }
});

test("Checks are opt-in, repository-scoped, recover only this App's run, and omit head_sha on PATCH", async () => {
  const requests: Array<{ path: string; method: string; body: string }> = [];
  const value = fixture(async (url, init) => {
    const target = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = String(init?.body ?? "");
    requests.push({ path: target.pathname, method, body });
    if (target.pathname === "/app") return new Response(JSON.stringify({ id: 77, slug: "knotplane-control" }));
    if (target.pathname.endsWith("/access_tokens")) return new Response(JSON.stringify({ token: "checks-token" }));
    if (target.pathname.endsWith("/check-runs") && method === "GET") return new Response(JSON.stringify({ check_runs: [
      { id: 12, external_id: "other", app: { id: 77 } }, { id: 13, external_id: "run", app: { id: 88 } },
      { id: 14, external_id: "run", app: { id: 77 } },
    ] }));
    if (target.pathname.endsWith("/check-runs") && method === "POST") return new Response(JSON.stringify({ id: 15 }));
    if (target.pathname.endsWith("/check-runs/15") && method === "PATCH") return new Response(JSON.stringify({ id: 15 }));
    return new Response("{}", { status: 404 });
  }, true);
  try {
    await value.app.configure(input());
    const repository = { installationId: 12, repositoryId: 5, repository: "Knotplane/core" };
    const run = { name: "Knotplane Preview / web", externalId: "run", sha: "a".repeat(40), status: "in_progress" as const, title: "Deploying", summary: "Preparing" };
    assert.equal(await value.app.find(repository, run.sha, "run"), 14);
    assert.equal(await value.app.create(repository, run), 15);
    await value.app.update(repository, 15, { ...run, status: "completed", conclusion: "success" });
    const grants = requests.filter((item) => item.path.endsWith("/access_tokens"));
    assert.equal(grants.length, 3);
    assert.deepEqual(JSON.parse(grants[0].body), { repository_ids: [5], permissions: { checks: "write" } });
    const post = requests.find((item) => item.path.endsWith("/check-runs") && item.method === "POST")!;
    assert.equal(JSON.parse(post.body).head_sha, "a".repeat(40));
    const patch = requests.find((item) => item.path.endsWith("/check-runs/15") && item.method === "PATCH")!;
    assert.equal(Object.hasOwn(JSON.parse(patch.body), "head_sha"), false);
  } finally { value.dispose(); }
});

test("Check recovery pages beyond the first hundred runs", async () => {
  const pages: string[] = [];
  const value = fixture(async (url) => {
    const target = new URL(String(url));
    if (target.pathname === "/app") return new Response(JSON.stringify({ id: 77, slug: "knotplane-control" }));
    if (target.pathname.endsWith("/access_tokens")) return new Response(JSON.stringify({ token: "checks-token" }));
    if (target.pathname.endsWith("/check-runs")) {
      pages.push(target.searchParams.get("page") ?? "");
      const page = Number(target.searchParams.get("page"));
      const runs = page === 1 ? Array.from({ length: 100 }, (_, index) => ({ id: index + 1, external_id: `old-${index}`, app: { id: 77 } }))
        : [{ id: 101, external_id: "wanted", app: { id: 77 } }];
      return new Response(JSON.stringify({ check_runs: runs }));
    }
    return new Response("{}", { status: 404 });
  }, true);
  try {
    await value.app.configure(input());
    assert.equal(await value.app.find({ installationId: 12, repositoryId: 5, repository: "Knotplane/core" }, "a".repeat(40), "wanted"), 101);
    assert.deepEqual(pages, ["1", "2"]);
  } finally { value.dispose(); }
});

test("a definitive 429 Check create rejection is safely retryable", async () => {
  let posts = 0;
  const value = fixture(async (url, init) => {
    const target = new URL(String(url));
    if (target.pathname === "/app") return new Response(JSON.stringify({ id: 77, slug: "knotplane-control" }));
    if (target.pathname.endsWith("/access_tokens")) return new Response(JSON.stringify({ token: "checks-token" }));
    if (target.pathname.endsWith("/check-runs") && init?.method === "POST") {
      posts += 1;
      return posts === 1 ? new Response("rate limited", { status: 429 }) : new Response(JSON.stringify({ id: 16 }));
    }
    return new Response("{}", { status: 404 });
  }, true);
  try {
    await value.app.configure(input());
    const repository = { installationId: 12, repositoryId: 5, repository: "Knotplane/core" };
    const run = { name: "Knotplane Preview / web", externalId: "retry", sha: "a".repeat(40), status: "in_progress" as const, title: "Deploying", summary: "Preparing" };
    await assert.rejects(() => value.app.create(repository, run), (error: Error & { retryableCheckCreate?: true }) => error.retryableCheckCreate === true);
    assert.equal(await value.app.create(repository, run), 16);
    assert.equal(posts, 2);
  } finally { value.dispose(); }
});

test("GitHub responses are stopped as soon as their streamed size limit is exceeded", async () => {
  const value = fixture(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(512 * 1024 + 1)); },
  })));
  try {
    await assert.rejects(() => value.app.configure(input()), /response is too large/i);
  } finally { value.dispose(); }
});

test("disconnect clears credentials and local HTTP is restricted to localhost", async () => {
  const value = fixture(async () => new Response(JSON.stringify({ id: 77, slug: "knotplane-control" })));
  try {
    await value.app.configure({ ...input(), publicUrl: "http://localhost:4310" });
    value.app.disconnect();
    assert.deepEqual(value.app.status(), { configured: false });
    assert.equal(value.app.webhookSecret(), null);
    const invalid = fixture();
    try {
      await assert.rejects(() => invalid.app.configure({ ...input(), publicUrl: "http://127.0.0.2:4310" }), /HTTPS/);
      await assert.rejects(() => invalid.app.configure({ ...input(), publicUrl: "https://control.example.test/path" }), /origin/);
    } finally { invalid.dispose(); }
  } finally { value.dispose(); }
});

test("disconnect rolls back App credential removal when its connection cleanup fails", async () => {
  const value = fixture(async () => new Response(JSON.stringify({ id: 77, slug: "knotplane-control" })));
  try {
    await value.app.configure(input());
    await assert.throws(() => value.app.disconnect(() => { throw new Error("connection cleanup failed"); }), /connection cleanup failed/);
    assert.equal(value.app.status().configured, true);
    let callback = 0;
    value.app.disconnect(() => { callback += 1; });
    assert.equal(callback, 1);
    assert.equal(value.app.status().configured, false);
  } finally { value.dispose(); }
});
