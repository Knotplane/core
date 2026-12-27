import { randomUUID } from "node:crypto";
import type { Store } from "./store.ts";
import type { GitHubCreatedIssue, GitHubIssueRepository, GitHubPullRequest } from "./github-app.ts";

const issueIdPattern = /^[0-9a-f-]{36}$/i;
const shaPattern = /^[0-9a-f]{40,64}$/i;

export interface ObservabilityGitHubClient {
  createIssue(repository: GitHubIssueRepository, input: { title: string; body: string; labels?: string[] }): Promise<GitHubCreatedIssue>;
  pullRequestsForCommit(repository: GitHubIssueRepository, sha: string): Promise<GitHubPullRequest[]>;
}

export interface GitHubIssueLink {
  issueId: string;
  repository: string;
  issueNumber: number;
  url: string;
  commitSha: string | null;
  pullNumber: number | null;
}

export interface ObservabilityGitHubDetail {
  githubIssue: { number: number; url: string; state: "created" } | { state: "creating" | "unresolved" } | null;
  pullRequests: Array<GitHubIssueLink & { pullUrl: string; merged: boolean }>;
}

export interface GitHubMergedPullRequest {
  number: number;
  url: string;
  mergeCommitSha: string | null;
  /** Verified pull request body. Closing keywords must name the exact Issue. */
  body: string;
}

type LinkRow = {
  issue_id: string;
  observability_project_id: string;
  installation_id: number;
  repository_id: number;
  repository: string;
  github_issue_number: number | null;
  github_issue_url: string | null;
  creation_state: "creating" | "created" | "unresolved";
  correlation_id: string;
  created_at: number;
  updated_at: number;
};

function validRepository(repository: GitHubIssueRepository): boolean {
  return Number.isSafeInteger(repository.installationId) && repository.installationId > 0 &&
    Number.isSafeInteger(repository.repositoryId) && repository.repositoryId > 0 &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository.repository);
}

function message(value: unknown): string {
  return value instanceof Error ? value.message : "GitHub Issue creation failed";
}

/**
 * Durable correlation between a Knotplane Observability Issue and a GitHub
 * Issue. A local `creating` record is written before the network request.
 * Consequently retries can never silently create a second GitHub Issue after
 * a lost HTTP response. Operators can inspect and resolve that explicit state.
 */
export class ObservabilityGitHub {
  private readonly store: Store;
  private readonly client: ObservabilityGitHubClient;

