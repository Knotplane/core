import { createHash, createPrivateKey, randomBytes, sign } from "node:crypto";
import type { Store } from "./store.ts";
import type { GitHubCheckRepository, GitHubCheckRunClient, GitHubCheckRunInput } from "./github-checks.ts";

const githubApi = "https://api.github.com";
const flowTtlMs = 60 * 60 * 1_000;
const requestTimeoutMs = 8_000;
const archiveTimeoutMs = 30_000;
const maxResponseBytes = 512 * 1024;
export const maximumGitHubArchiveBytes = 64 * 1024 * 1024;
const pageSize = 30;
const maximumPages = 67;
const maximumCheckRunPages = 10;
const githubName = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,33}$/;
const organizationName = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37})$/;

type RecordValue = Record<string, unknown>;
type Fetcher = typeof fetch;

export interface GitHubAppStatus {
  configured: boolean;
  appId?: number;
  slug?: string;
  publicUrl?: string;
  installUrl?: string;
  webhookUrl?: string;
}

export interface GitHubAppRepository {
  installationId: number;
  repositoryId: number;
  repository: string;
  defaultBranch: string;
  private: boolean;
}

/** The archive data is intentionally short lived and never persisted by GitHubApp. */
export interface GitHubAppArchiveRepository {
  installationId: number;
  repositoryId: number;
  repository: string;
}

/** A repository selected from the App installation. It intentionally carries
 * both immutable GitHub IDs so a user supplied owner/name can never redirect
 * an Observability action to another repository. */
export interface GitHubIssueRepository extends GitHubAppArchiveRepository {}

export interface GitHubCreatedIssue {
  number: number;
  url: string;
}

export interface GitHubPullRequest {
  number: number;
  url: string;
  merged: boolean;
  mergeCommitSha: string | null;
}

interface Credentials {
  privateKey: string;
  webhookSecret: string;
}

interface AppRow {
  app_id: number;
  slug: string;
  public_url: string;
  install_url: string;
  webhook_url: string;
  credentials_encrypted: string;
}

interface FlowRow {
  state_hash: string;
  session_hash: string;
  public_url: string;
  expires_at: number;
}

function record(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("GitHub App configuration is invalid");
  return value as RecordValue;
}

