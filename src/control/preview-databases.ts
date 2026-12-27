import { randomUUID } from "node:crypto";
import type { AgentClient } from "./agent-client.ts";
import type { Backups } from "./backups.ts";
import type { ResourceStore } from "./resources.ts";
import type { Store } from "./store.ts";

export type PreviewDatabaseBranchState = "waiting_for_template" | "snapshotting" | "restoring" | "ready" | "failed" | "closed";

export interface PreviewDatabaseTemplate {
  sourceResourceId: string;
  templateResourceId: string;
  projectId: string;
  createdAt: number;
  updatedAt: number;
}

export interface PreviewDatabaseBranch {
  id: string;
  sourceResourceId: string;
  templateResourceId: string;
  previewResourceId: string;
  previewEnvironmentId: string;
  snapshotBackupId: string | null;
  restoreBackupId: string | null;
  state: PreviewDatabaseBranchState;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * Copies only an operator-designated sanitized PostgreSQL template into a PR
 * preview. The source production database is never a backup source for this
 * workflow. Branches use the same encrypted archive transport as recovery.
 */
export class PreviewDatabases {
  private active = false;
  private readonly store: Store;
  private readonly resources: ResourceStore;
  private readonly backups: Backups;
  private readonly agent: AgentClient;
  constructor(
    store: Store,
    resources: ResourceStore,
    backups: Backups,
    agent: AgentClient,
  ) {
    this.store = store;
    this.resources = resources;
    this.backups = backups;
    this.agent = agent;
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS preview_database_templates (
        source_resource_id TEXT PRIMARY KEY REFERENCES resources(id),
        template_resource_id TEXT NOT NULL REFERENCES resources(id),
        project_id TEXT NOT NULL REFERENCES projects(id),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS preview_database_branches (
        id TEXT PRIMARY KEY,
        source_resource_id TEXT NOT NULL REFERENCES resources(id),
        template_resource_id TEXT NOT NULL REFERENCES resources(id),
        preview_resource_id TEXT NOT NULL UNIQUE REFERENCES resources(id),
        preview_environment_id TEXT NOT NULL REFERENCES environments(id),
        snapshot_backup_id TEXT REFERENCES backups(id),
        restore_backup_id TEXT REFERENCES backups(id),
        state TEXT NOT NULL CHECK(state IN ('waiting_for_template','snapshotting','restoring','ready','failed','closed')),
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS preview_database_branches_environment ON preview_database_branches(preview_environment_id, state);
    `);
  }

  listTemplates(projectId?: string): PreviewDatabaseTemplate[] {
    const rows = this.store.db.prepare(`SELECT * FROM preview_database_templates${projectId ? " WHERE project_id = ?" : ""} ORDER BY created_at DESC`)
      .all(...(projectId ? [projectId] : [])) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapTemplate(row));
  }

  listBranches(environmentId?: string): PreviewDatabaseBranch[] {
    const rows = this.store.db.prepare(`SELECT * FROM preview_database_branches${environmentId ? " WHERE preview_environment_id = ?" : ""} ORDER BY created_at DESC`)
      .all(...(environmentId ? [environmentId] : [])) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapBranch(row));
  }

  configure(sourceResourceId: string, templateResourceId: string): PreviewDatabaseTemplate {
    const source = this.resources.resourceRuntime(sourceResourceId);
    const template = this.resources.resourceRuntime(templateResourceId);
    if (!source || !template || source.type !== "postgresql" || template.type !== "postgresql")
      throw new Error("Preview database templates must be PostgreSQL resources");
    if (source.id === template.id || source.projectId !== template.projectId)
      throw new Error("Preview database template must belong to the same project");
    const templateEnvironment = this.store.environment(template.environmentId);
    if (!templateEnvironment || templateEnvironment.preview || templateEnvironment.protected || templateEnvironment.closedAt)
      throw new Error("Preview database template must be an active non-production environment");
    const now = Date.now();
    this.store.db.prepare(`INSERT INTO preview_database_templates(source_resource_id,template_resource_id,project_id,created_at,updated_at)
      VALUES(?,?,?,?,?) ON CONFLICT(source_resource_id) DO UPDATE SET template_resource_id=excluded.template_resource_id,project_id=excluded.project_id,updated_at=excluded.updated_at`)
      .run(source.id, template.id, source.projectId, now, now);
    this.audit("preview_database.template_configured", source.id, template.id);
    return this.listTemplates(source.projectId).find((item) => item.sourceResourceId === source.id)!;
  }

  removeTemplate(sourceResourceId: string): boolean {
    const active = this.store.db.prepare("SELECT 1 FROM preview_database_branches WHERE source_resource_id = ? AND state NOT IN ('ready','failed','closed') LIMIT 1")
      .get(sourceResourceId);
    if (active) throw new Error("Preview database template has an active branch");
    const result = this.store.db.prepare("DELETE FROM preview_database_templates WHERE source_resource_id = ?").run(sourceResourceId);
    if (result.changes) this.audit("preview_database.template_removed", sourceResourceId, null);
    return result.changes === 1;
  }

  /** Called synchronously by Changes while a preview resource is created. */
  prepareResource(_changeId: string, environmentId: string, name: string, resourceId: string): void {
    const preview = this.store.environment(environmentId);
    if (!preview?.preview || !preview.sourceEnvironmentId || preview.closedAt) return;
    const target = this.resources.resourceRuntime(resourceId);
    if (!target || target.type !== "postgresql" || target.name !== name) return;
    const source = this.store.db.prepare("SELECT id FROM resources WHERE environment_id = ? AND name = ? AND type = 'postgresql'")
      .get(preview.sourceEnvironmentId, name) as { id: string } | undefined;
    if (!source) return;
    const template = this.store.db.prepare("SELECT * FROM preview_database_templates WHERE source_resource_id = ?")
      .get(source.id) as Record<string, unknown> | undefined;
    if (!template) return;
    const now = Date.now();
    this.resources.setRestorePending(target.id, true);
    this.store.db.prepare(`INSERT INTO preview_database_branches(id,source_resource_id,template_resource_id,preview_resource_id,preview_environment_id,snapshot_backup_id,restore_backup_id,state,error,created_at,updated_at)
      VALUES(?,?,?,?,?,NULL,NULL,'waiting_for_template',NULL,?,?)`)
      .run(randomUUID(), source.id, String(template.template_resource_id), target.id, preview.id, now, now);
    this.audit("preview_database.branch_queued", target.id, String(template.template_resource_id));
  }

  async tick(): Promise<void> {
    if (this.active) return;
    this.active = true;
    try {
      for (const branch of this.listBranches()) {
        const environment = this.store.environment(branch.previewEnvironmentId);
        if (!environment || environment.closedAt || (environment.expiresAt !== null && environment.expiresAt <= Date.now())) {
          if (branch.state !== "closed") this.update(branch.id, "closed", null);
          await this.cleanupClosedBranch(branch);
          continue;
        }
        if (branch.state === "waiting_for_template") {
          const snapshot = this.backups.create(branch.templateResourceId, `preview-db:${branch.id}:snapshot`);
          this.update(branch.id, "snapshotting", null, { snapshotBackupId: snapshot.id });
          return;
        }
        if (branch.state === "snapshotting") {
          const snapshot = branch.snapshotBackupId ? this.backups.get(branch.snapshotBackupId) : null;
          if (!snapshot) { this.fail(branch, "Sanitized template snapshot is unavailable"); continue; }
          if (snapshot.status === "failed") { this.fail(branch, "Sanitized template snapshot failed"); continue; }
          if (snapshot.status !== "succeeded") continue;
          const restore = this.backups.restoreInto(snapshot.id, branch.previewResourceId, `preview-db:${branch.id}:restore`);
          this.update(branch.id, "restoring", null, { restoreBackupId: restore.id });
          return;
        }
        if (branch.state === "restoring") {
          const restore = branch.restoreBackupId ? this.backups.get(branch.restoreBackupId) : null;
          if (!restore) { this.fail(branch, "Preview database restore is unavailable"); continue; }
          if (restore.status === "failed") { this.fail(branch, "Preview database restore failed"); continue; }
          if (restore.status === "succeeded") {
            this.update(branch.id, "ready", null);
            this.audit("preview_database.branch_ready", branch.previewResourceId, branch.id);
          }
        }
      }
    } finally {
      this.active = false;
    }
  }

  private fail(branch: PreviewDatabaseBranch, message: string): void {
    this.resources.failRestore(branch.previewResourceId, message);
    this.update(branch.id, "failed", message);
    this.audit("preview_database.branch_failed", branch.previewResourceId, branch.id);
  }

  /**
   * Closing a preview is asynchronous. Wait for its stop operation, then let
   * the Agent remove only this resource's label-verified containers and named
   * volume. Every failure leaves the branch row in place for a safe retry.
   */
  private async cleanupClosedBranch(branch: PreviewDatabaseBranch): Promise<void> {
    this.cancelActiveBranchJobs(branch);
    const target = this.resources.resourceInstance(branch.previewResourceId);
    if (!target) {
      this.removeClosedBranchMetadata(branch);
      return;
    }
    if (target.desired !== "stopped" || target.state !== "stopped" || this.resources.hasInFlightOperation(target.id)) return;
    try {
      await this.agent.deleteResource({
        instanceId: this.store.instanceId(), projectId: target.projectId, environmentId: target.environmentId,
        resourceId: target.id, revisionId: target.revisionId, name: target.name, type: target.type,
        credentials: target.credentials, desired: target.desired, pitrEnabled: target.pitrEnabled, poolEnabled: target.poolEnabled,
      });
      if (branch.snapshotBackupId) await this.agent.deletePostgresBackup(branch.snapshotBackupId);
      this.removeClosedBranchMetadata(branch);
      this.audit("preview_database.branch_cleaned", branch.previewResourceId, branch.id);
    } catch {
      this.update(branch.id, "closed", "Preview database cleanup will retry");
    }
  }

  private cancelActiveBranchJobs(branch: PreviewDatabaseBranch): void {
    for (const id of [branch.snapshotBackupId, branch.restoreBackupId]) {
      if (!id) continue;
      this.store.db.prepare("UPDATE backups SET status = 'failed', error = 'Preview branch closed', completed_at = ? WHERE id = ? AND status IN ('queued','running')")
        .run(Date.now(), id);
    }
  }

  private removeClosedBranchMetadata(branch: PreviewDatabaseBranch): void {
    this.store.db.exec("SAVEPOINT knotplane_preview_branch_cleanup");
    try {
      this.store.db.prepare("DELETE FROM preview_database_branches WHERE id = ?").run(branch.id);
      if (branch.restoreBackupId) this.store.db.prepare("DELETE FROM backups WHERE id = ?").run(branch.restoreBackupId);
      if (branch.snapshotBackupId) this.store.db.prepare("DELETE FROM backups WHERE id = ?").run(branch.snapshotBackupId);
      this.resources.removeClosedPreviewResource(branch.previewResourceId);
      this.store.db.exec("RELEASE SAVEPOINT knotplane_preview_branch_cleanup");
    } catch (error) {
      this.store.db.exec("ROLLBACK TO SAVEPOINT knotplane_preview_branch_cleanup; RELEASE SAVEPOINT knotplane_preview_branch_cleanup");
      throw error;
    }
  }

  private update(id: string, state: PreviewDatabaseBranchState, error: string | null, extra: { snapshotBackupId?: string; restoreBackupId?: string } = {}): void {
    this.store.db.prepare(`UPDATE preview_database_branches SET state=?,error=?,snapshot_backup_id=COALESCE(?,snapshot_backup_id),restore_backup_id=COALESCE(?,restore_backup_id),updated_at=? WHERE id=?`)
      .run(state, error, extra.snapshotBackupId ?? null, extra.restoreBackupId ?? null, Date.now(), id);
  }

  private mapTemplate(row: Record<string, unknown>): PreviewDatabaseTemplate {
    return { sourceResourceId: String(row.source_resource_id), templateResourceId: String(row.template_resource_id), projectId: String(row.project_id), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
  }

  private mapBranch(row: Record<string, unknown>): PreviewDatabaseBranch {
    return {
      id: String(row.id), sourceResourceId: String(row.source_resource_id), templateResourceId: String(row.template_resource_id),
      previewResourceId: String(row.preview_resource_id), previewEnvironmentId: String(row.preview_environment_id),
      snapshotBackupId: row.snapshot_backup_id as string | null, restoreBackupId: row.restore_backup_id as string | null,
      state: row.state as PreviewDatabaseBranchState, error: row.error as string | null,
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
    };
  }

  private audit(action: string, targetId: string, detail: string | null): void {
    this.store.db.prepare("INSERT INTO audit_events(id, actor, action, target_id, detail, created_at) VALUES (?, 'owner', ?, ?, ?, ?)")
      .run(randomUUID(), action, targetId, detail, Date.now());
  }
}
