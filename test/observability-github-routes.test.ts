import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { mountObservabilityGitHubRoutes } from "../src/control/observability-github-routes.ts";

const issue = { id: "11111111-1111-4111-8111-111111111111", projectId: "22222222-2222-4222-8222-222222222222", fingerprint: "fingerprint", lastRelease: "v1", representativeEvent: { message: "broken handler" } };
const project = { id: issue.projectId, projectId: "33333333-3333-4333-8333-333333333333", environmentId: null };

test("the GitHub Issue route validates an installed repository and project write scope", async () => {
  const app = new Hono();
  let createInput: Record<string, unknown> | null = null;
  mountObservabilityGitHubRoutes(app, {
    githubApp: { repositories: async () => [{ installationId: 8, repositoryId: 9, repository: "Knotplane/core", defaultBranch: "main", private: true }] } as never,
    integration: { createIssue: async (input: Record<string, unknown>) => { createInput = input; return { issueId: issue.id, repository: "Knotplane/core", issueNumber: 21, url: "https://github.com/Knotplane/core/issues/21", commitSha: null, pullNumber: null }; }, candidates: () => [] } as never,
    issueById: (id) => id === issue.id ? issue : null,
    project: (id) => id === project.id ? project : null,
    requireProjectDeveloper: () => null,
    requireProjectViewer: () => null,
    requireOwner: () => null,
    sameOrigin: () => true,
  });
  const created = await app.request(`/api/v1/observability/issues/${issue.id}/github-issue`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ installationId: 8, repositoryId: 9 }) });
  assert.equal(created.status, 201);
  assert.equal((createInput as unknown as { repository: { repository: string } }).repository.repository, "Knotplane/core");
  assert.equal((createInput as unknown as { observabilityProjectId: string }).observabilityProjectId, project.id);
  const absent = await app.request(`/api/v1/observability/issues/${issue.id}/github-issue`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ installationId: 8, repositoryId: 10 }) });
  assert.equal(absent.status, 404);
});

test("the GitHub Issue route rejects cross-origin and project access", async () => {
  const app = new Hono();
  mountObservabilityGitHubRoutes(app, {
    githubApp: {} as never, integration: { candidates: () => [] } as never,
    issueById: () => issue,
    project: () => project,
    requireProjectDeveloper: () => Response.json({ error: "scope" }, { status: 403 }),
    requireProjectViewer: () => null,
    requireOwner: () => null,
    sameOrigin: () => false,
  });
  const result = await app.request(`/api/v1/observability/issues/${issue.id}/github-issue`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ installationId: 8, repositoryId: 9 }) });
  assert.equal(result.status, 403);
});

test("only the owner can enable a repository and creation reports an unenabled repository", async () => {
  const app = new Hono();
  let enabled = 0;
  mountObservabilityGitHubRoutes(app, {
    githubApp: { repositories: async () => [{ installationId: 8, repositoryId: 9, repository: "Knotplane/core", defaultBranch: "main", private: true }] } as never,
    integration: {
      createIssue: async () => { throw new Error("GitHub repository is not enabled for this Observability project"); },
      candidates: () => [], repositories: () => [], enableRepository: () => { enabled += 1; }, disableRepository: () => false,
    } as never,
    issueById: () => issue, project: () => project,
    requireProjectDeveloper: () => null, requireProjectViewer: () => null,
    requireOwner: () => Response.json({ error: "owner" }, { status: 403 }), sameOrigin: () => true,
  });
  const create = await app.request(`/api/v1/observability/issues/${issue.id}/github-issue`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ installationId: 8, repositoryId: 9 }) });
  assert.equal(create.status, 403);
  const enable = await app.request(`/api/v1/observability/projects/${project.id}/github-repositories`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ installationId: 8, repositoryId: 9 }) });
  assert.equal(enable.status, 403);
  assert.equal(enabled, 0);
});