function string(value: unknown, field: string, max = 16_384): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${field} is invalid`);
  return value.trim();
}

function number(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(`${field} is invalid`);
  return value as number;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function jsonBase64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function publicBase(value: unknown): URL {
  const text = string(value, "publicUrl", 1_024);
  let url: URL;
  try { url = new URL(text); } catch { throw new Error("publicUrl is invalid"); }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("publicUrl must be an origin");
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new Error("publicUrl must use HTTPS outside local development");
  return url;
}

function pem(value: unknown): string {
  const result = string(value, "privateKey", 32_768);
  try {
    const key = createPrivateKey(result);
    if (key.asymmetricKeyType !== "rsa") throw new Error("not rsa");
  } catch { throw new Error("privateKey must be an RSA PEM key"); }
  return result;
}

function webhookSecret(value: unknown): string {
  const result = string(value, "webhookSecret", 4_096);
  // GitHub permits omitting this, but Knotplane treats webhook verification as
  // a control-plane boundary and requires a sufficiently unpredictable secret.
  if (result.length < 24) throw new Error("webhookSecret is too short");
  return result;
}

function slug(value: unknown): string {
  const result = string(value, "slug", 128).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(result)) throw new Error("GitHub App slug is invalid");
  return result;
}

/** Owner-scoped GitHub App credentials and the short-lived manifest handshake. */
export class GitHubApp implements GitHubCheckRunClient {
  private readonly store: Store;
  private readonly fetcher: Fetcher;
  private readonly checksEnabled: boolean;

  constructor(store: Store, fetcher: Fetcher = fetch, checksEnabled = false) {
    this.store = store;
    this.fetcher = fetcher;
    this.checksEnabled = checksEnabled;
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS github_app_settings (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        app_id INTEGER NOT NULL UNIQUE,
        slug TEXT NOT NULL,
        public_url TEXT NOT NULL,
        install_url TEXT NOT NULL,
        webhook_url TEXT NOT NULL,
        credentials_encrypted TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS github_app_flows (
        state_hash TEXT PRIMARY KEY,
        session_hash TEXT NOT NULL,
        public_url TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS github_app_flows_expiry ON github_app_flows(expires_at);
    `);
  }

  status(): GitHubAppStatus {
    const row = this.row();
    if (!row) return { configured: false };
    return { configured: true, appId: row.app_id, slug: row.slug, publicUrl: row.public_url, installUrl: row.install_url, webhookUrl: row.webhook_url };
  }

  start(input: unknown, sessionId: string): { action: string; manifest: object } {
    this.requireSession(sessionId);
    if (this.row()) throw new Error("A GitHub App is already configured");
    const value = record(input);
    const name = string(value.name, "name", 34);
    if (!githubName.test(name)) throw new Error("name is invalid");
    const base = publicBase(value.publicUrl);
    const organization = value.organization === undefined || value.organization === "" ? null : string(value.organization, "organization", 39);
    if (organization && !organizationName.test(organization)) throw new Error("organization is invalid");
    const state = randomBytes(32).toString("base64url");
    const now = Date.now();
    // There is one owner and one App. Starting a new registration invalidates
    // every prior attempt, including attempts opened from another owner session.
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.row()) throw new Error("A GitHub App is already configured");
      this.store.db.prepare("DELETE FROM github_app_flows").run();
      this.store.db.prepare("INSERT INTO github_app_flows(state_hash, session_hash, public_url, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(hash(state), hash(sessionId), base.origin, now + flowTtlMs, now);
      this.store.db.exec("COMMIT");
    } catch (error) { this.store.db.exec("ROLLBACK"); throw error; }
    const webhookUrl = new URL("/api/v1/webhooks/github-app", base).toString();
    const callbackUrl = new URL("/github-app/callback", base).toString();
    const installedUrl = new URL("/github-app/installed", base).toString();
    const manifest = {
      name, url: base.origin, public: false, description: "Knotplane deployments",
      hook_attributes: { url: webhookUrl, active: true },
      redirect_url: callbackUrl, setup_url: installedUrl, setup_on_update: true,
      default_events: ["push", "pull_request"],
      default_permissions: { contents: "read", pull_requests: "read", metadata: "read", issues: "write", ...(this.checksEnabled ? { checks: "write" } : {}) },
    };
    const target = organization ? `https://github.com/organizations/${organization}/settings/apps/new` : "https://github.com/settings/apps/new";
    const action = new URL(target); action.searchParams.set("state", state);
    return { action: action.toString(), manifest };
  }

  async complete(input: unknown, sessionId: string): Promise<GitHubAppStatus> {
    this.requireSession(sessionId);
    if (this.row()) throw new Error("A GitHub App is already configured");
    const value = record(input);
    const state = string(value.state, "state", 256);
    const code = string(value.code, "code", 512);
    const now = Date.now();
    const flow = this.store.db.prepare("SELECT state_hash, session_hash, public_url, expires_at FROM github_app_flows WHERE state_hash = ?")
      .get(hash(state)) as FlowRow | undefined;
    this.store.db.prepare("DELETE FROM github_app_flows WHERE expires_at <= ?").run(now);
    const consumed = this.store.db.prepare("DELETE FROM github_app_flows WHERE state_hash = ? AND session_hash = ? AND expires_at > ?")
      .run(hash(state), hash(sessionId), now);
    if (!flow || flow.session_hash !== hash(sessionId) || flow.expires_at <= now || Number(consumed.changes) !== 1) throw new Error("GitHub App registration expired or was rejected");
    const response = await this.api(`/app-manifests/${encodeURIComponent(code)}/conversions`, { method: "POST", headers: { accept: "application/vnd.github+json" } });
    const data = record(response);
    const appId = number(data.id, "appId");
    const privateKey = pem(data.pem);
    const secret = webhookSecret(data.webhook_secret);
    const app = await this.verify(appId, privateKey);
    const publicUrl = publicBase(flow.public_url).origin;
    this.save({ appId, slug: app.slug, publicUrl, installUrl: `https://github.com/apps/${app.slug}/installations/new`, webhookUrl: new URL("/api/v1/webhooks/github-app", publicUrl).toString(), privateKey, webhookSecret: secret });
    return this.status();
  }

  async configure(input: unknown): Promise<GitHubAppStatus> {
    if (this.row()) throw new Error("A GitHub App is already configured");
    const value = record(input);
    const appId = number(value.appId, "appId");
    const privateKey = pem(value.privateKey);
    const secret = webhookSecret(value.webhookSecret);
    const publicUrl = publicBase(value.publicUrl).origin;
    const app = await this.verify(appId, privateKey);
    this.store.db.prepare("DELETE FROM github_app_flows").run();
    this.save({ appId, slug: app.slug, publicUrl, installUrl: `https://github.com/apps/${app.slug}/installations/new`, webhookUrl: new URL("/api/v1/webhooks/github-app", publicUrl).toString(), privateKey, webhookSecret: secret });
    return this.status();
  }

  disconnect(onDisconnect?: () => void): void {
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      this.store.db.prepare("DELETE FROM github_app_settings WHERE singleton = 1").run();
      this.store.db.prepare("DELETE FROM github_app_flows").run();
      onDisconnect?.();
      this.store.db.exec("COMMIT");
    } catch (error) { this.store.db.exec("ROLLBACK"); throw error; }
  }

  webhookSecret(): string | null {
    const row = this.row();
    return row ? this.credentials(row).webhookSecret : null;
  }

  async repositories(): Promise<GitHubAppRepository[]> {
    const row = this.row();
    if (!row) throw new Error("GitHub App is not configured");
    const credentials = this.credentials(row);
    const list = await this.installations(row.app_id, credentials.privateKey);
    const result = new Map<number, GitHubAppRepository>();
    for (const item of list) {
      // Suspended installations cannot mint access tokens. Ignore them without
      // letting one stale install prevent all other repositories from listing.
      if (item.suspended_at !== null && item.suspended_at !== undefined) continue;
      const installationId = number(item.id, "installationId");
      const tokenData = record(await this.appRequest(row.app_id, credentials.privateKey, `/app/installations/${installationId}/access_tokens`, { method: "POST" }));
      const token = string(tokenData.token, "installationToken", 8_192);
      for (let page = 1; page <= maximumPages; page += 1) {
        // A repository record can include large metadata. Keep each response
        // comfortably below the defensive response-size ceiling.
        const repositories = record(await this.api(`/installation/repositories?per_page=${pageSize}&page=${page}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } }));
        if (!Array.isArray(repositories.repositories)) throw new Error("GitHub App repositories response is invalid");
        const entries = repositories.repositories;
        for (const repo of entries) {
          if (!repo || typeof repo !== "object") continue;
          const candidate = repo as RecordValue;
          const repositoryId = number(candidate.id, "repositoryId");
          const repository = string(candidate.full_name, "repository", 256);
          const defaultBranch = string(candidate.default_branch, "defaultBranch", 256);
          const privateRepository = candidate.private === true;
          if (!result.has(repositoryId)) result.set(repositoryId, { installationId, repositoryId, repository, defaultBranch, private: privateRepository });
        }
        if (entries.length < pageSize) break;
        if (page === maximumPages) {
          const overflow = record(await this.api(`/installation/repositories?per_page=${pageSize}&page=${maximumPages + 1}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } }));
          if (!Array.isArray(overflow.repositories)) throw new Error("GitHub App repositories response is invalid");
          if (overflow.repositories.length > 0) throw new Error("GitHub App has too many repositories to list safely");
        }
      }
    }
    return [...result.values()].sort((a, b) => a.repository.localeCompare(b.repository));
  }

  /** Resolves a named branch to the exact immutable commit used for a build. */
  async resolveCommit(repository: GitHubAppArchiveRepository, branch: string): Promise<string> {
    const target = this.archiveRepository(repository);
    if (typeof branch !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(branch) || branch.includes("..") || branch.includes("//"))
      throw new Error("GitHub branch is invalid");
    const token = await this.installationToken(target);
    const value = record(await this.api(`/repos/${target.path}/git/ref/heads/${encodeURIComponent(branch)}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    }));
    const object = record(value.object);
    if (object.type !== "commit") throw new Error("GitHub branch did not resolve to a commit");
    const sha = string(object.sha, "commit SHA", 64).toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("GitHub commit SHA is invalid");
    return sha;
  }

  /**
   * Downloads one exact repository revision. The installation token is sent
   * only to api.github.com. GitHub redirects archive requests to codeload and
   * the second request deliberately contains no authorization header.
   */
  async downloadArchive(repository: GitHubAppArchiveRepository, sha: string): Promise<Buffer> {
    const target = this.archiveRepository(repository);
    if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) throw new Error("GitHub commit SHA is invalid");
    const token = await this.installationToken(target);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), archiveTimeoutMs);
    try {
      const initial = await this.fetcher(`${githubApi}/repos/${target.path}/tarball/${sha}`, {
        method: "GET", redirect: "manual", signal: controller.signal,
        headers: { "user-agent": "Knotplane-Control", accept: "application/vnd.github+json", authorization: `Bearer ${token}` },
      });
      if (initial.status !== 302) throw new Error("GitHub archive request failed");
      const location = initial.headers.get("location");
      let download: URL;
      try { download = new URL(location ?? ""); } catch { throw new Error("GitHub archive redirect was invalid"); }
      if (download.protocol !== "https:" || download.hostname !== "codeload.github.com" || download.port || download.username || download.password)
        throw new Error("GitHub archive redirect was rejected");
      const response = await this.fetcher(download, {
        method: "GET", redirect: "error", signal: controller.signal,
        headers: { "user-agent": "Knotplane-Control", accept: "application/x-gzip" },
      });
      if (!response.ok) throw new Error("GitHub archive download failed");
      return await this.binary(response, maximumGitHubArchiveBytes, "GitHub archive");
    } catch (error) {
      if (error instanceof Error && /archive (redirect was invalid|redirect was rejected|request failed|download failed|is too large|is invalid)/.test(error.message)) throw error;
      throw new Error("GitHub archive request failed");
    } finally { clearTimeout(timer); }
  }

  async find(repository: GitHubCheckRepository, sha: string, externalId: string): Promise<number | null> {
    if (!this.checksEnabled) throw new Error("GitHub Checks are disabled");
    const target = this.archiveRepository(repository);
    if (!/^[0-9a-f]{40,64}$/.test(sha) || typeof externalId !== "string" || externalId.length < 1 || externalId.length > 255)
      throw new Error("GitHub check run is invalid");
    const token = await this.installationToken(target, { checks: "write" });
    const app = this.row();
    if (!app) throw new Error("GitHub App is not configured");
    for (let page = 1; page <= maximumCheckRunPages; page += 1) {
      const data = record(await this.api(`/repos/${target.path}/commits/${sha}/check-runs?filter=all&per_page=100&page=${page}`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      }));
      if (!Array.isArray(data.check_runs)) throw new Error("GitHub check run is invalid");
      for (const value of data.check_runs) {
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        const item = value as RecordValue;
        const owner = item.app && typeof item.app === "object" && !Array.isArray(item.app) ? item.app as RecordValue : null;
        if (item.external_id === externalId && owner && number(owner.id, "checkRunAppId") === app.app_id)
          return number(item.id, "checkRunId");
      }
      if (data.check_runs.length < 100) return null;
    }
    throw new Error("GitHub check run lookup exceeded its limit");
  }

  async create(repository: GitHubCheckRepository, input: GitHubCheckRunInput): Promise<number> {
    if (!this.checksEnabled) throw new Error("GitHub Checks are disabled");
    const target = this.archiveRepository(repository);
    let token: string;
    try { token = await this.installationToken(target, { checks: "write" }); }
    catch { throw new Error("GitHub check token was unavailable"); }
    let response: unknown;
    try {
      response = await this.api(`/repos/${target.path}/check-runs`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" }, body: JSON.stringify(checkRun(input)),
      }, true);
    } catch (error) {
      if (error instanceof Error && (error as Error & { retryableCheckCreate?: true }).retryableCheckCreate) throw error;
      throw new Error("GitHub check creation is unresolved");
    }
    const value = record(response);
    return number(value.id, "checkRunId");
  }

  async update(repository: GitHubCheckRepository, checkRunId: number, input: GitHubCheckRunInput): Promise<void> {
    if (!this.checksEnabled || !Number.isSafeInteger(checkRunId) || checkRunId < 1) throw new Error("GitHub check run is invalid");
    const target = this.archiveRepository(repository);
    const token = await this.installationToken(target, { checks: "write" });
    await this.api(`/repos/${target.path}/check-runs/${checkRunId}`, {
      method: "PATCH", headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" }, body: JSON.stringify(checkRun(input, false)),
    });
  }

  /** Creates an explicitly requested GitHub Issue with a token limited to one
   * selected repository. Knotplane persists idempotency outside this transport. */
  async createIssue(repository: GitHubIssueRepository, input: { title: string; body: string; labels?: string[] }): Promise<GitHubCreatedIssue> {
    const target = this.archiveRepository(repository);
    if (typeof input.title !== "string" || input.title.trim().length < 1 || input.title.length > 256 ||
      typeof input.body !== "string" || input.body.length > 60_000 ||
      (input.labels !== undefined && (!Array.isArray(input.labels) || input.labels.length > 20 || input.labels.some((label) => typeof label !== "string" || label.length < 1 || label.length > 100))))
      throw new Error("GitHub Issue is invalid");
    const token = await this.installationToken(target, { issues: "write" });
    const result = record(await this.api(`/repos/${target.path}/issues`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
      body: JSON.stringify({ title: input.title.trim(), body: input.body, ...(input.labels?.length ? { labels: input.labels } : {}) }),
    }));
    const issueNumber = number(result.number, "issueNumber");
    const url = string(result.html_url, "issueUrl", 2_048);
    if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+$/.test(url)) throw new Error("GitHub Issue response is invalid");
    return { number: issueNumber, url };
  }

  /** Reads GitHub's association for one immutable commit. This is advisory
   * metadata for a release and never performs a merge or resolution action. */
  async pullRequestsForCommit(repository: GitHubIssueRepository, sha: string): Promise<GitHubPullRequest[]> {
    const target = this.archiveRepository(repository);
    if (typeof sha !== "string" || !/^[0-9a-f]{40,64}$/i.test(sha)) throw new Error("GitHub commit SHA is invalid");
    const token = await this.installationToken(target, { pull_requests: "read" });
    const result = await this.api(`/repos/${target.path}/commits/${sha}/pulls`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    });
    if (!Array.isArray(result) || result.length > 100) throw new Error("GitHub pull request response is invalid");
    return result.map((entry) => {
      const item = record(entry);
      const numberValue = number(item.number, "pullNumber");
      const url = string(item.html_url, "pullUrl", 2_048);
      if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/.test(url)) throw new Error("GitHub pull request response is invalid");
      const merge = item.merge_commit_sha === null || item.merge_commit_sha === undefined ? null : string(item.merge_commit_sha, "mergeCommitSha", 64).toLowerCase();
      if (merge !== null && !/^[0-9a-f]{40,64}$/.test(merge)) throw new Error("GitHub pull request response is invalid");
      return { number: numberValue, url, merged: item.merged_at !== null && item.merged_at !== undefined, mergeCommitSha: merge };
    });
  }

  private row(): AppRow | null {
    const row = this.store.db.prepare("SELECT app_id, slug, public_url, install_url, webhook_url, credentials_encrypted FROM github_app_settings WHERE singleton = 1")
      .get() as AppRow | undefined;
    return row ?? null;
  }

  private credentials(row: AppRow): Credentials {
    const value = this.store.vault.decrypt<unknown>(row.credentials_encrypted);
    const item = record(value);
    return { privateKey: pem(item.privateKey), webhookSecret: webhookSecret(item.webhookSecret) };
  }

  private requireSession(sessionId: string): void {
    if (!sessionId || !this.store.validSession(sessionId)) throw new Error("Owner session is required");
  }

  private save(input: { appId: number; slug: string; publicUrl: string; installUrl: string; webhookUrl: string; privateKey: string; webhookSecret: string }): void {
    const now = Date.now();
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.store.db.prepare("INSERT OR IGNORE INTO github_app_settings(singleton, app_id, slug, public_url, install_url, webhook_url, credentials_encrypted, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(input.appId, input.slug, input.publicUrl, input.installUrl, input.webhookUrl, this.store.vault.encrypt({ privateKey: input.privateKey, webhookSecret: input.webhookSecret }), now, now);
      if (Number(result.changes) !== 1) throw new Error("A GitHub App is already configured");
      this.store.db.prepare("DELETE FROM github_app_flows").run();
      this.store.db.exec("COMMIT");
    } catch (error) { this.store.db.exec("ROLLBACK"); throw error; }
  }

  private jwt(appId: number, privateKey: string): string {
    const now = Math.floor(Date.now() / 1_000);
    const encoded = `${jsonBase64({ alg: "RS256", typ: "JWT" })}.${jsonBase64({ iat: now - 30, exp: now + 9 * 60, iss: String(appId) })}`;
    return `${encoded}.${sign("RSA-SHA256", Buffer.from(encoded), privateKey).toString("base64url")}`;
  }

  private async verify(appId: number, privateKey: string): Promise<{ slug: string }> {
    const value = record(await this.appRequest(appId, privateKey, "/app"));
    if (number(value.id, "appId") !== appId) throw new Error("GitHub App verification failed");
    return { slug: slug(value.slug) };
  }

  private async installations(appId: number, privateKey: string): Promise<RecordValue[]> {
    const result: RecordValue[] = [];
    for (let page = 1; page <= maximumPages; page += 1) {
      const response = await this.appRequest(appId, privateKey, `/app/installations?per_page=${pageSize}&page=${page}`);
      if (!Array.isArray(response)) throw new Error("GitHub App installations response is invalid");
      for (const entry of response) if (entry && typeof entry === "object" && !Array.isArray(entry)) result.push(entry as RecordValue);
      if (response.length < pageSize) return result;
      if (page === maximumPages) {
        const overflow = await this.appRequest(appId, privateKey, `/app/installations?per_page=${pageSize}&page=${maximumPages + 1}`);
        if (!Array.isArray(overflow)) throw new Error("GitHub App installations response is invalid");
        if (overflow.length > 0) throw new Error("GitHub App has too many installations to list safely");
      }
    }
    return result;
  }

  private appRequest(appId: number, privateKey: string, path: string, init: RequestInit = {}): Promise<unknown> {
    return this.api(path, { ...init, headers: { ...init.headers, authorization: `Bearer ${this.jwt(appId, privateKey)}`, accept: "application/vnd.github+json" } });
  }

  private archiveRepository(repository: GitHubAppArchiveRepository): { installationId: number; repositoryId: number; path: string } {
    if (!Number.isSafeInteger(repository?.installationId) || repository.installationId < 1 || !Number.isSafeInteger(repository.repositoryId) || repository.repositoryId < 1)
      throw new Error("GitHub App repository is invalid");
    const match = typeof repository.repository === "string" && /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repository.repository);
    if (!match) throw new Error("GitHub App repository is invalid");
    return { installationId: repository.installationId, repositoryId: repository.repositoryId, path: `${encodeURIComponent(match[1])}/${encodeURIComponent(match[2])}` };
  }

  private async installationToken(repository: { installationId: number; repositoryId: number }, permissions: { contents: "read" } | { checks: "write" } | { issues: "write" } | { pull_requests: "read" } = { contents: "read" }): Promise<string> {
    const row = this.row();
    if (!row) throw new Error("GitHub App is not configured");
    const credentials = this.credentials(row);
    const value = record(await this.appRequest(row.app_id, credentials.privateKey, `/app/installations/${repository.installationId}/access_tokens`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repository_ids: [repository.repositoryId], permissions }),
    }));
    return string(value.token, "installationToken", 8_192);
  }

  private async api(path: string, init: RequestInit = {}, retryableCheckCreate = false): Promise<unknown> {
    if (!path.startsWith("/") || path.startsWith("//")) throw new Error("GitHub App request was rejected");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const response = await this.fetcher(`${githubApi}${path}`, { ...init, redirect: "error", signal: controller.signal, headers: { "user-agent": "Knotplane-Control", ...init.headers } });
      if (!response.ok) {
        if (retryableCheckCreate && [401, 403, 404, 422, 429].includes(response.status)) {
          const error = new Error("GitHub check creation can retry") as Error & { retryableCheckCreate?: true };
          error.retryableCheckCreate = true;
          throw error;
        }
        throw new Error("GitHub App request failed");
      }
      const declaredLength = response.headers.get("content-length");
      if (declaredLength && Number(declaredLength) > maxResponseBytes) throw new Error("GitHub App response is too large");
      const reader = response.body?.getReader();
      if (!reader) throw new Error("GitHub App response is invalid");
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          bytes += next.value.byteLength;
          if (bytes > maxResponseBytes) {
            await reader.cancel();
            throw new Error("GitHub App response is too large");
          }
          chunks.push(next.value);
        }
      } finally { reader.releaseLock(); }
      try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new Error("GitHub App response is invalid"); }
    } catch (error) {
      if (error instanceof Error && ((error as Error & { retryableCheckCreate?: true }).retryableCheckCreate || /response is too large|response is invalid/.test(error.message))) throw error;
      throw new Error("GitHub App request failed");
    } finally { clearTimeout(timer); }
  }

  private async binary(response: Response, maximumBytes: number, label: string): Promise<Buffer> {
    const declaredLength = response.headers.get("content-length");
    if (declaredLength && Number(declaredLength) > maximumBytes) throw new Error(`${label} is too large`);
    const reader = response.body?.getReader();
    if (!reader) throw new Error(`${label} is invalid`);
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        bytes += next.value.byteLength;
        if (bytes > maximumBytes) {
          await reader.cancel();
          throw new Error(`${label} is too large`);
        }
        chunks.push(next.value);
      }
    } finally { reader.releaseLock(); }
    if (bytes < 1) throw new Error(`${label} is invalid`);
    return Buffer.concat(chunks);
  }
}

function checkRun(input: GitHubCheckRunInput, includeHead = true): RecordValue {
  if (typeof input.name !== "string" || input.name.length < 1 || input.name.length > 100 ||
    typeof input.externalId !== "string" || input.externalId.length < 1 || input.externalId.length > 255 ||
    typeof input.sha !== "string" || !/^[0-9a-f]{40,64}$/.test(input.sha) ||
    (input.status !== "in_progress" && input.status !== "completed") ||
    typeof input.title !== "string" || input.title.length < 1 || input.title.length > 255 ||
    typeof input.summary !== "string" || input.summary.length < 1 || input.summary.length > 65_535 ||
    (input.conclusion !== undefined && !["success", "failure", "cancelled"].includes(input.conclusion)) ||
    (input.status === "in_progress" && input.conclusion !== undefined) ||
    (input.status === "completed" && input.conclusion === undefined) ||
    (input.detailsUrl !== undefined && (!/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[^\s]*)?$/.test(input.detailsUrl) || /\.localhost(?::|\/|$)/i.test(input.detailsUrl))))
    throw new Error("GitHub check run is invalid");
  return { name: input.name, external_id: input.externalId, ...(includeHead ? { head_sha: input.sha } : {}), status: input.status,
    ...(input.conclusion ? { conclusion: input.conclusion } : {}), ...(input.detailsUrl ? { details_url: input.detailsUrl } : {}), output: { title: input.title, summary: input.summary } };
}
