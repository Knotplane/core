import assert from "node:assert/strict";
import test from "node:test";
// @ts-expect-error The executable E2E harness is JavaScript by design.
import { advanceOwnedRef, closePreviewBeforeDisconnect, controlMappingMatches, expectedCheck, expectedOrigins, installedCore, waitForPreviewDiscovery } from "../test/e2e/github-app-deploy-live.mjs";
// @ts-expect-error The executable registration harness is JavaScript by design.
import { dedicatedRegistrationProject, registrationTargetMatches } from "../test/e2e/github-app-live.mjs";
// @ts-expect-error The executable E2E harness is JavaScript by design.
import { removeOwnedRef } from "../test/e2e/github-live.mjs";

const sha = "a".repeat(40);
const laterSha = "b".repeat(40);

test("App deployment drill requires the exact fetch and push origin", () => {
  assert.equal(expectedOrigins("https://github.com/Knotplane/core.git", "https://github.com/Knotplane/core.git"), true);
  assert.equal(expectedOrigins("https://github.com/Knotplane/core.git", "https://example.invalid/core.git"), false);
  assert.equal(expectedOrigins("git@github.com:Knotplane/core.git", "https://github.com/Knotplane/core.git"), false);
  assert.equal(expectedOrigins(["https://github.com/Knotplane/core.git", "https://example.invalid/core.git"], ["https://github.com/Knotplane/core.git"]), false);
  assert.equal(expectedOrigins(["https://github.com/Knotplane/core.git"], ["https://github.com/Knotplane/core.git", "https://example.invalid/core.git"]), false);
});

test("App deployment drill accepts only one private installed core repository", () => {
  const core = { repository: "Knotplane/core", private: true, installationId: 1, repositoryId: 2 };
  assert.equal(installedCore([core]), core);
  assert.equal(installedCore([{ ...core, private: false }]), null);
  assert.equal(installedCore([core, { repository: "Knotplane/site", private: true }]), null);
  assert.equal(installedCore([{ ...core, repository: "other/core" }]), null);
});

test("App deployment drill only accepts the configured App Check for its exact SHA", () => {
  const run = { name: "Knotplane Preview / app-drill", head_sha: sha, app: { id: 71 }, status: "completed", conclusion: "success" };
  assert.equal(expectedCheck(run, sha, 71), true);
  assert.equal(expectedCheck({ ...run, app: { id: 72 } }, sha, 71), false);
  assert.equal(expectedCheck({ ...run, head_sha: laterSha }, sha, 71), false);
});

test("App deployment drill advances its owned SHA before cleanup and preserves a raced ref", async () => {
  const ref = { name: "codex/kp-app-drill-owned", sha };
  let current = sha;
  const calls: string[][] = [];
  await advanceOwnedRef({ get: async () => ({ object: { sha: current } }), push: async (args: string[]) => { calls.push(args); current = laterSha; }, ref, sha: laterSha });
  assert.equal(ref.sha, laterSha);
  assert.match(calls[0]![3]!, new RegExp(`:${sha}$`));
  const deleted = await removeOwnedRef({ get: async () => ({ object: { sha: sha } }), push: async () => { throw new Error("must not delete a raced ref"); }, ref });
  assert.equal(deleted, false);
});

test("App deployment drill requires the actual dedicated Control port mapping", () => {
  assert.equal(controlMappingMatches("127.0.0.1:14310", new URL("http://127.0.0.1:14310/api/v1/")), true);
  assert.equal(controlMappingMatches("0.0.0.0:14310", new URL("http://127.0.0.1:14310/api/v1/")), false);
  assert.equal(controlMappingMatches("127.0.0.1:14311", new URL("http://127.0.0.1:14310/api/v1/")), false);
});

