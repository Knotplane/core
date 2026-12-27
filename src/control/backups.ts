import { randomUUID } from "node:crypto";
import type { AgentClient, PostgresBackupResult } from "./agent-client.ts";
import type { ResourceInstance, ResourceStore } from "./resources.ts";
import type { Store } from "./store.ts";

export type BackupKind = "backup" | "restore";
export type BackupStatus = "queued" | "running" | "succeeded" | "failed";
export interface BackupJob {
  id: string;
  kind: BackupKind;
  status: BackupStatus;
  projectId: string;
  environmentId: string;
  resourceId: string;
  resourceName: string;
  createdAt: number;
  completedAt: number | null;
  bytes: number | null;
  checksum: string | null;
  error: string | null;
  backupId: string | null;
  targetEnvironmentId: string | null;
  targetResourceId: string | null;
  targetEnvironmentName: string | null;
  policyId: string | null;
  offsiteCopiedAt: number | null;
  retentionDeletingAt: number | null;
}

const environmentNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,79}$/;
const checksumPattern = /^[a-f0-9]{64}$/;
const maxBackupBytes = 512 * 1024 * 1024 + 4096;

/** Durable, local-only recovery jobs. No archive bytes are ever exposed via HTTP. */
export class Backups {
  private active = false;
  private readonly store: Store;
  private readonly resources: ResourceStore;
  private readonly agent: AgentClient;
  constructor(
    store: Store,
    resources: ResourceStore,
    agent: AgentClient,
  ) {
    this.store = store;
    this.resources = resources;
    this.agent = agent;
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS backups (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('backup','restore')),
        status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed')),
        project_id TEXT NOT NULL REFERENCES projects(id),
        environment_id TEXT NOT NULL REFERENCES environments(id),
        resource_id TEXT NOT NULL REFERENCES resources(id),
        resource_name TEXT NOT NULL,
        source_protected INTEGER,
        backup_id TEXT REFERENCES backups(id),
        target_environment_id TEXT REFERENCES environments(id),
        target_resource_id TEXT REFERENCES resources(id),
        target_environment_name TEXT,
        bytes INTEGER,
        checksum TEXT,
        error TEXT,
        request_key TEXT UNIQUE,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS backups_ready ON backups(status, created_at);
    `);
    this.ensureColumn("backups", "source_protected", "INTEGER");
    this.ensureColumn("backups", "policy_id", "TEXT");
    this.ensureColumn("backups", "offsite_copied_at", "INTEGER");
    this.ensureColumn("backups", "retention_deleting_at", "INTEGER");
  }

  create(resourceId: string, requestKey?: string, policyId?: string): BackupJob {
    const existing = this.byRequestKey(requestKey, { kind: "backup", resourceId });
    if (existing) return existing;
    const source = this.postgresSource(resourceId);
    const sourceEnvironment = this.store.environment(source.environmentId);
    if (!sourceEnvironment) throw new Error("PostgreSQL backup source is unavailable");
    const id = randomUUID();
    const now = Date.now();
    this.store.db.prepare(`INSERT INTO backups(id,kind,status,project_id,environment_id,resource_id,resource_name,source_protected,backup_id,target_environment_id,target_resource_id,target_environment_name,bytes,checksum,error,request_key,created_at,completed_at,policy_id,offsite_copied_at)
      VALUES (?, 'backup', 'queued', ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL, ?, NULL)`)
      .run(id, source.projectId, source.environmentId, source.id, source.name, sourceEnvironment.protected ? 1 : 0, requestKey ?? null, now, policyId ?? null);
    this.audit("backup.queued", id, source.id);
    return this.get(id)!;
  }

  restore(backupId: string, environmentName: string, requestKey?: string): BackupJob {
    const existing = this.byRequestKey(requestKey, { kind: "restore", backupId, environmentName: environmentName.trim() });
    if (existing) return existing;
    if (!environmentNamePattern.test(environmentName) || /^(production|prod)$/i.test(environmentName.trim()))
      throw new Error("Restore environment name is invalid");
    const backup = this.get(backupId);
    if (!backup || backup.kind !== "backup" || backup.status !== "succeeded" || !backup.checksum || backup.retentionDeletingAt !== null)
      throw new Error("Backup is unavailable for restore");
    const sourceEnvironment = this.store.environment(backup.environmentId);
    if (sourceEnvironment && sourceEnvironment.projectId !== backup.projectId)
      throw new Error("Backup is unavailable for restore");
    if (this.store.state().environments.some((environment) => environment.projectId === backup.projectId && environment.name.toLowerCase() === environmentName.trim().toLowerCase()))
      throw new Error("Restore environment name already exists");
    let targetEnvironment;
    let target;
    const id = randomUUID();
    const now = Date.now();
    this.store.db.exec("SAVEPOINT knotplane_backup_restore");
    try {
      targetEnvironment = this.store.createEnvironment(backup.projectId, environmentName.trim(), {
        protected: this.restoreProtection(backup.id, sourceEnvironment?.protected),
      });
      target = this.resources.createResource(targetEnvironment.id, backup.resourceName, "postgresql");
      this.resources.setRestorePending(target.resourceId, true);
      this.store.db.prepare(`INSERT INTO backups(id,kind,status,project_id,environment_id,resource_id,resource_name,source_protected,backup_id,target_environment_id,target_resource_id,target_environment_name,bytes,checksum,error,request_key,created_at,completed_at)
        VALUES (?, 'restore', 'queued', ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, NULL)`)
        .run(id, backup.projectId, backup.environmentId, backup.resourceId, backup.resourceName, backup.id,
          targetEnvironment.id, target.resourceId, targetEnvironment.name, backup.checksum, requestKey ?? null, now);
      this.store.db.exec("RELEASE SAVEPOINT knotplane_backup_restore");
    } catch (error) {
      this.store.db.exec("ROLLBACK TO SAVEPOINT knotplane_backup_restore; RELEASE SAVEPOINT knotplane_backup_restore");
      throw error;
    }
    this.audit("backup.restore_queued", id, backup.id);
    return this.get(id)!;
  }

  /**
   * Restores a completed PostgreSQL archive into a resource that was created
   * for an isolated preview. The target remains restore-pending until the
   * Agent has verified the archive, so callers never receive an empty branch.
   */
  restoreInto(backupId: string, targetResourceId: string, requestKey?: string): BackupJob {
    const existing = this.byRequestKey(requestKey, { kind: "restore", backupId, targetResourceId });
    if (existing) return existing;
    const backup = this.get(backupId);
    if (!backup || backup.kind !== "backup" || backup.status !== "succeeded" || !backup.checksum || backup.retentionDeletingAt !== null)
      throw new Error("Backup is unavailable for restore");
    const target = this.resources.resourceInstance(targetResourceId);
    const targetEnvironment = target ? this.store.environment(target.environmentId) : null;
    if (!target || target.type !== "postgresql" || !targetEnvironment || !targetEnvironment.preview || targetEnvironment.closedAt)
      throw new Error("Preview restore target is unavailable");
    if (target.projectId !== backup.projectId) throw new Error("Backup is unavailable for restore");
    const id = randomUUID();
    const now = Date.now();
    this.store.db.exec("SAVEPOINT knotplane_backup_restore_into");
    try {
      this.resources.setRestorePending(target.id, true);
      this.store.db.prepare(`INSERT INTO backups(id,kind,status,project_id,environment_id,resource_id,resource_name,source_protected,backup_id,target_environment_id,target_resource_id,target_environment_name,bytes,checksum,error,request_key,created_at,completed_at)
        VALUES (?, 'restore', 'queued', ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, NULL)`)
        .run(id, backup.projectId, backup.environmentId, backup.resourceId, backup.resourceName, backup.id,
          targetEnvironment.id, target.id, targetEnvironment.name, backup.checksum, requestKey ?? null, now);
      this.store.db.exec("RELEASE SAVEPOINT knotplane_backup_restore_into");
    } catch (error) {
      this.store.db.exec("ROLLBACK TO SAVEPOINT knotplane_backup_restore_into; RELEASE SAVEPOINT knotplane_backup_restore_into");
      throw error;
    }
    this.audit("backup.preview_restore_queued", id, target.id);
    return this.get(id)!;
  }

  get(id: string): BackupJob | null {
    const row = this.store.db.prepare("SELECT * FROM backups WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.map(row) : null;
  }

  list(): BackupJob[] {
    return (this.store.db.prepare("SELECT * FROM backups ORDER BY created_at DESC").all() as Array<Record<string, unknown>>).map((row) => this.map(row));
  }

  policyBackups(policyId: string): BackupJob[] {
    return (this.store.db.prepare("SELECT * FROM backups WHERE policy_id = ? AND kind = 'backup' ORDER BY completed_at DESC, created_at DESC").all(policyId) as Array<Record<string, unknown>>).map((row) => this.map(row));
  }

  markOffsiteCopied(id: string): void {
    this.store.db.prepare("UPDATE backups SET offsite_copied_at = ? WHERE id = ? AND kind = 'backup' AND status = 'succeeded'").run(Date.now(), id);
  }

  /** Atomically blocks new restore intents before any archive bytes are removed. */
  reservePolicyBackupDeletion(id: string, policyId: string): boolean {
    const result = this.store.db.prepare(`UPDATE backups SET retention_deleting_at = ? WHERE id = ? AND policy_id = ?
      AND kind = 'backup' AND status = 'succeeded' AND retention_deleting_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM backups child WHERE child.backup_id = backups.id)`).run(Date.now(), id, policyId);
    return result.changes === 1;
  }

  releasePolicyBackupDeletion(id: string, policyId: string): void {
    this.store.db.prepare("UPDATE backups SET retention_deleting_at = NULL WHERE id = ? AND policy_id = ?").run(id, policyId);
  }

  /** Only a reserved, policy-owned, unused snapshot may be forgotten after the Agent deleted bytes. */
  forgetPolicyBackup(id: string, policyId: string): boolean {
    const result = this.store.db.prepare(`DELETE FROM backups WHERE id = ? AND policy_id = ? AND kind = 'backup' AND status = 'succeeded'
      AND retention_deleting_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM backups child WHERE child.backup_id = backups.id)`).run(id, policyId);
    return result.changes === 1;
  }

  recover(): void {
    const now = Date.now();
    const interrupted = this.store.db.prepare("SELECT id, target_resource_id FROM backups WHERE status = 'running'").all() as Array<{ id: string; target_resource_id: string | null }>;
    for (const item of interrupted) {
      this.fail(item.id, "Backup operation was interrupted and was not retried");
      if (item.target_resource_id) this.resources.failRestore(item.target_resource_id, "Restore did not complete");
      this.audit("backup.interrupted", item.id, null);
    }
    // Queued jobs contain only durable ids and can continue after a clean restart.
    this.store.db.prepare("UPDATE backups SET status = 'queued' WHERE status = 'queued' AND created_at <= ?").run(now);
  }

  async tick(): Promise<void> {
    if (this.active) return;
    this.active = true;
    try {
      const rows = this.store.db.prepare("SELECT * FROM backups WHERE status = 'queued' ORDER BY created_at").all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const job = this.map(row);
        if (job.kind === "restore" && !this.restoreReady(job)) continue;
        if (job.kind === "restore") await this.restoreOne(job);
        else await this.backupOne(job);
        return;
      }
    } finally {
      this.active = false;
    }
  }

  private async backupOne(job: BackupJob): Promise<void> {
    let source: ResourceInstance;
    try { source = this.postgresSource(job.resourceId); }
    catch { this.fail(job.id, "PostgreSQL backup source is unavailable"); return; }
    this.running(job.id);
    try {
      const result = await this.agent.backupPostgres(this.agentInput(source, job.id, source.id));
      this.succeed(job.id, result);
      this.audit("backup.completed", job.id, source.id);
    } catch {
      this.fail(job.id, "PostgreSQL backup failed");
      this.audit("backup.failed", job.id, source.id);
    }
  }

  private async restoreOne(job: BackupJob): Promise<void> {
    if (!job.backupId || !job.targetResourceId || !job.checksum) { this.rejectRestore(job, "Restore job is invalid"); return; }
    const original = this.get(job.backupId);
    if (!original || original.kind !== "backup" || original.status !== "succeeded" || original.checksum !== job.checksum) {
      this.rejectRestore(job, "Backup is unavailable for restore"); return;
    }
    const target = this.resources.resourceInstance(job.targetResourceId);
    if (!target || target.type !== "postgresql" || !target.restorePending) { this.rejectRestore(job, "Restore target is unavailable"); return; }
    if (target.state === "failed") { this.rejectRestore(job, "Restore target failed to start"); return; }
    if (target.state !== "running" || !target.containerId) return;
    this.running(job.id);
    try {
      const result = await this.agent.restorePostgres(this.agentInput(target, job.backupId, job.resourceId, job.checksum));
      this.validateResult(result);
      this.completeRestore(job.id, target.id, result);
      this.audit("backup.restore_completed", job.id, target.id);
    } catch {
      this.resources.failRestore(target.id, "PostgreSQL restore failed");
      this.fail(job.id, "PostgreSQL restore failed");
      this.audit("backup.restore_failed", job.id, target.id);
    }
  }

  private restoreReady(job: BackupJob): boolean {
    if (!job.targetResourceId) return true;
    const target = this.resources.resourceInstance(job.targetResourceId);
    return !target || target.state === "failed" || (target.state === "running" && Boolean(target.containerId));
  }

  /** A restore target must never become a usable empty database after a failed job. */
  private rejectRestore(job: BackupJob, message: string): void {
    if (job.targetResourceId) {
      const target = this.resources.resourceInstance(job.targetResourceId);
      if (target?.restorePending && target.state !== "failed")
        this.resources.failRestore(target.id, "PostgreSQL restore did not complete");
    }
    this.fail(job.id, message);
  }

  private postgresSource(resourceId: string): ResourceInstance {
    const source = this.resources.resourceInstance(resourceId);
    if (!source || source.type !== "postgresql" || source.restorePending || source.state !== "running" || source.desired !== "running" || !source.containerId)
      throw new Error("PostgreSQL backup source is unavailable");
    const environment = this.store.environment(source.environmentId);
    if (!environment || environment.closedAt !== null || (environment.expiresAt !== null && environment.expiresAt <= Date.now()))
      throw new Error("PostgreSQL backup source is unavailable");
    return source;
  }

  private agentInput(resource: ResourceInstance, backupId: string, sourceResourceId: string, checksum?: string) {
    return {
      resource: {
        instanceId: this.store.instanceId(), projectId: resource.projectId, environmentId: resource.environmentId,
        resourceId: resource.id, revisionId: resource.revisionId, type: resource.type, name: resource.name,
        credentials: resource.credentials, desired: resource.desired,
      },
      containerId: resource.containerId!, backupId, sourceResourceId,
      ...(checksum ? { checksum } : {}),
    };
  }

  private running(id: string): void {
    const result = this.store.db.prepare("UPDATE backups SET status = 'running' WHERE id = ? AND status = 'queued'").run(id);
    if (result.changes !== 1) throw new Error("Backup job is no longer queued");
  }
  private succeed(id: string, result: PostgresBackupResult): void {
    this.validateResult(result);
    this.store.db.prepare("UPDATE backups SET status = 'succeeded', bytes = ?, checksum = ?, error = NULL, completed_at = ? WHERE id = ? AND status = 'running'")
      .run(result.bytes, result.checksum, Date.now(), id);
  }
  private fail(id: string, message: string): void {
    this.store.db.prepare("UPDATE backups SET status = 'failed', error = ?, completed_at = ? WHERE id = ? AND status IN ('queued','running')")
      .run(message, Date.now(), id);
  }
  private validateResult(result: PostgresBackupResult): void {
    if (!Number.isSafeInteger(result.bytes) || result.bytes < 1 || result.bytes > maxBackupBytes || !checksumPattern.test(result.checksum))
      throw new Error("Agent returned an invalid backup result");
  }
  private completeRestore(jobId: string, resourceId: string, result: PostgresBackupResult): void {
    this.store.db.exec("SAVEPOINT knotplane_backup_complete");
    try {
      this.resources.setRestorePending(resourceId, false);
      this.succeed(jobId, result);
      this.store.db.exec("RELEASE SAVEPOINT knotplane_backup_complete");
    } catch (error) {
      this.store.db.exec("ROLLBACK TO SAVEPOINT knotplane_backup_complete; RELEASE SAVEPOINT knotplane_backup_complete");
      throw error;
    }
  }
  /** Preserve the snapshot's safety posture; old records fail conservatively. */
  private restoreProtection(backupId: string, currentProtection: boolean | undefined): boolean {
    const row = this.store.db.prepare("SELECT source_protected FROM backups WHERE id = ?").get(backupId) as { source_protected: unknown } | undefined;
    const saved = row?.source_protected === null || row?.source_protected === undefined
      ? null
      : Number(row.source_protected) === 1;
    return saved === true || currentProtection === true || (saved === null && currentProtection === undefined);
  }
  private byRequestKey(key: string | undefined, intent: { kind: BackupKind; resourceId?: string; backupId?: string; environmentName?: string; targetResourceId?: string }): BackupJob | null {
    if (!key) return null;
    if (!/^[A-Za-z0-9._:-]{1,160}$/.test(key)) throw new Error("Idempotency key is invalid");
    const row = this.store.db.prepare("SELECT * FROM backups WHERE request_key = ?").get(key) as Record<string, unknown> | undefined;
    if (!row) return null;
    const job = this.map(row);
    if (job.kind !== intent.kind || (intent.resourceId && job.resourceId !== intent.resourceId) || (intent.backupId && job.backupId !== intent.backupId) || (intent.environmentName && job.targetEnvironmentName !== intent.environmentName) || (intent.targetResourceId && job.targetResourceId !== intent.targetResourceId))
      throw new Error("Idempotency key conflicts with a different backup request");
    return job;
  }
  private audit(action: string, targetId: string, detail: string | null): void {
    this.store.db.prepare("INSERT INTO audit_events(id, actor, action, target_id, detail, created_at) VALUES (?, 'owner', ?, ?, ?, ?)")
      .run(randomUUID(), action, targetId, detail, Date.now());
  }
  private map(row: Record<string, unknown>): BackupJob {
    return {
      id: String(row.id), kind: row.kind as BackupKind, status: row.status as BackupStatus,
      projectId: String(row.project_id), environmentId: String(row.environment_id), resourceId: String(row.resource_id), resourceName: String(row.resource_name),
      createdAt: Number(row.created_at), completedAt: row.completed_at === null ? null : Number(row.completed_at),
      bytes: row.bytes === null ? null : Number(row.bytes), checksum: row.checksum as string | null, error: row.error as string | null,
      backupId: row.backup_id as string | null, targetEnvironmentId: row.target_environment_id as string | null,
      targetResourceId: row.target_resource_id as string | null, targetEnvironmentName: row.target_environment_name as string | null,
      policyId: row.policy_id as string | null, offsiteCopiedAt: row.offsite_copied_at === null || row.offsite_copied_at === undefined ? null : Number(row.offsite_copied_at),
      retentionDeletingAt: row.retention_deleting_at === null || row.retention_deleting_at === undefined ? null : Number(row.retention_deleting_at),
    };
  }
  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((entry) => entry.name === column))
      this.store.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
