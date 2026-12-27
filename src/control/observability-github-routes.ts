import type { Hono } from "hono";
import type { GitHubApp, GitHubAppRepository } from "./github-app.ts";
import type { ObservabilityGitHub } from "./observability-github.ts";

type ObservableIssue = { id: string; projectId: string; fingerprint: string; lastRelease: string | null; representativeEvent: { message: string } };
type ObservableProject = { id: string; projectId: string; environmentId: string | null };

export interface ObservabilityGitHubRouteDependencies {
  githubApp: GitHubApp;
  integration: ObservabilityGitHub;
  issueById(issueId: string): ObservableIssue | null;
  project(observabilityProjectId: string): ObservableProject | null;
  requireProjectDeveloper(request: Request, project: ObservableProject): Response | null;
  requireProjectViewer(request: Request, project: ObservableProject): Response | null;
  requireOwner(request: Request): Response | null;
  sameOrigin(request: Request): boolean;
  attachIssueLink?(issueId: string, link: { repository: string; issueNumber: number }): void;
}

function responseError(message: string, status: number): Response { return Response.json({ error: message }, { status }); }
function integer(value: unknown): number | null { return Number.isSafeInteger(value) && (value as number) > 0 ? value as number : null; }
async function body(request: Request): Promise<Record<string, unknown> | null> {
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > 96 * 1024) return null;
  try { const value = JSON.parse(text); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; } catch { return null; }
}
function repositoryFor(repositories: GitHubAppRepository[], installationId: number, repositoryId: number): GitHubAppRepository | null {
  return repositories.find((repository) => repository.installationId === installationId && repository.repositoryId === repositoryId) ?? null;
}
function title(issue: ObservableIssue, requested: unknown): string {
  if (typeof requested === "string" && requested.trim().length > 0 && requested.length <= 256) return requested.trim();
  return `[Knotplane] ${issue.representativeEvent.message.slice(0, 180)}`;
}
function description(issue: ObservableIssue, requested: unknown): string {
  if (typeof requested === "string" && requested.length <= 60_000) return requested;
  return `Knotplane Observability Issue \`${issue.id}\`\n\nFingerprint: \`${issue.fingerprint}\`${issue.lastRelease ? `\nRelease: \`${issue.lastRelease}\`` : ""}`;
}

/** Mounts only management routes. Public ingestion never reaches this module. */
export function mountObservabilityGitHubRoutes(app: Hono, dependencies: ObservabilityGitHubRouteDependencies): void {
  app.post("/api/v1/observability/issues/:issueId/github-issue", async (context) => {
    const issue = dependencies.issueById(context.req.param("issueId"));
    if (!issue) return responseError("Observability Issue not found", 404);
    const project = dependencies.project(issue.projectId);
    if (!project) return responseError("Observability project not found", 404);
    const denied = dependencies.requireProjectDeveloper(context.req.raw, project);
    if (denied) return denied;
    if (!dependencies.sameOrigin(context.req.raw)) return responseError("Cross-origin request rejected", 403);
    const input = await body(context.req.raw);
    const installationId = integer(input?.installationId), repositoryId = integer(input?.repositoryId);
    if (!input || !installationId || !repositoryId) return responseError("GitHub repository is invalid", 400);
    let repository: GitHubAppRepository | null;
    try { repository = repositoryFor(await dependencies.githubApp.repositories(), installationId, repositoryId); }
    catch { return responseError("GitHub repository is unavailable", 503); }
    if (!repository) return responseError("GitHub repository is unavailable", 404);
    try {
      const link = await dependencies.integration.createIssue({ issueId: issue.id, observabilityProjectId: project.id, repository, title: title(issue, input.title), body: description(issue, input.body),
        ...(Array.isArray(input.labels) && input.labels.every((label) => typeof label === "string") ? { labels: input.labels as string[] } : {}) });
      dependencies.attachIssueLink?.(issue.id, { repository: link.repository, issueNumber: link.issueNumber });
      return context.json(link, 201, { "cache-control": "no-store" });
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "GitHub Issue creation failed";
      const status = message === "GitHub Issue creation is unresolved" ? 409 : message === "GitHub repository is not enabled for this Observability project" ? 403 : 502;
      return responseError(status === 502 ? "GitHub Issue creation failed" : message, status);
    }
  });

  app.get("/api/v1/observability/issues/:issueId/github-candidates", (context) => {
    const issue = dependencies.issueById(context.req.param("issueId"));
    if (!issue) return responseError("Observability Issue not found", 404);
    const project = dependencies.project(issue.projectId);
    if (!project) return responseError("Observability project not found", 404);
    const denied = dependencies.requireProjectViewer(context.req.raw, project);
    if (denied) return denied;
    return context.json({ candidates: dependencies.integration.candidates(issue.id) }, 200, { "cache-control": "no-store" });
  });

  app.get("/api/v1/observability/projects/:projectId/github-repositories", (context) => {
    const project = dependencies.project(context.req.param("projectId"));
    if (!project) return responseError("Observability project not found", 404);
    const denied = dependencies.requireProjectViewer(context.req.raw, project);
    if (denied) return denied;
    return context.json({ repositories: dependencies.integration.repositories(project.id) }, 200, { "cache-control": "no-store" });
  });

  app.put("/api/v1/observability/projects/:projectId/github-repositories", async (context) => {
    const project = dependencies.project(context.req.param("projectId"));
    if (!project) return responseError("Observability project not found", 404);
    const denied = dependencies.requireOwner(context.req.raw);
    if (denied) return denied;
    if (!dependencies.sameOrigin(context.req.raw)) return responseError("Cross-origin request rejected", 403);
    const input = await body(context.req.raw);
    const installationId = integer(input?.installationId), repositoryId = integer(input?.repositoryId);
    if (!input || !installationId || !repositoryId) return responseError("GitHub repository is invalid", 400);
    let repository: GitHubAppRepository | null;
    try { repository = repositoryFor(await dependencies.githubApp.repositories(), installationId, repositoryId); }
    catch { return responseError("GitHub repository is unavailable", 503); }
    if (!repository) return responseError("GitHub repository is unavailable", 404);
    dependencies.integration.enableRepository(project.id, repository);
    return context.json(repository, 201, { "cache-control": "no-store" });
  });

  app.delete("/api/v1/observability/projects/:projectId/github-repositories/:repositoryId", (context) => {
    const project = dependencies.project(context.req.param("projectId"));
    if (!project) return responseError("Observability project not found", 404);
    const denied = dependencies.requireOwner(context.req.raw);
    if (denied) return denied;
    if (!dependencies.sameOrigin(context.req.raw)) return responseError("Cross-origin request rejected", 403);
    const repositoryId = integer(Number(context.req.param("repositoryId")));
    if (!repositoryId) return responseError("GitHub repository is invalid", 400);
    return dependencies.integration.disableRepository(project.id, repositoryId) ? context.body(null, 204) : responseError("GitHub repository is not enabled", 404);
  });
}
