import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readdir, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GitHubAppArchiveRepository } from "./github-app.ts";
import type { ServiceRow, Store } from "./store.ts";
import type { ServiceSource } from "./types.ts";

const archiveDirectoryName = "github-builds";
const archiveName = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tar\.gz$/;
const branchName = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const fullSha = /^[0-9a-f]{40}$/;

export interface GitHubArchiveClient {
  resolveCommit(repository: GitHubAppArchiveRepository, branch: string): Promise<string>;
  downloadArchive(repository: GitHubAppArchiveRepository, sha: string): Promise<Buffer>;
}
export interface GitHubArchiveReference { id: string; sha256: string; }
export interface PreparedGitHubSource { source: ServiceSource; archive: GitHubArchiveReference; }
interface AppConnection extends GitHubAppArchiveRepository { branch: string; }
interface ConnectionMatch { connection: AppConnection; previewHeadSha?: string; }

/** Keeps GitHub credentials in Control and gives Agent only a checked archive. */
export class GitHubSource {
  private readonly directory: string;
  private readonly store: Store;
  private readonly app: GitHubArchiveClient;
  private readonly startupCleanup: Promise<void>;
  constructor(store: Store, app: GitHubArchiveClient, agentSocket: string) {
    this.store = store;
    this.app = app;
    this.directory = join(dirname(agentSocket), archiveDirectoryName);
    this.startupCleanup = this.cleanupStale();
  }

  async prepare(service: ServiceRow): Promise<PreparedGitHubSource | null> {
    await this.startupCleanup;
    if (service.spec.source.kind !== "git") return null;
    const repository = githubRepository(service.spec.source.url);
    const marker = this.markerFor(service.id);
    if (!repository) {
      if (marker) throw new Error("GitHub App source no longer has a valid GitHub repository");
      return null;
    }
    if (marker && !sameRepository(marker, repository))
      throw new Error("GitHub App source no longer matches its approved repository");
    const match = this.connectionFor(service, repository);
    if (!match) {
      if (marker) throw new Error("GitHub App source connection is unavailable");
      return null;
    }
    const source = service.spec.source;
    const sha = match.previewHeadSha === undefined
      ? await this.resolveBranch(source, match.connection)
      : this.previewSha(source.ref, match.previewHeadSha);
    if (!fullSha.test(sha)) throw new Error("GitHub App did not resolve an immutable commit SHA");
    const archive = await this.app.downloadArchive(match.connection, sha);
    if (!this.stillAuthorized(service, repository, marker, match))
      throw new Error("GitHub App source connection changed while downloading");
    const reference = await this.writeArchive(archive);
    if (!this.stillAuthorized(service, repository, marker, match)) {
      await this.remove(reference);
      throw new Error("GitHub App source connection changed while downloading");
    }
    return { source: { ...source, ref: sha }, archive: reference };
  }

  async remove(reference: GitHubArchiveReference): Promise<void> {
    if (!isArchiveId(reference.id)) return;
    await unlink(join(this.directory, `${reference.id}.tar.gz`)).catch(() => undefined);
  }

  async cleanupStale(): Promise<void> {
    const entries = await readdir(this.directory, { withFileTypes: true }).catch(() => []);
    await Promise.all(entries.filter((entry) => entry.isFile() && archiveName.test(entry.name)).map((entry) => unlink(join(this.directory, entry.name)).catch(() => undefined)));
  }

  private async resolveBranch(source: Extract<ServiceSource, { kind: "git" }>, connection: AppConnection): Promise<string> {
    if (source.ref !== undefined && fullSha.test(source.ref)) return source.ref.toLowerCase();
    if (source.ref !== undefined && source.ref !== connection.branch)
      throw new Error("GitHub App service source does not match its connected branch");
    return this.app.resolveCommit(connection, connection.branch);
  }

  private markerFor(serviceId: string): string | null {
    const row = this.store.db.prepare("SELECT repository FROM github_app_sources WHERE service_id = ?")
      .get(serviceId) as { repository: string } | undefined;
    return row?.repository ?? null;
  }

