import type { Store } from "./store.ts";

const retryBaseMs = 5_000;
const retryMaximumMs = 15 * 60_000;
const validSha = /^[0-9a-f]{40,64}$/;
const validId = /^[0-9a-f-]{36}$/i;
const validRepository = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

type Desired = "in_progress" | "success" | "failure" | "cancelled";
type Conclusion = "success" | "failure" | "cancelled";

export interface GitHubCheckRepository {
  installationId: number;
  repositoryId: number;
  repository: string;
}

export interface GitHubCheckRunInput {
  name: string;
  externalId: string;
  sha: string;
  status: "in_progress" | "completed";
  conclusion?: Conclusion;
  title: string;
  summary: string;
  /** Present only when the preview has a publicly reachable configured domain.
   * Localhost previews are useful on the host, but must never become a broken
   * GitHub link for collaborators. */
  detailsUrl?: string;
}

/** Narrow GitHub App transport. It has no access to previews, Change payloads,
 * logs, or service variables. A concrete adapter mints one repository-scoped
 * Checks token for each attempt. */
export interface GitHubCheckRunClient {
  /** Finds a previous create whose HTTP response may have been lost. */
  find(repository: GitHubCheckRepository, sha: string, externalId: string): Promise<number | null>;
  create(repository: GitHubCheckRepository, input: GitHubCheckRunInput): Promise<number>;
  update(repository: GitHubCheckRepository, checkRunId: number, input: GitHubCheckRunInput): Promise<void>;
}

export interface PreviewCheckInput extends GitHubCheckRepository {
  connectionId: string;
  pullNumber: number;
  sha: string;
  environmentId: string;
  changeId: string;
  serviceName: string;
}

type Row = {
  connection_id: string;
  pull_number: number;
  head_sha: string;
  environment_id: string;
  change_id: string;
  service_name: string;
  installation_id: number;
  repository_id: number;
  repository: string;
  check_run_id: number | null;
  desired: Desired;
  delivered: Desired | null;
  attempts: number;
  next_attempt_at: number;
  last_observed_at: number;
  creation_started_at: number | null;
};

/**
 * Durable, opt-in GitHub Checks delivery for same-repository App previews.
 *
 * Webhooks only enqueue work. The periodic tick reads the current preview,
 * Change, and exact Git revision before publishing a conclusion. Therefore an
 * older PR SHA cannot become successful merely because a newer Change applied.
 */
export class GitHubChecks {
  private readonly store: Store;
  private readonly client: GitHubCheckRunClient | null;
  private ticking = false;

