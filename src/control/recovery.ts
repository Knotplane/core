import { createHash, createHmac, randomUUID } from "node:crypto";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";
import { executePitr, tickPitr } from "./pitr.ts";
import { collectRuntimeAlerts, runtimeAlertConfig, type RuntimeAlert } from "./alert-monitor.ts";

type PolicyRow = {
  id: string; environment_id: string; resource_id: string; interval_minutes: number;
  retain_count: number; offsite_copy: number; enabled: number; next_run_at: number; created_at: number; updated_at: number;
};

type AlertRow = {
  id: string; environment_id: string; encrypted_endpoint: string; created_at: number; updated_at: number;
};

const minutesMinimum = 5;
const minutesMaximum = 7 * 24 * 60;
const retainMinimum = 1;
const retainMaximum = 365;
const urlMaximum = 2_048;
const activeTicks = new WeakSet<object>();
const nextRuntimeAlertCheck = new WeakMap<object, number>();
type GenerationRow = { backup_id: string; policy_id: string; offsite_status: string; offsite_attempts: number; offsite_next_at: number; offsite_error: string | null };

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Request must be an object");
  return value as Record<string, unknown>;
}
function text(value: unknown, label: string, maximum = 160): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum) throw new Error(`${label} is invalid`);
  return value.trim();
}
function integer(value: unknown, label: string, minimum: number, maximum: number): number {
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) throw new Error(`${label} is invalid`);
  return value as number;
}
function publicPolicy(row: PolicyRow) {
  return { id: row.id, environmentId: row.environment_id, resourceId: row.resource_id, intervalMinutes: row.interval_minutes, retainCount: row.retain_count, offsiteCopy: row.offsite_copy === 1, enabled: row.enabled === 1, nextRunAt: row.next_run_at, createdAt: row.created_at, updatedAt: row.updated_at };
}
function policyRows(deps: PlatformDeps, environmentId?: string): PolicyRow[] {
  const sql = environmentId ? "SELECT * FROM recovery_policies WHERE environment_id = ? ORDER BY created_at" : "SELECT * FROM recovery_policies ORDER BY created_at";
  return deps.store.db.prepare(sql).all(...(environmentId ? [environmentId] : [])) as PolicyRow[];
}
function audit(deps: PlatformDeps, actor: "owner" | "system", action: string, targetId: string, detail: string | null): void {
  deps.store.db.prepare("INSERT INTO audit_events(id, actor, action, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(randomUUID(), actor, action, targetId, detail, Date.now());
}

/**
 * Durable recovery intent. Archive storage and the endpoint itself are never
 * returned by this module. The operator owns both through environment config.
 */
export function install(store: PlatformDeps["store"]): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS recovery_policies (
      id TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL REFERENCES environments(id),
      resource_id TEXT NOT NULL REFERENCES resources(id),
      interval_minutes INTEGER NOT NULL,
      retain_count INTEGER NOT NULL,
      offsite_copy INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      next_run_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(resource_id)
    );
    CREATE INDEX IF NOT EXISTS recovery_policies_ready ON recovery_policies(enabled, next_run_at);
    CREATE TABLE IF NOT EXISTS recovery_alerts (
      id TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL UNIQUE REFERENCES environments(id),
      encrypted_endpoint TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recovery_pitr (
      resource_id TEXT PRIMARY KEY REFERENCES resources(id),
      environment_id TEXT NOT NULL REFERENCES environments(id),
      enabled INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recovery_alert_deliveries (
      event_key TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL REFERENCES environments(id),
      status TEXT NOT NULL CHECK(status IN ('pending','delivered','failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS recovery_alert_delivery_ready ON recovery_alert_deliveries(status, next_attempt_at);
    CREATE TABLE IF NOT EXISTS recovery_alert_observations (
      observation_key TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL REFERENCES environments(id),
      active INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS recovery_alert_observation_environment ON recovery_alert_observations(environment_id, active);
    CREATE TABLE IF NOT EXISTS recovery_generations (
      backup_id TEXT PRIMARY KEY REFERENCES backups(id) ON DELETE CASCADE,
      policy_id TEXT NOT NULL,
      offsite_status TEXT NOT NULL CHECK(offsite_status IN ('not_requested','pending','copied','failed')),
      offsite_attempts INTEGER NOT NULL DEFAULT 0,
      offsite_next_at INTEGER NOT NULL,
      offsite_error TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS recovery_generation_offsite_ready ON recovery_generations(offsite_status, offsite_next_at);
  `);
  const columns = store.db.prepare("PRAGMA table_info(recovery_policies)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "offsite_copy")) store.db.exec("ALTER TABLE recovery_policies ADD COLUMN offsite_copy INTEGER NOT NULL DEFAULT 0");
}

export async function execute(ctx: PlatformContext, domain: string, action: string, input: Record<string, unknown>): Promise<unknown> {
  install(ctx.store);
  if (domain === "policies") return policies(ctx, action, input);
  if (domain === "alerts") return alerts(ctx, action, input);
  if (domain === "pitr") return pitr(ctx, action, input);
  throw new Error("Recovery domain is unsupported");
}

function policyResource(ctx: PlatformContext, resourceId: string) {
  const resource = ctx.store.resources.resourceInstance(resourceId);
  if (!resource || resource.environmentId !== ctx.environmentId || resource.projectId !== ctx.projectId || resource.type !== "postgresql") throw new Error("PostgreSQL resource is unavailable");
  return resource;
}

function policies(ctx: PlatformContext, action: string, input: Record<string, unknown>): unknown {
  if (action === "list") return policyRows(ctx, ctx.environmentId).map(publicPolicy);
  if (!ctx.owner) throw new Error("Recovery policies require owner access");
  if (action === "delete") {
    const id = text(input.id, "Policy ID", 64);
    const result = ctx.store.db.prepare("DELETE FROM recovery_policies WHERE id = ? AND environment_id = ?").run(id, ctx.environmentId);
    if (result.changes !== 1) throw new Error("Recovery policy was not found");
    audit(ctx, "owner", "recovery.policy_deleted", id, null);
    return { deleted: true };
  }
  if (action === "run") {
    const resource = policyResource(ctx, text(input.resourceId, "Resource ID", 64));
    const job = ctx.backups.create(resource.id, `recovery:manual:${randomUUID()}`);
    audit(ctx, "owner", "recovery.policy_run", job.id, resource.id);
    return { id: job.id, status: job.status };
  }
  if (action !== "upsert") throw new Error("Recovery policy action is unsupported");
  const resource = policyResource(ctx, text(input.resourceId, "Resource ID", 64));
  const interval = integer(input.intervalMinutes, "intervalMinutes", minutesMinimum, minutesMaximum);
  const retain = integer(input.retainCount, "retainCount", retainMinimum, retainMaximum);
  const offsite = input.offsiteCopy === true;
  const enabled = input.enabled === undefined ? true : input.enabled === true;
  const now = Date.now();
  const id = randomUUID();
  ctx.store.db.prepare(`INSERT INTO recovery_policies(id,environment_id,resource_id,interval_minutes,retain_count,offsite_copy,enabled,next_run_at,created_at,updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(resource_id) DO UPDATE SET interval_minutes=excluded.interval_minutes,retain_count=excluded.retain_count,offsite_copy=excluded.offsite_copy,enabled=excluded.enabled,next_run_at=excluded.next_run_at,updated_at=excluded.updated_at`)
    .run(id, ctx.environmentId, resource.id, interval, retain, offsite ? 1 : 0, enabled ? 1 : 0, now + interval * 60_000, now, now);
  const row = ctx.store.db.prepare("SELECT * FROM recovery_policies WHERE resource_id = ?").get(resource.id) as PolicyRow;
  audit(ctx, "owner", "recovery.policy_saved", row.id, resource.id);
  return publicPolicy(row);
}

function allowedAlert(url: URL): boolean {
  if (url.protocol !== "https:") return false;
  const allowed = (process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  return allowed.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
}

function alerts(ctx: PlatformContext, action: string, input: Record<string, unknown>): unknown {
  if (action === "list") {
    const rows = ctx.store.db.prepare("SELECT id,environment_id,created_at,updated_at FROM recovery_alerts WHERE environment_id = ?").all(ctx.environmentId) as Array<{ id: string; environment_id: string; created_at: number; updated_at: number }>;
    return rows.map((row) => ({ id: row.id, environmentId: row.environment_id, configured: true, createdAt: row.created_at, updatedAt: row.updated_at }));
  }
  if (!ctx.owner) throw new Error("Recovery alerts require owner access");
  if (action === "delete") {
    ctx.store.db.prepare("DELETE FROM recovery_alerts WHERE environment_id = ?").run(ctx.environmentId);
    audit(ctx, "owner", "recovery.alert_deleted", ctx.environmentId, null);
    return { deleted: true };
  }
  if (action !== "upsert") throw new Error("Recovery alert action is unsupported");
  const endpoint = text(input.endpoint, "Endpoint", urlMaximum);
  let parsed: URL;
  try { parsed = new URL(endpoint); } catch { throw new Error("Endpoint is invalid"); }
  if (!allowedAlert(parsed)) throw new Error("Endpoint is not in the operator allowlist");
  const now = Date.now();
  const id = randomUUID();
  ctx.store.db.prepare(`INSERT INTO recovery_alerts(id,environment_id,encrypted_endpoint,created_at,updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(environment_id) DO UPDATE SET encrypted_endpoint=excluded.encrypted_endpoint,updated_at=excluded.updated_at`)
    .run(id, ctx.environmentId, ctx.store.vault.encrypt({ endpoint: parsed.toString() }), now, now);
  audit(ctx, "owner", "recovery.alert_saved", ctx.environmentId, createHash("sha256").update(parsed.hostname).digest("hex").slice(0, 12));
  return { configured: true };
}

function pitr(ctx: PlatformContext, action: string, input: Record<string, unknown>): Promise<unknown> {
  return executePitr(ctx, action, input);
}

/** Runs at most one due schedule. Retention remains fail-closed until the
 * Agent archive deletion protocol is configured, so records are never removed
 * while encrypted bytes might still be needed for recovery. */
export async function tick(deps: PlatformDeps): Promise<void> {
  // PITR replay can take minutes. It owns its own per-store guard and must not
  // delay policy snapshots for unrelated databases.
  void tickPitr(deps).catch(() => undefined);
  if (activeTicks.has(deps.store)) return;
  activeTicks.add(deps.store);
  try {
  install(deps.store);
  await retainAndCopy(deps);
  await deliverFailures(deps);
  await deliverRuntimeAlerts(deps);
  const row = deps.store.db.prepare("SELECT * FROM recovery_policies WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at LIMIT 1").get(Date.now()) as PolicyRow | undefined;
  if (!row) return;
  const resource = deps.store.resources.resourceInstance(row.resource_id);
  const now = Date.now();
  if (!resource || resource.environmentId !== row.environment_id || resource.type !== "postgresql") {
    deps.store.db.prepare("UPDATE recovery_policies SET enabled = 0, updated_at = ? WHERE id = ?").run(now, row.id);
    audit(deps, "system", "recovery.policy_disabled", row.id, "source unavailable");
    return;
  }
  try {
    deps.backups.create(resource.id, `recovery:scheduled:${row.id}:${row.next_run_at}`, row.id);
    deps.store.db.prepare("UPDATE recovery_policies SET next_run_at = ?, updated_at = ? WHERE id = ?").run(now + row.interval_minutes * 60_000, now, row.id);
    audit(deps, "system", "recovery.policy_queued", row.id, resource.id);
  } catch {
    deps.store.db.prepare("UPDATE recovery_policies SET next_run_at = ?, updated_at = ? WHERE id = ?").run(now + row.interval_minutes * 60_000, now, row.id);
    audit(deps, "system", "recovery.policy_failed", row.id, resource.id);
  }
  } finally { activeTicks.delete(deps.store); }
}

type RecoveryAgent = { platform?: (domain: string, action: string, input: Record<string, unknown>) => Promise<unknown> };

/**
 * A generation is deleted only when it was made by a schedule, has no restore
 * dependants, and, if configured, has passed a checksum-verified offsite copy.
 */
async function retainAndCopy(deps: PlatformDeps): Promise<void> {
  const candidate = (deps.agent as unknown as RecoveryAgent).platform;
  const platform = candidate?.bind(deps.agent) as RecoveryAgent["platform"];
  if (!platform) return;
  for (const policy of policyRows(deps)) {
    const snapshots = deps.backups.policyBackups(policy.id).filter((job) => job.status === "succeeded" && job.checksum);
    for (const snapshot of snapshots) {
      let generation = generationFor(deps, snapshot.id, policy.id, policy.offsite_copy === 1);
      if (snapshot.offsiteCopiedAt && generation.offsite_status !== "copied") {
        setGeneration(deps, snapshot.id, policy.id, "copied", generation.offsite_attempts, 0, null);
        generation = { ...generation, offsite_status: "copied", offsite_next_at: 0, offsite_error: null };
      }
      if (policy.offsite_copy !== 1 || generation.offsite_status === "copied" || generation.offsite_next_at > Date.now()) continue;
      try {
        await platform("recovery", "offsite-copy", { backupId: snapshot.id, checksum: snapshot.checksum });
        deps.backups.markOffsiteCopied(snapshot.id);
        setGeneration(deps, snapshot.id, policy.id, "copied", generation.offsite_attempts + 1, 0, null);
        audit(deps, "system", "recovery.offsite_copied", snapshot.id, policy.id);
      } catch {
        const attempts = generation.offsite_attempts + 1;
        const next = Date.now() + Math.min(60 * 60_000, 1_000 * 2 ** Math.min(attempts, 12));
        setGeneration(deps, snapshot.id, policy.id, "failed", attempts, next, "offsite copy failed");
        audit(deps, "system", "recovery.offsite_failed", snapshot.id, policy.id);
      }
    }
    const fresh = deps.backups.policyBackups(policy.id).filter((job) => job.status === "succeeded" && job.checksum);
    for (const snapshot of fresh.slice(policy.retain_count)) {
      const generation = generationFor(deps, snapshot.id, policy.id, policy.offsite_copy === 1);
      if (policy.offsite_copy === 1 && generation.offsite_status !== "copied") continue;
      if (!deps.backups.reservePolicyBackupDeletion(snapshot.id, policy.id)) continue;
      try {
        await platform("recovery", "delete-policy-archive", { backupId: snapshot.id, checksum: snapshot.checksum, offsiteCopy: policy.offsite_copy === 1 });
        if (deps.backups.forgetPolicyBackup(snapshot.id, policy.id)) audit(deps, "system", "recovery.generation_deleted", snapshot.id, policy.id);
      } catch {
        deps.backups.releasePolicyBackupDeletion(snapshot.id, policy.id);
        audit(deps, "system", "recovery.generation_delete_failed", snapshot.id, policy.id);
      }
    }
  }
}

function generationFor(deps: PlatformDeps, backupId: string, policyId: string, offsite: boolean): GenerationRow {
  const found = deps.store.db.prepare("SELECT * FROM recovery_generations WHERE backup_id = ?").get(backupId) as GenerationRow | undefined;
  if (found) return found;
  const now = Date.now();
  const created: GenerationRow = { backup_id: backupId, policy_id: policyId, offsite_status: offsite ? "pending" : "not_requested", offsite_attempts: 0, offsite_next_at: now, offsite_error: null };
  deps.store.db.prepare("INSERT OR IGNORE INTO recovery_generations(backup_id,policy_id,offsite_status,offsite_attempts,offsite_next_at,offsite_error,updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(created.backup_id, created.policy_id, created.offsite_status, created.offsite_attempts, created.offsite_next_at, null, now);
  return (deps.store.db.prepare("SELECT * FROM recovery_generations WHERE backup_id = ?").get(backupId) as GenerationRow) ?? created;
}

function setGeneration(deps: PlatformDeps, backupId: string, policyId: string, status: string, attempts: number, next: number, error: string | null): void {
  deps.store.db.prepare(`INSERT INTO recovery_generations(backup_id,policy_id,offsite_status,offsite_attempts,offsite_next_at,offsite_error,updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(backup_id) DO UPDATE SET policy_id=excluded.policy_id,offsite_status=excluded.offsite_status,offsite_attempts=excluded.offsite_attempts,offsite_next_at=excluded.offsite_next_at,offsite_error=excluded.offsite_error,updated_at=excluded.updated_at`)
    .run(backupId, policyId, status, attempts, next, error, Date.now());
}

function signingKey(): Buffer | null {
  const value = process.env.KNOTPLANE_ALERT_SIGNING_KEY;
  return value && value.length >= 32 && value.length <= 512 ? Buffer.from(value, "utf8") : null;
}

type AlertPayload = { event: string; id: string; environmentId: string; occurredAt: number; kind?: string };

/** Sends only opaque operation metadata to an operator allowlisted HTTPS hook. */
async function deliverAlert(deps: PlatformDeps, eventKey: string, payload: AlertPayload): Promise<void> {
  const key = signingKey();
  if (!key) return;
  const existing = deps.store.db.prepare("SELECT status,next_attempt_at FROM recovery_alert_deliveries WHERE event_key = ?").get(eventKey) as { status: string; next_attempt_at: number } | undefined;
  if (existing?.status === "delivered" || (existing && existing.next_attempt_at > Date.now())) return;
  const target = deps.store.db.prepare("SELECT encrypted_endpoint FROM recovery_alerts WHERE environment_id = ?").get(payload.environmentId) as { encrypted_endpoint: string } | undefined;
  if (!target) return;
  let endpoint: string;
  try { endpoint = deps.store.vault.decrypt<{ endpoint: string }>(target.encrypted_endpoint).endpoint; }
  catch { return; }
  let parsed: URL;
  try { parsed = new URL(endpoint); } catch { return; }
  if (!allowedAlert(parsed)) return;
  const body = JSON.stringify({ version: 1, ...payload });
  const signature = createHmac("sha256", key).update(body).digest("hex");
  const now = Date.now();
  try {
    const response = await fetch(parsed, { method: "POST", headers: { "content-type": "application/json", "x-knotplane-signature": `sha256=${signature}`, "x-knotplane-event": payload.event }, body, signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    deps.store.db.prepare(`INSERT INTO recovery_alert_deliveries(event_key,environment_id,status,attempts,next_attempt_at,created_at,updated_at) VALUES (?, ?, 'delivered', 1, ?, ?, ?)
      ON CONFLICT(event_key) DO UPDATE SET status='delivered',attempts=recovery_alert_deliveries.attempts+1,next_attempt_at=excluded.next_attempt_at,updated_at=excluded.updated_at`).run(eventKey, payload.environmentId, now, now, now);
    audit(deps, "system", "recovery.alert_delivered", payload.id, payload.event);
  } catch {
    const previousAttempts = deps.store.db.prepare("SELECT attempts FROM recovery_alert_deliveries WHERE event_key = ?").get(eventKey) as { attempts: number } | undefined;
    const attempts = (previousAttempts?.attempts ?? 0) + 1;
    const next = now + Math.min(60 * 60_000, 1_000 * 2 ** Math.min(attempts, 12));
    deps.store.db.prepare(`INSERT INTO recovery_alert_deliveries(event_key,environment_id,status,attempts,next_attempt_at,created_at,updated_at) VALUES (?, ?, 'failed', ?, ?, ?, ?)
      ON CONFLICT(event_key) DO UPDATE SET status='failed',attempts=excluded.attempts,next_attempt_at=excluded.next_attempt_at,updated_at=excluded.updated_at`).run(eventKey, payload.environmentId, attempts, next, now, now);
    audit(deps, "system", "recovery.alert_failed", payload.id, payload.event);
  }
}

/** Avoid recording a condition as notified before an operator can receive it. */
function runtimeAlertDeliveryConfigured(deps: PlatformDeps, environmentId: string): boolean {
  if (!signingKey()) return false;
  const target = deps.store.db.prepare("SELECT encrypted_endpoint FROM recovery_alerts WHERE environment_id = ?").get(environmentId) as { encrypted_endpoint: string } | undefined;
  if (!target) return false;
  try {
    const parsed = new URL(deps.store.vault.decrypt<{ endpoint: string }>(target.encrypted_endpoint).endpoint);
    return allowedAlert(parsed);
  } catch {
    return false;
  }
}

async function deliverFailures(deps: PlatformDeps): Promise<void> {
  if (!signingKey()) return;
  const failures = deps.store.db.prepare(`SELECT backups.id,backups.environment_id,backups.kind,backups.created_at
    FROM backups
    INNER JOIN recovery_alerts ON recovery_alerts.environment_id = backups.environment_id
    LEFT JOIN recovery_alert_deliveries ON recovery_alert_deliveries.event_key = ('backup.failed:' || backups.id)
    WHERE backups.status = 'failed'
      AND (recovery_alert_deliveries.event_key IS NULL
        OR (recovery_alert_deliveries.status != 'delivered' AND recovery_alert_deliveries.next_attempt_at <= ?))
    ORDER BY backups.completed_at
    LIMIT 20`).all(Date.now()) as Array<{ id: string; environment_id: string; kind: string; created_at: number }>;
  for (const failure of failures) {
    const eventKey = `backup.failed:${failure.id}`;
    await deliverAlert(deps, eventKey, { event: "backup.failed", id: failure.id, kind: failure.kind, environmentId: failure.environment_id, occurredAt: failure.created_at });
  }
  await deliverServiceVolumeFailures(deps);
}

/** The service-volume tables can be absent while an older Control database is
 * being upgraded. Alerting must remain available for ordinary DB backups. */
function hasTable(deps: PlatformDeps, name: string): boolean {
  return Boolean(deps.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

async function deliverServiceVolumeFailures(deps: PlatformDeps): Promise<void> {
  if (!hasTable(deps, "service_volume_backup_jobs")) return;
  const failures = deps.store.db.prepare(`SELECT service_volume_backup_jobs.id,service_volume_backup_jobs.environment_id,service_volume_backup_jobs.kind,service_volume_backup_jobs.created_at
    FROM service_volume_backup_jobs
    INNER JOIN recovery_alerts ON recovery_alerts.environment_id = service_volume_backup_jobs.environment_id
    LEFT JOIN recovery_alert_deliveries ON recovery_alert_deliveries.event_key = ('service_volume_backup.failed:' || service_volume_backup_jobs.id)
    WHERE service_volume_backup_jobs.status = 'failed'
      AND (recovery_alert_deliveries.event_key IS NULL
        OR (recovery_alert_deliveries.status != 'delivered' AND recovery_alert_deliveries.next_attempt_at <= ?))
    ORDER BY service_volume_backup_jobs.completed_at
    LIMIT 20`).all(Date.now()) as Array<{ id: string; environment_id: string; kind: string; created_at: number }>;
  for (const failure of failures) {
    await deliverAlert(deps, `service_volume_backup.failed:${failure.id}`, {
      event: "service_volume_backup.failed",
      id: failure.id,
      kind: `service-volume-${failure.kind}`,
      environmentId: failure.environment_id,
      occurredAt: failure.created_at,
    });
  }
}

async function deliverRuntimeAlerts(deps: PlatformDeps): Promise<void> {
  const config = runtimeAlertConfig();
  const startedAt = Date.now();
  const nextCheckAt = nextRuntimeAlertCheck.get(deps.store) ?? 0;
  if (nextCheckAt > startedAt) return;
  nextRuntimeAlertCheck.set(deps.store, startedAt + config.monitorIntervalMs);
  const observed = await collectRuntimeAlerts(deps.store, config);
  const active = new Map(observed.map((item) => [item.key, item]));
  const now = Date.now();
  const prior = deps.store.db.prepare("SELECT observation_key,environment_id,active,generation FROM recovery_alert_observations").all() as Array<{ observation_key: string; environment_id: string; active: number; generation: number }>;
  for (const row of prior) {
    if (!active.has(row.observation_key) && row.active === 1) {
      deps.store.db.prepare("UPDATE recovery_alert_observations SET active = 0, updated_at = ? WHERE observation_key = ?").run(now, row.observation_key);
    }
  }
  for (const condition of observed) await deliverRuntimeAlert(deps, condition, now);
}

async function deliverRuntimeAlert(deps: PlatformDeps, condition: RuntimeAlert, now: number): Promise<void> {
  const previous = deps.store.db.prepare("SELECT active,generation FROM recovery_alert_observations WHERE observation_key = ?").get(condition.key) as { active: number; generation: number } | undefined;
  if (previous?.active === 1) {
    await deliverAlert(deps, `${condition.event}:${condition.key}:${previous.generation}`, {
      event: condition.event,
      id: condition.subjectId,
      environmentId: condition.environmentId,
      occurredAt: condition.occurredAt,
    });
    return;
  }
  if (!runtimeAlertDeliveryConfigured(deps, condition.environmentId)) return;
  const generation = (previous?.generation ?? 0) + 1;
  deps.store.db.prepare(`INSERT INTO recovery_alert_observations(observation_key,environment_id,active,generation,updated_at) VALUES (?, ?, 1, ?, ?)
    ON CONFLICT(observation_key) DO UPDATE SET environment_id=excluded.environment_id,active=1,generation=excluded.generation,updated_at=excluded.updated_at`).run(condition.key, condition.environmentId, generation, now);
  await deliverAlert(deps, `${condition.event}:${condition.key}:${generation}`, {
    event: condition.event,
    id: condition.subjectId,
    environmentId: condition.environmentId,
    occurredAt: condition.occurredAt,
  });
}