  private stillAuthorized(service: ServiceRow, repository: string, marker: string | null, expected: ConnectionMatch): boolean {
    const currentMarker = this.markerFor(service.id);
    if (marker !== currentMarker || (currentMarker !== null && !sameRepository(currentMarker, repository))) return false;
    const current = this.connectionFor(service, repository);
    return Boolean(current && current.previewHeadSha === expected.previewHeadSha && sameConnection(current.connection, expected.connection));
  }

  private connectionFor(service: ServiceRow, repository: string): ConnectionMatch | null {
    const direct = this.store.db.prepare(`SELECT installation_id, repository_id, repository, branch FROM github_connections WHERE service_id = ? AND installation_id IS NOT NULL AND repository = ? COLLATE NOCASE LIMIT 1`).get(service.id, repository) as Record<string, unknown> | undefined;
    if (direct) {
      const connection = mapConnection(direct);
      return connection ? { connection } : null;
    }
    const preview = this.store.db.prepare(`
      SELECT connection.installation_id, connection.repository_id, connection.repository, connection.branch, preview.head_sha
      FROM github_previews preview
      JOIN github_connections connection ON connection.id = preview.connection_id AND connection.installation_id IS NOT NULL
      JOIN services origin ON origin.id = connection.service_id
      JOIN environments environment ON environment.id = ?
      WHERE preview.environment_id = ? AND preview.closed_at IS NULL
        AND origin.environment_id = environment.source_environment_id AND origin.name = ?
        AND connection.repository = ? COLLATE NOCASE LIMIT 1
    `).get(service.environmentId, service.environmentId, service.name, repository) as Record<string, unknown> | undefined;
    const connection = mapConnection(preview);
    const headSha = preview?.head_sha;
    if (!connection || typeof headSha !== "string" || !fullSha.test(headSha)) return null;
    return { connection, previewHeadSha: headSha.toLowerCase() };
  }

  private previewSha(ref: string | undefined, expected: string): string {
    if (!ref || !fullSha.test(ref) || ref.toLowerCase() !== expected)
      throw new Error("GitHub App preview source does not match its signed commit");
    return expected;
  }

  private async writeArchive(archive: Buffer): Promise<GitHubArchiveReference> {
    const id = randomUUID();
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    const path = join(this.directory, `${id}.tar.gz`);
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      handle = await open(path, "wx", 0o600);
      await handle.writeFile(archive); await handle.sync(); await handle.close(); handle = null;
      return { id, sha256: createHash("sha256").update(archive).digest("hex") };
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
      await rm(path, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

function mapConnection(row: Record<string, unknown> | undefined): AppConnection | null {
  const installationId = row?.installation_id, repositoryId = row?.repository_id, repository = row?.repository, branch = row?.branch;
  if (!Number.isSafeInteger(installationId) || (installationId as number) < 1 || !Number.isSafeInteger(repositoryId) || (repositoryId as number) < 1 || typeof repository !== "string" || typeof branch !== "string" || !branchName.test(branch) || branch.includes("..") || branch.includes("//")) return null;
  return { installationId: installationId as number, repositoryId: repositoryId as number, repository, branch };
}
function githubRepository(url: string): string | null {
  try { const parsed = new URL(url); const match = parsed.protocol === "https:" && parsed.hostname === "github.com" && !parsed.username && !parsed.password && !parsed.port && !parsed.search && !parsed.hash && /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\.git$/.exec(parsed.pathname); return match ? `${match[1]}/${match[2]}` : null; } catch { return null; }
}
function sameRepository(left: string, right: string): boolean { return left.length === right.length && left.toLowerCase() === right.toLowerCase(); }
function sameConnection(left: AppConnection, right: AppConnection): boolean {
  return left.installationId === right.installationId && left.repositoryId === right.repositoryId && left.branch === right.branch && sameRepository(left.repository, right.repository);
}
function isArchiveId(value: string): boolean { return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value); }