  constructor(store: Store, client: GitHubCheckRunClient | null) {
    this.store = store;
    this.client = client;
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS github_preview_checks (
        connection_id TEXT NOT NULL,
        pull_number INTEGER NOT NULL,
        head_sha TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        change_id TEXT NOT NULL,
        service_name TEXT NOT NULL,
        installation_id INTEGER NOT NULL,
        repository_id INTEGER NOT NULL,
        repository TEXT NOT NULL,
        check_run_id INTEGER,
        desired TEXT NOT NULL CHECK(desired IN ('in_progress','success','failure','cancelled')),
        delivered TEXT CHECK(delivered IN ('in_progress','success','failure','cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        last_observed_at INTEGER NOT NULL DEFAULT 0,
        creation_started_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(connection_id, pull_number, head_sha, change_id)
      );
      CREATE INDEX IF NOT EXISTS github_preview_checks_ready
        ON github_preview_checks(next_attempt_at, updated_at);
    `);
  }

  /** Queues a current App-owned PR revision. This is intentionally a no-op
   * while Checks are disabled, so enabling it is the only new external action. */
  queue(input: PreviewCheckInput): void {
    if (!this.client || !validInput(input)) return;
    const now = Date.now();
    this.store.db.exec("SAVEPOINT github_preview_check_queue");
    try {
      this.store.db.prepare(`UPDATE github_preview_checks
        SET desired = 'cancelled', updated_at = ?
        WHERE connection_id = ? AND pull_number = ? AND change_id <> ?
          AND desired IN ('in_progress')`).run(now, input.connectionId, input.pullNumber, input.changeId);
      this.store.db.prepare(`INSERT INTO github_preview_checks(
        connection_id, pull_number, head_sha, environment_id, change_id, service_name,
        installation_id, repository_id, repository, desired, delivered, attempts,
        next_attempt_at, last_error, creation_started_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_progress', NULL, 0, 0, NULL, NULL, ?, ?)
      ON CONFLICT(connection_id, pull_number, head_sha, change_id) DO UPDATE SET
        environment_id = excluded.environment_id,
        service_name = excluded.service_name,
        installation_id = excluded.installation_id,
        repository_id = excluded.repository_id,
        repository = excluded.repository,
        desired = github_preview_checks.desired,
        updated_at = excluded.updated_at`).run(
        input.connectionId, input.pullNumber, input.sha, input.environmentId, input.changeId, input.serviceName,
        input.installationId, input.repositoryId, input.repository, now, now,
      );
      this.store.db.exec("RELEASE SAVEPOINT github_preview_check_queue");
    } catch (error) {
      this.store.db.exec("ROLLBACK TO SAVEPOINT github_preview_check_queue; RELEASE SAVEPOINT github_preview_check_queue");
      throw error;
    }
  }

  /** Closing a PR never makes its preview look successful. The update still
   * happens through the retrying tick, so a temporary GitHub outage does not
   * affect the preview cleanup itself. */
  close(connectionId: string, pullNumber: number): void {
    if (!this.client || !validId.test(connectionId) || !Number.isSafeInteger(pullNumber) || pullNumber < 1) return;
    this.store.db.prepare(`UPDATE github_preview_checks SET desired = 'cancelled', updated_at = ?
      WHERE connection_id = ? AND pull_number = ? AND desired <> 'cancelled'`)
      .run(Date.now(), connectionId, pullNumber);
  }

  /** Never throws to the control-plane tick. Delivery failures are generic in
   * storage and retried with bounded exponential backoff. */
  async tick(): Promise<void> {
    if (!this.client || this.ticking) return;
    this.ticking = true;
    const now = Date.now();
    try {
      // Active rows are continually observed. Updating last_observed_at gives
      // each row a turn, avoiding starvation when more than 20 previews exist.
      const rows = this.store.db.prepare(`SELECT * FROM github_preview_checks
        WHERE (desired = 'in_progress' OR delivered IS NULL OR delivered <> desired)
          AND next_attempt_at <= ?
        ORDER BY last_observed_at ASC, updated_at ASC LIMIT 20`).all(now) as unknown as Row[];
      for (const row of rows) {
        try { await this.send(row, now); }
        catch { this.retry(row, now); }
      }
    } finally { this.ticking = false; }
  }

  private async send(row: Row, now: number): Promise<void> {
    if (!this.connectionIsCurrent(row)) {
      // An App disconnect or installation replacement revokes authority to
      // write Checks. Mark the local record terminal without contacting the
      // old installation, even to cancel it.
      this.store.db.prepare(`UPDATE github_preview_checks
        SET desired = 'cancelled', delivered = 'cancelled', last_error = NULL, last_observed_at = ?, updated_at = ?
        WHERE connection_id = ? AND pull_number = ? AND head_sha = ? AND change_id = ?`)
        .run(now, now, row.connection_id, row.pull_number, row.head_sha, row.change_id);
      return;
    }
    const desired = this.desired(row);
    if (desired !== row.desired) {
      this.store.db.prepare("UPDATE github_preview_checks SET desired = ?, updated_at = ? WHERE connection_id = ? AND pull_number = ? AND head_sha = ? AND change_id = ?")
        .run(desired, now, row.connection_id, row.pull_number, row.head_sha, row.change_id);
      row.desired = desired;
    }
    if (row.delivered === row.desired) {
      this.observe(row, now);
      return;
    }
    const input = checkInput(row, row.desired, this.store);
    const repository = { installationId: row.installation_id, repositoryId: row.repository_id, repository: row.repository };
    let checkRunId = row.check_run_id;
    let recovered = false;
    if (checkRunId === null) {
      // A POST may have succeeded before a transient response failure. Find
      // the deterministic external ID before a retry to avoid duplicate runs.
      checkRunId = await this.client!.find(repository, row.head_sha, input.externalId);
      recovered = checkRunId !== null;
      if (checkRunId === null) {
        // Once the outbound POST begins, a lost response is indistinguishable
        // from success. Never POST this generation twice. A future find either
        // recovers its run or leaves a generic retry record for the operator.
        if (row.creation_started_at !== null) throw new Error("GitHub check run creation is unresolved");
        const claim = this.store.db.prepare(`UPDATE github_preview_checks SET creation_started_at = ?, updated_at = ?
          WHERE connection_id = ? AND pull_number = ? AND head_sha = ? AND change_id = ?
            AND check_run_id IS NULL AND creation_started_at IS NULL`).run(
          now, now, row.connection_id, row.pull_number, row.head_sha, row.change_id,
        );
        if (Number(claim.changes) !== 1) return;
        try { checkRunId = await this.client!.create(repository, input); }
        catch (error) {
          if (error instanceof Error && (error.message === "GitHub check token was unavailable" || (error as Error & { retryableCheckCreate?: true }).retryableCheckCreate)) {
            this.store.db.prepare(`UPDATE github_preview_checks SET creation_started_at = NULL
              WHERE connection_id = ? AND pull_number = ? AND head_sha = ? AND change_id = ? AND check_run_id IS NULL`)
              .run(row.connection_id, row.pull_number, row.head_sha, row.change_id);
          }
          throw error;
        }
      }
      if (!Number.isSafeInteger(checkRunId) || checkRunId < 1) throw new Error("GitHub check run was invalid");
    }
    if (row.check_run_id !== null || recovered) {
      await this.client!.update(repository, checkRunId, input);
    }
    this.store.db.prepare(`UPDATE github_preview_checks
      SET check_run_id = ?, delivered = ?, attempts = 0, next_attempt_at = 0, last_error = NULL, last_observed_at = ?, updated_at = ?
      WHERE connection_id = ? AND pull_number = ? AND head_sha = ? AND change_id = ?`)
      .run(checkRunId, row.desired, now, now, row.connection_id, row.pull_number, row.head_sha, row.change_id);
  }

  private desired(row: Row): Desired {
    const preview = this.store.db.prepare(`SELECT head_sha, environment_id, preview_change_id, closed_at
      FROM github_previews WHERE connection_id = ? AND pull_number = ?`).get(row.connection_id, row.pull_number) as {
        head_sha: string; environment_id: string; preview_change_id: string | null; closed_at: number | null;
      } | undefined;
    if (!preview || preview.closed_at !== null || preview.head_sha !== row.head_sha || preview.environment_id !== row.environment_id || preview.preview_change_id !== row.change_id)
      return "cancelled";
    const environment = this.store.db.prepare("SELECT closed_at FROM environments WHERE id = ?").get(row.environment_id) as { closed_at: number | null } | undefined;
    if (!environment || environment.closed_at !== null) return "cancelled";
    const change = this.store.db.prepare("SELECT status FROM changes WHERE id = ?").get(row.change_id) as { status: string } | undefined;
    if (!change || change.status === "discarded") return "cancelled";
    if (change.status === "partially_failed") return "failure";
    if (change.status !== "applied") return "in_progress";
    const service = this.store.state().services.find((item) => item.environmentId === row.environment_id && item.name === row.service_name);
    // Completion requires the exact PR revision running in the active preview.
    if (service?.desired === "running" && service.state === "running" && service.git?.ref === row.head_sha) return "success";
    return "in_progress";
  }

  private retry(row: Row, now: number): void {
    const attempts = Math.min(row.attempts + 1, 9);
    const wait = Math.min(retryMaximumMs, retryBaseMs * 2 ** Math.min(attempts - 1, 8));
    this.store.db.prepare(`UPDATE github_preview_checks
      SET attempts = ?, next_attempt_at = ?, last_error = 'GitHub Checks update failed', last_observed_at = ?, updated_at = ?
      WHERE connection_id = ? AND pull_number = ? AND head_sha = ? AND change_id = ?`)
      .run(attempts, now + wait, now, now, row.connection_id, row.pull_number, row.head_sha, row.change_id);
  }

  private observe(row: Row, now: number): void {
    this.store.db.prepare(`UPDATE github_preview_checks SET last_observed_at = ?
      WHERE connection_id = ? AND pull_number = ? AND head_sha = ? AND change_id = ?`)
      .run(now, row.connection_id, row.pull_number, row.head_sha, row.change_id);
  }

  private connectionIsCurrent(row: Row): boolean {
    const current = this.store.db.prepare(`SELECT installation_id, repository_id, repository
      FROM github_connections WHERE id = ?`).get(row.connection_id) as {
        installation_id: number | null; repository_id: number; repository: string;
      } | undefined;
    return Boolean(current && current.installation_id === row.installation_id && current.repository_id === row.repository_id &&
      current.repository.localeCompare(row.repository, undefined, { sensitivity: "accent" }) === 0);
  }
}

function validInput(input: PreviewCheckInput): boolean {
  return validId.test(input.connectionId) && validId.test(input.environmentId) && validId.test(input.changeId) &&
    Number.isSafeInteger(input.pullNumber) && input.pullNumber > 0 && validSha.test(input.sha) &&
    Number.isSafeInteger(input.installationId) && input.installationId > 0 &&
    Number.isSafeInteger(input.repositoryId) && input.repositoryId > 0 && validRepository.test(input.repository) &&
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(input.serviceName);
}

function checkInput(row: Row, desired: Desired, store: Store): GitHubCheckRunInput {
  const name = `Knotplane Preview / ${row.service_name}`;
  const externalId = `knotplane:preview:${row.connection_id}:${row.pull_number}:${row.head_sha}:${row.change_id}`;
  const detailsUrl = previewDetailsUrl(row, store);
  const link = detailsUrl ? { detailsUrl } : {};
  if (desired === "in_progress") return { name, externalId, sha: row.head_sha, status: "in_progress", title: "Preview is deploying", summary: "Knotplane is preparing this same-repository preview.", ...link };
  if (desired === "success") return { name, externalId, sha: row.head_sha, status: "completed", conclusion: "success", title: "Preview is ready", summary: "Knotplane confirmed the current preview revision is running.", ...link };
  if (desired === "failure") return { name, externalId, sha: row.head_sha, status: "completed", conclusion: "failure", title: "Preview deployment failed", summary: "Knotplane could not apply this preview revision.", ...link };
  return { name, externalId, sha: row.head_sha, status: "completed", conclusion: "cancelled", title: "Preview was superseded", summary: "Knotplane closed this preview or received a newer revision.", ...link };
}

function previewDetailsUrl(row: Row, store: Store): string | undefined {
  const service = store.state().services.find((item) => item.environmentId === row.environment_id && item.name === row.service_name);
  const hostname = service?.domains.find((domain) => isPublicHostname(domain));
  return hostname ? `https://${hostname}` : undefined;
}

function isPublicHostname(value: string): boolean {
  if (value.length > 253 || value.endsWith(".localhost")) return false;
  try {
    const url = new URL(`https://${value}`);
    return url.hostname === value && url.protocol === "https:";
  } catch {
    return false;
  }
}
