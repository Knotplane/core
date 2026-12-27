import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ObservabilityGitHub, type ObservabilityGitHubClient } from "../src/control/observability-github.ts";
import { Store } from "../src/control/store.ts";

const issueId = "11111111-1111-4111-8111-111111111111";
const observabilityProjectId = "22222222-2222-4222-8222-222222222222";
const repository = { installationId: 4, repositoryId: 9, repository: "Knotplane/core" };

function fixture(client: ObservabilityGitHubClient) {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-observability-github-"));
  const store = new Store(directory);
  return { store, integration: new ObservabilityGitHub(store, client), dispose() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test("a GitHub Issue is created at most once for an Observability Issue", async () => {
  let creates = 0;
  const value = fixture({
    createIssue: async (_repo, input) => { creates += 1; assert.match(input.body, /knotplane-observability:/); return { number: 81, url: "https://github.com/Knotplane/core/issues/81" }; },
    pullRequestsForCommit: async () => [],
  });
  try {
    value.integration.enableRepository(observabilityProjectId, repository);
    const input = { issueId, observabilityProjectId, repository, title: "TypeError in checkout", body: "synthetic" };
    const first = await value.integration.createIssue(input);
    const second = await value.integration.createIssue(input);
    assert.deepEqual(first, second);
    assert.equal(creates, 1);
    await assert.rejects(() => value.integration.createIssue({ ...input, repository: { ...repository, repositoryId: 10 } }), /another repository/);
  } finally { value.dispose(); }
});

test("an uncertain GitHub response remains unretriable to prevent duplicate Issues", async () => {
  let creates = 0;
  const value = fixture({
    createIssue: async () => { creates += 1; throw new Error("connection ended"); },
    pullRequestsForCommit: async () => [],
  });
  try {
    value.integration.enableRepository(observabilityProjectId, repository);
    const input = { issueId, observabilityProjectId, repository, title: "TypeError", body: "synthetic" };
    await assert.rejects(() => value.integration.createIssue(input), /reconciliation/);
    await assert.rejects(() => value.integration.createIssue(input), /unresolved/);
    assert.equal(creates, 1);
  } finally { value.dispose(); }
});

test("a release collects only merged pull requests as resolution candidates", async () => {
  const value = fixture({
    createIssue: async () => ({ number: 81, url: "https://github.com/Knotplane/core/issues/81" }),
    pullRequestsForCommit: async () => [
      { number: 19, url: "https://github.com/Knotplane/core/pull/19", merged: false, mergeCommitSha: null },
      { number: 20, url: "https://github.com/Knotplane/core/pull/20", merged: true, mergeCommitSha: "a".repeat(40) },
    ],
  });
  try {
    value.integration.enableRepository(observabilityProjectId, repository);
    await value.integration.createIssue({ issueId, observabilityProjectId, repository, title: "TypeError", body: "synthetic" });
    value.integration.recordMergedPullRequest(repository, { number: 20, url: "https://github.com/Knotplane/core/pull/20", mergeCommitSha: "a".repeat(40), body: "Fixes #81" });
    value.integration.recordMergedPullRequest(repository, { number: 19, url: "https://github.com/Knotplane/core/pull/19", mergeCommitSha: null, body: "refactor only" });
    const candidates = await value.integration.observeRelease(repository, "b".repeat(40));
    assert.deepEqual(candidates.map((candidate) => candidate.pullNumber), [20]);
    assert.deepEqual(value.integration.candidates(issueId).map((candidate) => [candidate.pullNumber, candidate.merged]), [[20, true]]);
  } finally { value.dispose(); }
});

test("only a verified merged pull request that closes the linked GitHub Issue becomes a candidate", async () => {
  const value = fixture({ createIssue: async () => ({ number: 81, url: "https://github.com/Knotplane/core/issues/81" }), pullRequestsForCommit: async () => [] });
  try {
    value.integration.enableRepository(observabilityProjectId, repository);
    await value.integration.createIssue({ issueId, observabilityProjectId, repository, title: "TypeError", body: "synthetic" });
    value.integration.receive({ event: "pull_request", installationId: 4, repositoryId: 9, repository: "Knotplane/core", payload: { action: "closed", number: 42, pull_request: { merged: true, html_url: "https://github.com/Knotplane/core/pull/42", merge_commit_sha: "a".repeat(40), body: "Fixes #81" } } });
    value.integration.receive({ event: "pull_request", installationId: 4, repositoryId: 9, repository: "Knotplane/core", payload: { action: "closed", number: 43, pull_request: { merged: true, html_url: "https://github.com/Knotplane/core/pull/43", merge_commit_sha: "b".repeat(40), body: "related #81" } } });
    assert.deepEqual(value.integration.candidates(issueId).map((candidate) => candidate.pullNumber), [42]);
  } finally { value.dispose(); }
});

test("an enabled repository cannot be used by a different Observability project", async () => {
  const value = fixture({ createIssue: async () => ({ number: 81, url: "https://github.com/Knotplane/core/issues/81" }), pullRequestsForCommit: async () => [] });
  try {
    value.integration.enableRepository(observabilityProjectId, repository);
    await assert.rejects(() => value.integration.createIssue({ issueId, observabilityProjectId: "33333333-3333-4333-8333-333333333333", repository, title: "TypeError", body: "synthetic" }), /not enabled/);
    assert.equal(value.integration.disableRepository(observabilityProjectId, repository.repositoryId), true);
    await assert.rejects(() => value.integration.createIssue({ issueId, observabilityProjectId, repository, title: "TypeError", body: "synthetic" }), /not enabled/);
  } finally { value.dispose(); }
});