test("App registration drill requires an explicit dedicated Compose Control target", () => {
  assert.equal(dedicatedRegistrationProject("knotplane-e2e-git-8rq5fguk"), true);
  assert.equal(dedicatedRegistrationProject("knotplane-check-github-app"), true);
  assert.equal(dedicatedRegistrationProject("knotplane-core"), false);
  assert.equal(registrationTargetMatches("127.0.0.1:24670", new URL("http://127.0.0.1:24670/api/v1/")), true);
  assert.equal(registrationTargetMatches("127.0.0.1:4310", new URL("http://127.0.0.1:24670/api/v1/")), false);
  assert.equal(registrationTargetMatches("0.0.0.0:24670", new URL("http://127.0.0.1:24670/api/v1/")), false);
  assert.equal(registrationTargetMatches("127.0.0.1:24670", new URL("http://localhost:24670/api/v1/")), false);
});

test("App deployment drill closes the PR and Preview before disconnecting", async () => {
  const calls: string[] = [];
  const preview = await closePreviewBeforeDisconnect({
    pullNumber: 41,
    previewEnvironmentId: null,
    productionEnvironmentId: "production",
    closePull: async () => { calls.push("close-pr"); return { state: "closed", closed_at: "2026-12-13T00:00:00Z" }; },
    findPreview: async () => { calls.push("find-preview"); return "preview"; },
    waitPreviewClosed: async () => { calls.push("wait-closed-at"); },
    disconnect: async () => { calls.push("disconnect"); },
  });
  assert.equal(preview, "preview");
  assert.deepEqual(calls, ["close-pr", "find-preview", "wait-closed-at", "disconnect"]);
});

test("App deployment drill does not disconnect when GitHub rejects the PR close", async () => {
  const calls: string[] = [];
  await assert.rejects(() => closePreviewBeforeDisconnect({
    pullNumber: 41,
    previewEnvironmentId: "preview",
    productionEnvironmentId: "production",
    closePull: async () => ({ state: "open", closed_at: null }),
    findPreview: async () => { calls.push("find-preview"); return null; },
    waitPreviewClosed: async () => { calls.push("wait-closed-at"); },
    disconnect: async () => { calls.push("disconnect"); },
  }));
  assert.deepEqual(calls, []);
});

test("App deployment drill waits through delayed Preview discovery before disconnecting", async () => {
  const calls: string[] = [];
  let attempts = 0;
  const preview = await closePreviewBeforeDisconnect({
    pullNumber: 41,
    previewEnvironmentId: null,
    productionEnvironmentId: "production",
    closePull: async () => { calls.push("close-pr"); return { state: "closed", closed_at: "2026-12-13T00:00:00Z" }; },
    findPreview: () => waitForPreviewDiscovery({
      pullNumber: 41,
      productionEnvironmentId: "production",
      findPreview: async () => { calls.push(`find-${++attempts}`); return attempts === 2 ? "preview" : null; },
      wait: async (_label: string, check: () => Promise<string | null>) => {
        let value: string | null = null;
        while (!value) value = await check();
        return value;
      },
    }),
    waitPreviewClosed: async () => { calls.push("wait-closed-at"); },
    disconnect: async () => { calls.push("disconnect"); },
  });
  assert.equal(preview, "preview");
  assert.deepEqual(calls, ["close-pr", "find-1", "find-2", "wait-closed-at", "disconnect"]);
});

test("App deployment drill leaves the connection intact when Preview discovery times out", async () => {
  const calls: string[] = [];
  await assert.rejects(() => closePreviewBeforeDisconnect({
    pullNumber: 41,
    previewEnvironmentId: null,
    productionEnvironmentId: "production",
    closePull: async () => ({ state: "closed", closed_at: "2026-12-13T00:00:00Z" }),
    findPreview: () => waitForPreviewDiscovery({
      pullNumber: 41,
      productionEnvironmentId: "production",
      findPreview: async () => { calls.push("find-preview"); return null; },
      wait: async () => { throw new Error("preview discovery timed out"); },
    }),
    waitPreviewClosed: async () => { calls.push("wait-closed-at"); },
    disconnect: async () => { calls.push("disconnect"); },
  }));
  assert.deepEqual(calls, []);
});