  constructor(store: Store, client: ObservabilityGitHubClient) {
    this.store = store;
    this.client = client;
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS observability_github_repositories (
        observability_project_id TEXT NOT NULL,
        installation_id INTEGER NOT NULL,
        repository_id INTEGER NOT NULL,
        repository TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(observability_project_id, repository_id)
      );
      CREATE INDEX IF NOT EXISTS observability_github_repositories_lookup
        ON observability_github_repositories(installation_id, repository_id, repository);
      CREATE TABLE IF NOT EXISTS observability_github_issue_links (
        issue_id TEXT PRIMARY KEY,
        observability_project_id TEXT,
        installation_id INTEGER NOT NULL,
        repository_id INTEGER NOT NULL,
        repository TEXT NOT NULL,
        github_issue_number INTEGER,
        github_issue_url TEXT,
        creation_state TEXT NOT NULL CHECK(creation_state IN ('creating','created','unresolved')),
        correlation_id TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS observability_github_pr_candidates (
        issue_id TEXT NOT NULL,
        repository_id INTEGER NOT NULL,
        pull_number INTEGER NOT NULL,
        pull_url TEXT NOT NULL,
        merge_commit_sha TEXT,
        state TEXT NOT NULL CHECK(state IN ('open','merged')),
        observed_at INTEGER NOT NULL,
        PRIMARY KEY(issue_id, repository_id, pull_number),
        FOREIGN KEY(issue_id) REFERENCES observability_github_issue_links(issue_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS observability_github_pr_candidates_commit
        ON observability_github_pr_candidates(repository_id, merge_commit_sha, state);
    `);
    const columns = this.store.db.prepare("PRAGMA table_info(observability_github_issue_links)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "observability_project_id"))
      this.store.db.exec("ALTER TABLE observability_github_issue_links ADD COLUMN observability_project_id TEXT");
  }

  enableRepository(observabilityProjectId: string, repository: GitHubIssueRepository): void {
    if (!issueIdPattern.test(observabilityProjectId) || !validRepository(repository)) throw new Error("GitHub repository is invalid");
    this.store.db.prepare(`INSERT INTO observability_github_repositories(observability_project_id,installation_id,repository_id,repository,created_at)
      VALUES(?,?,?,?,?) ON CONFLICT(observability_project_id,repository_id) DO UPDATE SET
      installation_id=excluded.installation_id,repository=excluded.repository`)
      .run(observabilityProjectId, repository.installationId, repository.repositoryId, repository.repository, Date.now());
  }

  disableRepository(observabilityProjectId: string, repositoryId: number): boolean {
    if (!issueIdPattern.test(observabilityProjectId) || !Number.isSafeInteger(repositoryId) || repositoryId < 1) throw new Error("GitHub repository is invalid");
    return Number(this.store.db.prepare("DELETE FROM observability_github_repositories WHERE observability_project_id=? AND repository_id=?").run(observabilityProjectId, repositoryId).changes) === 1;
  }

  repositories(observabilityProjectId: string): Array<GitHubIssueRepository> {
    if (!issueIdPattern.test(observabilityProjectId)) throw new Error("Observability project is invalid");
    return this.store.db.prepare(`SELECT installation_id,repository_id,repository FROM observability_github_repositories
      WHERE observability_project_id=? ORDER BY repository`).all(observabilityProjectId).map((row) => {
      const item=row as {installation_id:number;repository_id:number;repository:string};
      return { installationId:item.installation_id, repositoryId:item.repository_id, repository:item.repository };
    });
  }

  repositoryEnabled(observabilityProjectId: string, repository: GitHubIssueRepository): boolean {
    if (!issueIdPattern.test(observabilityProjectId) || !validRepository(repository)) return false;
    return Boolean(this.store.db.prepare(`SELECT 1 FROM observability_github_repositories
      WHERE observability_project_id=? AND installation_id=? AND repository_id=? AND repository=?`).get(observabilityProjectId,repository.installationId,repository.repositoryId,repository.repository));
  }

  async createIssue(input: {
    issueId: string;
    observabilityProjectId: string;
    repository: GitHubIssueRepository;
    title: string;
    body: string;
    labels?: string[];
  }): Promise<GitHubIssueLink> {
    if (!issueIdPattern.test(input.issueId) || !issueIdPattern.test(input.observabilityProjectId) || !validRepository(input.repository)) throw new Error("GitHub Issue link is invalid");
    const linked = this.store.db.prepare("SELECT observability_project_id,installation_id,repository_id,repository FROM observability_github_issue_links WHERE issue_id=?").get(input.issueId) as Pick<LinkRow,"observability_project_id"|"installation_id"|"repository_id"|"repository">|undefined;
    if (linked && (linked.observability_project_id !== input.observabilityProjectId || linked.installation_id !== input.repository.installationId || linked.repository_id !== input.repository.repositoryId || linked.repository !== input.repository.repository))
      throw new Error("GitHub Issue link already targets another repository");
    if (!this.repositoryEnabled(input.observabilityProjectId, input.repository)) throw new Error("GitHub repository is not enabled for this Observability project");
    if (typeof input.title !== "string" || input.title.trim().length < 1 || input.title.length > 256 || typeof input.body !== "string" || input.body.length > 60_000)
      throw new Error("GitHub Issue content is invalid");
    const existing = this.begin(input.issueId, input.observabilityProjectId, input.repository);
    if (existing.creation_state === "created") return this.link(existing);
    if (existing.creation_state === "unresolved") throw new Error("GitHub Issue creation is unresolved");
    try {
      const created = await this.client.createIssue(input.repository, {
        title: input.title.trim(),
        body: `${input.body}\n\n<!-- knotplane-observability:${existing.correlation_id} -->`,
        ...(input.labels?.length ? { labels: input.labels } : {}),
      });
      const now = Date.now();
      const result = this.store.db.prepare(`UPDATE observability_github_issue_links
        SET github_issue_number = ?, github_issue_url = ?, creation_state = 'created', updated_at = ?
        WHERE issue_id = ? AND creation_state = 'creating'`).run(created.number, created.url, now, input.issueId);
      if (Number(result.changes) !== 1) throw new Error("GitHub Issue creation is unresolved");
      return { issueId: input.issueId, repository: input.repository.repository, issueNumber: created.number, url: created.url, commitSha: null, pullNumber: null };
    } catch (error) {
      // A failed response might represent a GitHub-side success. Do not retry
      // remotely because Issues has no idempotency key. Mark the state for an
      // explicit operator reconciliation instead.
      this.store.db.prepare(`UPDATE observability_github_issue_links
        SET creation_state = 'unresolved', updated_at = ? WHERE issue_id = ? AND creation_state = 'creating'`)
        .run(Date.now(), input.issueId);
      throw new Error(message(error) === "GitHub Issue creation is unresolved" ? "GitHub Issue creation is unresolved" : "GitHub Issue creation requires reconciliation");
    }
  }

  /** Stores a candidate only if the verified merged PR body explicitly closes
   * the linked GitHub Issue. Other repository PRs never become candidates. */
  recordMergedPullRequest(repository: GitHubIssueRepository, pull: GitHubMergedPullRequest): void {
    if (!validRepository(repository) || !Number.isSafeInteger(pull.number) || pull.number < 1 ||
      typeof pull.url !== "string" || !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/.test(pull.url) ||
      typeof pull.body !== "string" || pull.body.length > 65_536 ||
      (pull.mergeCommitSha !== null && !shaPattern.test(pull.mergeCommitSha))) throw new Error("GitHub pull request is invalid");
    const referenced = linkedIssueNumbers(pull.body);
    if (referenced.size === 0) return;
    const links = this.store.db.prepare(`SELECT link.issue_id FROM observability_github_issue_links link
      JOIN observability_github_repositories enabled ON enabled.observability_project_id=link.observability_project_id
        AND enabled.installation_id=link.installation_id AND enabled.repository_id=link.repository_id AND enabled.repository=link.repository
      WHERE link.repository_id = ? AND link.repository = ? AND link.github_issue_number IN (${[...referenced].map(() => "?").join(",")}) AND link.creation_state = 'created'`)
      .all(repository.repositoryId, repository.repository, ...referenced) as Array<{ issue_id: string }>;
    const now = Date.now();
    for (const link of links) this.store.db.prepare(`INSERT INTO observability_github_pr_candidates(
      issue_id, repository_id, pull_number, pull_url, merge_commit_sha, state, observed_at
    ) VALUES (?, ?, ?, ?, ?, 'merged', ?)
    ON CONFLICT(issue_id, repository_id, pull_number) DO UPDATE SET
      pull_url = excluded.pull_url, merge_commit_sha = excluded.merge_commit_sha,
      state = 'merged', observed_at = excluded.observed_at`)
      .run(link.issue_id, repository.repositoryId, pull.number, pull.url, pull.mergeCommitSha?.toLowerCase() ?? null, now);
  }

  /** Adapter for the verified GitHub App webhook listener. It only observes a
   * closed, merged PR and ignores every malformed or unrelated payload. */
  receive(input: { event: string; installationId: number; repositoryId: number; repository: string; payload: Record<string, unknown> }): void {
    if (input.event !== "pull_request" || input.payload.action !== "closed") return;
    const pull = object(input.payload.pull_request);
    if (!pull || pull.merged !== true) return;
    const number = positive(input.payload.number), url = text(pull.html_url, 2_048), body = typeof pull.body === "string" ? pull.body : "";
    const mergeCommitSha = pull.merge_commit_sha === null || pull.merge_commit_sha === undefined ? null : text(pull.merge_commit_sha, 64)?.toLowerCase() ?? null;
    if (!number || !url || !body || (mergeCommitSha !== null && !shaPattern.test(mergeCommitSha))) return;
    try { this.recordMergedPullRequest({ installationId: input.installationId, repositoryId: input.repositoryId, repository: input.repository }, { number, url, mergeCommitSha, body }); }
    catch { /* The durable observer intentionally has no effect on deploys. */ }
  }

  /** Release correlation exposes only explicitly linked, merged PRs. */
  async observeRelease(repository: GitHubIssueRepository, commitSha: string): Promise<GitHubIssueLink[]> {
    if (!validRepository(repository) || !shaPattern.test(commitSha)) throw new Error("GitHub release link is invalid");
    const pulls = await this.client.pullRequestsForCommit(repository, commitSha.toLowerCase());
    const mergedNumbers = pulls.filter((pull) => pull.merged).map((pull) => pull.number);
    if (mergedNumbers.length === 0) return [];
    const rows = this.store.db.prepare(`SELECT link.issue_id, link.github_issue_number, link.github_issue_url, candidate.pull_number
      FROM observability_github_issue_links link
      JOIN observability_github_pr_candidates candidate ON candidate.issue_id = link.issue_id
      JOIN observability_github_repositories enabled ON enabled.observability_project_id=link.observability_project_id
        AND enabled.installation_id=link.installation_id AND enabled.repository_id=link.repository_id AND enabled.repository=link.repository
      WHERE link.repository_id = ? AND link.repository = ? AND candidate.state = 'merged'
        AND candidate.pull_number IN (${mergedNumbers.map(() => "?").join(",")})`)
      .all(repository.repositoryId, repository.repository, ...mergedNumbers) as Array<{ issue_id: string; github_issue_number: number; github_issue_url: string; pull_number: number }>;
    return rows.map((row) => ({ issueId: row.issue_id, repository: repository.repository, issueNumber: row.github_issue_number,
      url: row.github_issue_url, commitSha: commitSha.toLowerCase(), pullNumber: row.pull_number }));
  }

  candidates(issueId: string): Array<GitHubIssueLink & { pullUrl: string; merged: boolean }> {
    if (!issueIdPattern.test(issueId)) throw new Error("Observability Issue is invalid");
    return (this.store.db.prepare(`SELECT link.issue_id, link.repository, link.github_issue_number, link.github_issue_url,
      candidate.pull_number, candidate.pull_url, candidate.merge_commit_sha, candidate.state
      FROM observability_github_issue_links link
      JOIN observability_github_pr_candidates candidate ON candidate.issue_id = link.issue_id
      JOIN observability_github_repositories enabled ON enabled.observability_project_id=link.observability_project_id
        AND enabled.installation_id=link.installation_id AND enabled.repository_id=link.repository_id AND enabled.repository=link.repository
      WHERE link.issue_id = ? ORDER BY (candidate.state = 'merged') DESC, candidate.observed_at DESC, candidate.pull_number DESC`).all(issueId) as Array<{
        issue_id: string; repository: string; github_issue_number: number; github_issue_url: string;
        pull_number: number; pull_url: string; merge_commit_sha: string | null; state: string;
      }>).map((row) => ({ issueId: row.issue_id, repository: row.repository, issueNumber: row.github_issue_number,
        url: row.github_issue_url, commitSha: row.merge_commit_sha, pullNumber: row.pull_number,
        pullUrl: row.pull_url, merged: row.state === "merged" }));
  }

  detail(issueId: string): ObservabilityGitHubDetail {
    if (!issueIdPattern.test(issueId)) throw new Error("Observability Issue is invalid");
    const row = this.store.db.prepare(`SELECT github_issue_number, github_issue_url, creation_state
      FROM observability_github_issue_links WHERE issue_id = ?`).get(issueId) as Pick<LinkRow, "github_issue_number" | "github_issue_url" | "creation_state"> | undefined;
    const githubIssue = !row ? null : row.creation_state === "created" && row.github_issue_number && row.github_issue_url
      ? { number: row.github_issue_number, url: row.github_issue_url, state: "created" as const }
      : { state: row.creation_state === "creating" ? "creating" as const : "unresolved" as const };
    return { githubIssue, pullRequests: this.candidates(issueId) };
  }

  private begin(issueId: string, observabilityProjectId: string, repository: GitHubIssueRepository): LinkRow {
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.store.db.prepare("SELECT * FROM observability_github_issue_links WHERE issue_id = ?").get(issueId) as LinkRow | undefined;
      if (existing) {
        if (existing.observability_project_id !== observabilityProjectId || existing.repository_id !== repository.repositoryId || existing.installation_id !== repository.installationId || existing.repository !== repository.repository)
          throw new Error("GitHub Issue link already targets another repository");
        this.store.db.exec("COMMIT");
        return existing;
      }
      const now = Date.now(); const correlationId = randomUUID();
      this.store.db.prepare(`INSERT INTO observability_github_issue_links(
        issue_id, observability_project_id, installation_id, repository_id, repository, github_issue_number,
        github_issue_url, creation_state, correlation_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, NULL, 'creating', ?, ?, ?)`)
        .run(issueId, observabilityProjectId, repository.installationId, repository.repositoryId, repository.repository, correlationId, now, now);
      const row = this.store.db.prepare("SELECT * FROM observability_github_issue_links WHERE issue_id = ?").get(issueId) as LinkRow;
      this.store.db.exec("COMMIT");
      return row;
    } catch (error) { this.store.db.exec("ROLLBACK"); throw error; }
  }

  private link(row: LinkRow): GitHubIssueLink {
    if (!row.github_issue_number || !row.github_issue_url) throw new Error("GitHub Issue creation is unresolved");
    return { issueId: row.issue_id, repository: row.repository, issueNumber: row.github_issue_number, url: row.github_issue_url, commitSha: null, pullNumber: null };
  }
}

function linkedIssueNumbers(body: string): Set<number> {
  const result = new Set<number>();
  const pattern = /(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi;
  for (const match of body.matchAll(pattern)) {
    const number = Number(match[1]);
    if (Number.isSafeInteger(number) && number > 0) result.add(number);
  }
  return result;
}

function object(value: unknown): Record<string, unknown> | null { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function positive(value: unknown): number | null { return Number.isSafeInteger(value) && (value as number) > 0 ? value as number : null; }
function text(value: unknown, maximum: number): string | null { return typeof value === "string" && value.length > 0 && value.length <= maximum ? value : null; }
