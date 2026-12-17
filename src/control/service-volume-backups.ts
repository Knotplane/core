import { randomUUID } from "node:crypto";
import type { AgentClient } from "./agent-client.ts";
import type { ServiceSummary } from "./types.ts";
import type { Store } from "./store.ts";

export type ServiceVolumeBackupKind = "backup" | "restore";
export type ServiceVolumeBackupStatus = "queued" | "running" | "succeeded" | "failed";
export interface ServiceVolumeBackupJob {
  id: string;
  kind: ServiceVolumeBackupKind;
  status: ServiceVolumeBackupStatus;
  projectId: string;
  instanceId: string;
  environmentId: string;
  serviceId: string;
  volumeName: string;
  mountPath: string;
  backupId: string | null;
  targetEnvironmentId: string | null;
  targetServiceId: string | null;
  targetVolumeName: string | null;
  targetMountPath: string | null;
  bytes: number | null;
  checksum: string | null;
  error: string | null;
  policyId: string | null;
  retentionDeletingAt: number | null;
  offsiteCopiedAt: number | null;
  offsiteError: string | null;
  createdAt: number;
  completedAt: number | null;
}
export interface ServiceVolumeBackupPolicy {
  id: string;
  projectId: string;
  environmentId: string;
  serviceId: string;
  volumeName: string;
  intervalMinutes: number;
  retainCount: number;
  nextAttemptAt: number;
  lastSkipReason: string | null;
  lastRunAt: number | null;
  createdAt: number;
  updatedAt: number;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const volumeNamePattern = /^[a-z][a-z0-9-]{0,62}$/;
const checksumPattern = /^[a-f0-9]{64}$/;
const maximumBackupBytes = 512 * 1024 * 1024 + 4096;
const minute = 60_000;

/**
 * Durable metadata for backups of service-owned named Docker Volumes. Archive
 * bytes remain exclusively in the Agent's protected backup directory.
 */
export class ServiceVolumeBackups {
  private active = false;
  private readonly store: Store;
  private readonly agent: AgentClient;
  constructor(store: Store, agent: AgentClient) {
    this.store = store;
    this.agent = agent;
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS service_volume_backup_jobs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('backup','restore')),
        status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed')),
        project_id TEXT NOT NULL REFERENCES projects(id),
        instance_id TEXT NOT NULL,
        environment_id TEXT NOT NULL REFERENCES environments(id),
        service_id TEXT NOT NULL REFERENCES services(id),
        volume_name TEXT NOT NULL,
        mount_path TEXT NOT NULL,
        backup_id TEXT,
        target_environment_id TEXT REFERENCES environments(id),
        target_service_id TEXT REFERENCES services(id),
        target_volume_name TEXT,
        target_mount_path TEXT,
        bytes INTEGER,
        checksum TEXT,
        error TEXT,
        policy_id TEXT,
        offsite_copied_at INTEGER,
        offsite_error TEXT,
        retention_deleting_at INTEGER,
        request_key TEXT UNIQUE,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS service_volume_backup_jobs_ready ON service_volume_backup_jobs(status, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS service_volume_backup_active_source
        ON service_volume_backup_jobs(service_id, volume_name)
        WHERE kind = 'backup' AND status IN ('queued','running');
      CREATE UNIQUE INDEX IF NOT EXISTS service_volume_backup_active_target
        ON service_volume_backup_jobs(target_service_id, target_volume_name)
        WHERE kind = 'restore' AND status IN ('queued','running');
      CREATE TABLE IF NOT EXISTS service_volume_backup_policies (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        environment_id TEXT NOT NULL REFERENCES environments(id),
        service_id TEXT NOT NULL REFERENCES services(id),
        volume_name TEXT NOT NULL,
        interval_minutes INTEGER NOT NULL,
        retain_count INTEGER NOT NULL,
        next_attempt_at INTEGER NOT NULL,
        last_skip_reason TEXT,
        last_run_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(service_id, volume_name)
      );
      CREATE INDEX IF NOT EXISTS service_volume_backup_policies_due ON service_volume_backup_policies(next_attempt_at);
    `);
    this.ensureColumn("service_volume_backup_jobs", "offsite_copied_at", "INTEGER");
    this.ensureColumn("service_volume_backup_jobs", "offsite_error", "TEXT");
    this.ensureColumn("service_volume_backup_jobs", "instance_id", "TEXT");
  }

  create(serviceId: string, volumeName: string, requestKey?: string, policyId?: string): ServiceVolumeBackupJob {
    const existing = this.byRequestKey(requestKey, { kind: "backup", serviceId, volumeName });
    if (existing) return existing;
    const source = this.source(serviceId, volumeName, false);
    if (source.state !== "stopped" || source.desired !== "stopped" || !source.containerId)
      throw new Error("Service volume backup source must be stopped");
    const now = Date.now();
    const id = randomUUID();
    try {
      this.store.db.prepare(`INSERT INTO service_volume_backup_jobs(
        id,kind,status,project_id,instance_id,environment_id,service_id,volume_name,mount_path,backup_id,target_environment_id,target_service_id,target_volume_name,target_mount_path,bytes,checksum,error,policy_id,retention_deleting_at,request_key,created_at,completed_at
      ) VALUES (?, 'backup', 'queued', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, NULL, ?, ?, NULL)`)
        .run(id, this.store.environment(source.environmentId)!.projectId, this.store.instanceId(), source.environmentId, source.id, volumeName, source.volume.mountPath, id, policyId ?? null, requestKey ?? null, now);
    } catch (error) {
      if ((error as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") throw new Error("A backup for this service volume is already in progress");
      throw error;
    }
    this.audit("service_volume_backup.queued", id, `${serviceId}:${volumeName}`);
    return this.get(id)!;
  }

  restore(backupId: string, targetServiceId: string, targetVolumeName: string, requestKey?: string): ServiceVolumeBackupJob {
    const existing = this.byRequestKey(requestKey, { kind: "restore", backupId, targetServiceId, targetVolumeName });
    if (existing) return existing;
    const backup = this.get(backupId);
    if (!backup || backup.kind !== "backup" || backup.status !== "succeeded" || !backup.backupId || !backup.checksum || backup.retentionDeletingAt !== null)
      throw new Error("Service volume backup is unavailable for restore");
    const target = this.source(targetServiceId, targetVolumeName, true);
    const targetEnvironment = this.store.environment(target.environmentId);
    if (!targetEnvironment || backup.projectId !== targetEnvironment.projectId || targetEnvironment.id === backup.environmentId)
      throw new Error("Service volume restore requires a different environment in the same project");
    if (targetEnvironment.protected || targetEnvironment.closedAt !== null || (targetEnvironment.expiresAt !== null && targetEnvironment.expiresAt <= Date.now()))
      throw new Error("Service volume restore target must be a non-protected active environment");
    if (target.volume.readOnly || target.desired !== "stopped") throw new Error("Service volume restore target must be a stopped writable volume");
    const now = Date.now();
    const id = randomUUID();
    try {
      this.store.db.prepare(`INSERT INTO service_volume_backup_jobs(
        id,kind,status,project_id,instance_id,environment_id,service_id,volume_name,mount_path,backup_id,target_environment_id,target_service_id,target_volume_name,target_mount_path,bytes,checksum,error,policy_id,retention_deleting_at,request_key,created_at,completed_at
      ) VALUES (?, 'restore', 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, ?, ?, NULL)`)
        .run(id, backup.projectId, backup.instanceId, backup.environmentId, backup.serviceId, backup.volumeName, backup.mountPath, backup.id, target.environmentId, target.id, targetVolumeName, target.volume.mountPath, backup.checksum, requestKey ?? null, now);
    } catch (error) {
      if ((error as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") throw new Error("A restore for this target service volume is already in progress");
      throw error;
    }
    this.audit("service_volume_backup.restore_queued", id, backup.id);
    return this.get(id)!;
  }

  createPolicy(serviceId: string, volumeName: string, intervalMinutes: number, retainCount: number): ServiceVolumeBackupPolicy {
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < 5 || intervalMinutes > 525_600) throw new Error("Backup policy interval must be between 5 minutes and one year");
    if (!Number.isInteger(retainCount) || retainCount < 1 || retainCount > 1000) throw new Error("Backup policy retain count must be between 1 and 1000");
    const source = this.source(serviceId, volumeName, false);
    const now = Date.now();
    const id = randomUUID();
    try {
      this.store.db.prepare(`INSERT INTO service_volume_backup_policies(id,project_id,environment_id,service_id,volume_name,interval_minutes,retain_count,next_attempt_at,last_skip_reason,last_run_at,created_at,updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`)
        .run(id, this.store.environment(source.environmentId)!.projectId, source.environmentId, source.id, volumeName, intervalMinutes, retainCount, now, now, now);
    } catch (error) {
      if ((error as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") throw new Error("A backup policy already exists for this service volume");
      throw error;
    }
    this.audit("service_volume_backup_policy.created", id, `${serviceId}:${volumeName}`);
    return this.policy(id)!;
  }

  deletePolicy(id: string): boolean {
    if (!uuidPattern.test(id)) throw new Error("Backup policy ID is invalid");
    const result = this.store.db.prepare("DELETE FROM service_volume_backup_policies WHERE id = ?").run(id);
    if (result.changes === 1) this.audit("service_volume_backup_policy.deleted", id, null);
    return result.changes === 1;
  }

  /** Deletes only an unused completed archive after its Agent-side checksum check. */
  async delete(id: string): Promise<void> {
    if (!uuidPattern.test(id)) throw new Error("Service volume backup ID is invalid");
    const job = this.get(id);
    if (!job || job.kind !== "backup" || job.status !== "succeeded" || !job.backupId || !job.checksum || job.retentionDeletingAt !== null)
      throw new Error("Service volume backup is unavailable for deletion");
    const reserved = this.store.db.prepare(`UPDATE service_volume_backup_jobs SET retention_deleting_at = ? WHERE id = ?
      AND kind = 'backup' AND status = 'succeeded' AND retention_deleting_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM service_volume_backup_jobs child WHERE child.backup_id = service_volume_backup_jobs.id
        AND child.kind = 'restore' AND child.status IN ('queued','running'))`).run(Date.now(), id);
    if (reserved.changes !== 1) throw new Error("Service volume backup is in use or being deleted");
    try {
      await this.agent.platform("service-volume-backups", "delete", { backupId: job.backupId, checksum: job.checksum, offsiteCopied: job.offsiteCopiedAt !== null });
      const deleted = this.store.db.prepare("DELETE FROM service_volume_backup_jobs WHERE id = ? AND retention_deleting_at IS NOT NULL").run(id);
      if (deleted.changes !== 1) throw new Error("Service volume backup deletion did not complete");
      this.audit("service_volume_backup.deleted", id, `${job.serviceId}:${job.volumeName}`);
    } catch (error) {
      this.store.db.prepare("UPDATE service_volume_backup_jobs SET retention_deleting_at = NULL WHERE id = ?").run(id);
      throw error;
    }
  }

  /** Agent-side cryptographic/tar verification only; it never writes a Volume. */
  async verify(id: string): Promise<{ verified: true; bytes: number; checksum: string }> {
    if (!uuidPattern.test(id)) throw new Error("Service volume backup ID is invalid");
    const job = this.get(id);
    if (!job || job.kind !== "backup" || job.status !== "succeeded" || !job.backupId || !job.checksum || job.retentionDeletingAt !== null)
      throw new Error("Service volume backup is unavailable for verification");
    const result = await this.agent.platform("service-volume-backups", "verify", {
      backupId: job.backupId, checksum: job.checksum, source: this.archivedScope(job),
    });
    const verified = this.result(result);
    if (verified.checksum !== job.checksum) throw new Error("Service volume backup verification checksum did not match");
    this.audit("service_volume_backup.verified", job.id, `${job.serviceId}:${job.volumeName}`);
    return { verified: true, ...verified };
  }

  get(id: string): ServiceVolumeBackupJob | null {
    const row = this.store.db.prepare("SELECT * FROM service_volume_backup_jobs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapJob(row) : null;
  }
  list(serviceId: string): ServiceVolumeBackupJob[] {
    if (!uuidPattern.test(serviceId)) throw new Error("Service ID is invalid");
    return (this.store.db.prepare("SELECT * FROM service_volume_backup_jobs WHERE service_id = ? OR target_service_id = ? ORDER BY created_at DESC").all(serviceId, serviceId) as Array<Record<string, unknown>>).map((row) => this.mapJob(row));
  }
  policies(serviceId: string): ServiceVolumeBackupPolicy[] {
    if (!uuidPattern.test(serviceId)) throw new Error("Service ID is invalid");
    return (this.store.db.prepare("SELECT * FROM service_volume_backup_policies WHERE service_id = ? ORDER BY created_at DESC").all(serviceId) as Array<Record<string, unknown>>).map((row) => this.mapPolicy(row));
  }
  policy(id: string): ServiceVolumeBackupPolicy | null {
    const row = this.store.db.prepare("SELECT * FROM service_volume_backup_policies WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapPolicy(row) : null;
  }

  recover(): void {
    const interrupted = this.store.db.prepare("SELECT id FROM service_volume_backup_jobs WHERE status = 'running'").all() as Array<{ id: string }>;
    for (const job of interrupted) this.fail(job.id, "Service volume backup operation was interrupted and was not retried");
    // A reservation is an in-process deletion guard; no archive deletion is
    // retried after a crash without a fresh checksum check.
    this.store.db.prepare("UPDATE service_volume_backup_jobs SET retention_deleting_at = NULL WHERE retention_deleting_at IS NOT NULL").run();
  }

  async tick(): Promise<void> {
    if (this.active) return;
    this.active = true;
    try {
      await this.tickPolicies();
      const row = this.store.db.prepare("SELECT * FROM service_volume_backup_jobs WHERE status = 'queued' ORDER BY created_at LIMIT 1").get() as Record<string, unknown> | undefined;
      if (row) {
        const job = this.mapJob(row);
        if (job.kind === "backup") await this.backupOne(job);
        else await this.restoreOne(job);
      }
    } finally { this.active = false; }
  }

  private async tickPolicies(): Promise<void> {
    const now = Date.now();
    const policies = this.store.db.prepare("SELECT * FROM service_volume_backup_policies WHERE next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 10").all(now) as Array<Record<string, unknown>>;
    for (const row of policies) {
      const policy = this.mapPolicy(row);
      let source: ServiceSummary & { volume: NonNullable<ServiceSummary["volumes"]>[number] };
      try { source = this.source(policy.serviceId, policy.volumeName, false); }
      catch { this.skipPolicy(policy, "Source service volume is unavailable", now + policy.intervalMinutes * minute); continue; }
      if (source.state !== "stopped" || source.desired !== "stopped" || !source.containerId) {
        this.skipPolicy(policy, "Source service is running; no volume snapshot was taken", now + Math.min(policy.intervalMinutes * minute, 5 * minute));
        continue;
      }
      try {
        this.create(policy.serviceId, policy.volumeName, undefined, policy.id);
        this.store.db.prepare("UPDATE service_volume_backup_policies SET next_attempt_at = ?, last_skip_reason = NULL, last_run_at = ?, updated_at = ? WHERE id = ?")
          .run(now + policy.intervalMinutes * minute, now, now, policy.id);
      } catch (error) {
        this.skipPolicy(policy, error instanceof Error ? error.message.slice(0, 300) : "Snapshot could not be queued", now + Math.min(policy.intervalMinutes * minute, 5 * minute));
      }
    }
  }
  private skipPolicy(policy: ServiceVolumeBackupPolicy, reason: string, nextAttemptAt: number): void {
    this.store.db.prepare("UPDATE service_volume_backup_policies SET next_attempt_at = ?, last_skip_reason = ?, updated_at = ? WHERE id = ?")
      .run(nextAttemptAt, reason, Date.now(), policy.id);
    this.audit("service_volume_backup_policy.skipped", policy.id, reason);
  }
  private async backupOne(job: ServiceVolumeBackupJob): Promise<void> {
    let source: ServiceSummary & { volume: NonNullable<ServiceSummary["volumes"]>[number] };
    try { source = this.source(job.serviceId, job.volumeName, false); }
    catch { this.fail(job.id, "Service volume backup source is unavailable"); return; }
    if (source.state !== "stopped" || source.desired !== "stopped" || !source.containerId) { this.fail(job.id, "Service volume backup source must be stopped"); return; }
    this.running(job.id);
    try {
      const raw = await this.agent.platform("service-volume-backups", "create", {
        backupId: job.backupId!, source: this.agentScope(source, source.volume),
      });
      this.succeed(job.id, raw);
      this.audit("service_volume_backup.completed", job.id, `${job.serviceId}:${job.volumeName}`);
      const mirror = raw && typeof raw === "object" ? raw as { offsiteConfigured?: unknown; offsiteCopied?: unknown; offsiteError?: unknown } : null;
      if (mirror?.offsiteConfigured === true && mirror.offsiteCopied === true) {
        this.store.db.prepare("UPDATE service_volume_backup_jobs SET offsite_copied_at = ?, offsite_error = NULL WHERE id = ?").run(Date.now(), job.id);
      } else if (mirror?.offsiteConfigured === true) {
        this.store.db.prepare("UPDATE service_volume_backup_jobs SET offsite_error = ? WHERE id = ?").run(typeof mirror.offsiteError === "string" ? mirror.offsiteError.slice(0, 300) : "Offsite copy failed", job.id);
        this.audit("service_volume_backup.offsite_failed", job.id, null);
      }
      await this.trimPolicy(job.policyId);
    } catch {
      this.fail(job.id, "Service volume backup failed");
      this.audit("service_volume_backup.failed", job.id, `${job.serviceId}:${job.volumeName}`);
    }
  }
  private async restoreOne(job: ServiceVolumeBackupJob): Promise<void> {
    if (!job.backupId || !job.targetServiceId || !job.targetVolumeName || !job.targetMountPath || !job.checksum) { this.fail(job.id, "Service volume restore job is invalid"); return; }
    const original = this.get(job.backupId);
    if (!original || original.kind !== "backup" || original.status !== "succeeded" || original.checksum !== job.checksum || original.retentionDeletingAt !== null) {
      this.fail(job.id, "Service volume backup is unavailable for restore"); return;
    }
    let target: ServiceSummary & { volume: NonNullable<ServiceSummary["volumes"]>[number] };
    try { target = this.source(job.targetServiceId, job.targetVolumeName, true); }
    catch { this.fail(job.id, "Service volume restore target is unavailable"); return; }
    const targetEnvironment = this.store.environment(target.environmentId);
    if (!targetEnvironment || targetEnvironment.id === job.environmentId || targetEnvironment.projectId !== job.projectId || targetEnvironment.protected || targetEnvironment.closedAt !== null || (targetEnvironment.expiresAt !== null && targetEnvironment.expiresAt <= Date.now()) || target.state !== "stopped" || target.desired !== "stopped" || !target.containerId || target.volume.readOnly) {
      this.fail(job.id, "Service volume restore target must be a stopped writable volume in another active non-protected environment"); return;
    }
    this.running(job.id);
    try {
      const result = await this.agent.platform("service-volume-backups", "restore", {
        backupId: job.backupId, checksum: job.checksum,
        source: this.archivedScope(job), target: this.agentScope(target, target.volume),
      });
      this.succeed(job.id, result);
      this.audit("service_volume_backup.restore_completed", job.id, job.targetServiceId);
    } catch {
      this.fail(job.id, "Service volume restore failed");
      this.audit("service_volume_backup.restore_failed", job.id, job.targetServiceId);
    }
  }
  private async trimPolicy(policyId: string | null): Promise<void> {
    if (!policyId) return;
    const policy = this.policy(policyId);
    if (!policy) return;
    const rows = this.store.db.prepare(`SELECT * FROM service_volume_backup_jobs WHERE policy_id = ? AND kind = 'backup' AND status = 'succeeded'
      ORDER BY completed_at DESC, created_at DESC`).all(policyId) as Array<Record<string, unknown>>;
    for (const row of rows.slice(policy.retainCount)) {
      const job = this.mapJob(row);
      const reserved = this.store.db.prepare(`UPDATE service_volume_backup_jobs SET retention_deleting_at = ? WHERE id = ? AND retention_deleting_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM service_volume_backup_jobs child WHERE child.backup_id = service_volume_backup_jobs.id
          AND child.kind = 'restore' AND child.status IN ('queued','running'))`).run(Date.now(), job.id);
      if (reserved.changes !== 1 || !job.backupId || !job.checksum) continue;
      try {
        await this.agent.platform("service-volume-backups", "delete", { backupId: job.backupId, checksum: job.checksum, offsiteCopied: job.offsiteCopiedAt !== null });
        this.store.db.prepare("DELETE FROM service_volume_backup_jobs WHERE id = ? AND retention_deleting_at IS NOT NULL").run(job.id);
        this.audit("service_volume_backup.retention_deleted", job.id, policy.id);
      } catch {
        this.store.db.prepare("UPDATE service_volume_backup_jobs SET retention_deleting_at = NULL WHERE id = ?").run(job.id);
      }
    }
  }
  private source(serviceId: string, volumeName: string, target: boolean): ServiceSummary & { volume: NonNullable<ServiceSummary["volumes"]>[number] } {
    if (!uuidPattern.test(serviceId) || !volumeNamePattern.test(volumeName)) throw new Error("Service volume reference is invalid");
    const service = this.store.state().services.find((item) => item.id === serviceId);
    if (!service) throw new Error("Service is unavailable");
    const environment = this.store.environment(service.environmentId);
    if (!environment || environment.closedAt !== null || (environment.expiresAt !== null && environment.expiresAt <= Date.now())) throw new Error("Service environment is unavailable");
    const volume = service.volumes.find((item) => item.name === volumeName);
    if (!volume) throw new Error("Named service volume is unavailable");
    if (target && service.state === "running") throw new Error("Restore target service must be stopped");
    return Object.assign(service, { volume });
  }
  private agentScope(service: ServiceSummary, volume: NonNullable<ServiceSummary["volumes"]>[number]) {
    const environment = this.store.environment(service.environmentId)!;
    if (!service.containerId) throw new Error("Service container is unavailable");
    return { instanceId: this.store.instanceId(), projectId: environment.projectId, environmentId: service.environmentId, serviceId: service.id, volumeName: volume.name, mountPath: volume.mountPath, containerId: service.containerId };
  }
  /** Immutable source identity is part of the encrypted archive's AAD. */
  private archivedScope(job: ServiceVolumeBackupJob) {
    return { instanceId: job.instanceId, projectId: job.projectId, environmentId: job.environmentId, serviceId: job.serviceId, volumeName: job.volumeName };
  }
  private running(id: string): void {
    const result = this.store.db.prepare("UPDATE service_volume_backup_jobs SET status = 'running' WHERE id = ? AND status = 'queued'").run(id);
    if (result.changes !== 1) throw new Error("Service volume backup job is no longer queued");
  }
  private succeed(id: string, value: unknown): void {
    const result = this.result(value);
    this.store.db.prepare("UPDATE service_volume_backup_jobs SET status = 'succeeded', bytes = ?, checksum = ?, error = NULL, completed_at = ? WHERE id = ? AND status = 'running'")
      .run(result.bytes, result.checksum, Date.now(), id);
  }
  private fail(id: string, message: string): void {
    this.store.db.prepare("UPDATE service_volume_backup_jobs SET status = 'failed', error = ?, completed_at = ? WHERE id = ? AND status IN ('queued','running')")
      .run(message, Date.now(), id);
  }
  private result(value: unknown): { bytes: number; checksum: string } {
    const input = value && typeof value === "object" ? value as { bytes?: unknown; checksum?: unknown } : null;
    if (!input || !Number.isSafeInteger(input.bytes) || (input.bytes as number) < 1 || (input.bytes as number) > maximumBackupBytes || typeof input.checksum !== "string" || !checksumPattern.test(input.checksum)) throw new Error("Agent returned an invalid service volume backup result");
    return { bytes: input.bytes as number, checksum: input.checksum };
  }
  private byRequestKey(key: string | undefined, intent: { kind: ServiceVolumeBackupKind; serviceId?: string; volumeName?: string; backupId?: string; targetServiceId?: string; targetVolumeName?: string }): ServiceVolumeBackupJob | null {
    if (!key) return null;
    if (!/^[A-Za-z0-9._:-]{1,160}$/.test(key)) throw new Error("Idempotency key is invalid");
    const row = this.store.db.prepare("SELECT * FROM service_volume_backup_jobs WHERE request_key = ?").get(key) as Record<string, unknown> | undefined;
    if (!row) return null;
    const job = this.mapJob(row);
    if (job.kind !== intent.kind || (intent.serviceId && job.serviceId !== intent.serviceId) || (intent.volumeName && job.volumeName !== intent.volumeName) || (intent.backupId && job.backupId !== intent.backupId) || (intent.targetServiceId && job.targetServiceId !== intent.targetServiceId) || (intent.targetVolumeName && job.targetVolumeName !== intent.targetVolumeName)) throw new Error("Idempotency key conflicts with a different service volume backup request");
    return job;
  }
  private audit(action: string, targetId: string, detail: string | null): void { this.store.auditEvent("owner", action, targetId, detail); }
  private mapJob(row: Record<string, unknown>): ServiceVolumeBackupJob {
    return { id: String(row.id), kind: row.kind as ServiceVolumeBackupKind, status: row.status as ServiceVolumeBackupStatus, projectId: String(row.project_id), instanceId: typeof row.instance_id === "string" && uuidPattern.test(row.instance_id) ? row.instance_id : this.store.instanceId(), environmentId: String(row.environment_id), serviceId: String(row.service_id), volumeName: String(row.volume_name), mountPath: String(row.mount_path), backupId: row.backup_id as string | null, targetEnvironmentId: row.target_environment_id as string | null, targetServiceId: row.target_service_id as string | null, targetVolumeName: row.target_volume_name as string | null, targetMountPath: row.target_mount_path as string | null, bytes: row.bytes === null ? null : Number(row.bytes), checksum: row.checksum as string | null, error: row.error as string | null, policyId: row.policy_id as string | null, retentionDeletingAt: row.retention_deleting_at === null ? null : Number(row.retention_deleting_at), offsiteCopiedAt: row.offsite_copied_at === null || row.offsite_copied_at === undefined ? null : Number(row.offsite_copied_at), offsiteError: row.offsite_error as string | null, createdAt: Number(row.created_at), completedAt: row.completed_at === null ? null : Number(row.completed_at) };
  }
  private mapPolicy(row: Record<string, unknown>): ServiceVolumeBackupPolicy {
    return { id: String(row.id), projectId: String(row.project_id), environmentId: String(row.environment_id), serviceId: String(row.service_id), volumeName: String(row.volume_name), intervalMinutes: Number(row.interval_minutes), retainCount: Number(row.retain_count), nextAttemptAt: Number(row.next_attempt_at), lastSkipReason: row.last_skip_reason as string | null, lastRunAt: row.last_run_at === null ? null : Number(row.last_run_at), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
  }
  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((entry) => entry.name === column)) this.store.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
