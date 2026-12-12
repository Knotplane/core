import { randomUUID } from "node:crypto";
import type { ResourceInstance } from "./resources.ts";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";

type BaselineRow = {
  id: string;
  project_id: string;
  environment_id: string;
  resource_id: string;
  status: "creating" | "succeeded" | "failed";
  created_at: number;
  completed_at: number | null;
  error: string | null;
};
type RestoreRow = {
  id: string;
  baseline_id: string;
  project_id: string;
  source_environment_id: string;
  source_resource_id: string;
  target_environment_id: string;
  target_resource_id: string;
  target_environment_name: string;
  target_time: string;
  status: "queued" | "running" | "succeeded" | "failed";
  created_at: number;
  completed_at: number | null;
  error: string | null;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const environmentName = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,79}$/;
const activeStores = new WeakSet<object>();
const recoveredStores = new WeakSet<object>();

function id(value: unknown, label: string): string {
  if (typeof value !== "string" || !uuid.test(value)) throw new Error(`${label} must be a UUID`);
  return value;
}

function name(value: unknown): string {
  if (typeof value !== "string" || !environmentName.test(value) || /^(production|prod)$/i.test(value.trim())) {
    throw new Error("PITR target environment name is invalid");
  }
  return value.trim();
}

function targetTime(value: unknown): string {
  if (typeof value !== "string" || value.length > 64) throw new Error("targetTime is invalid");
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new Error("targetTime must be an ISO-8601 UTC instant");
  }
  return value;
}

function source(context: PlatformContext, resourceId: string): ResourceInstance {
  const resource = context.store.resources.resourceInstance(resourceId);
  if (!resource || resource.projectId !== context.projectId || resource.environmentId !== context.environmentId ||
      resource.type !== "postgresql" || !resource.pitrEnabled || resource.restorePending ||
      resource.state !== "running" || resource.desired !== "running" || !resource.containerId) {
    throw new Error("PITR source PostgreSQL resource is unavailable");
  }
  return resource;
}

function sourceInput(context: PlatformContext, resource: ResourceInstance): Record<string, unknown> {
  return {
    instanceId: context.store.instanceId(),
    projectId: resource.projectId,
    environmentId: resource.environmentId,
    resourceId: resource.id,
    revisionId: resource.revisionId,
    name: resource.name,
    type: resource.type,
    desired: resource.desired,
    pitrEnabled: resource.pitrEnabled,
    credentials: resource.credentials,
    containerId: resource.containerId,
  };
}

function audit(deps: PlatformDeps, action: string, target: string, detail: string | null = null): void {
  deps.store.db.prepare(
    "INSERT INTO audit_events(id, actor, action, target_id, detail, created_at) VALUES (?, 'system', ?, ?, ?, ?)",
  ).run(randomUUID(), action, target, detail, Date.now());
}

function publicBaseline(row: BaselineRow) {
  return {
    id: row.id,
    projectId: row.project_id,
    environmentId: row.environment_id,
    resourceId: row.resource_id,
    status: row.status,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    error: row.error,
  };
}

function publicRestore(row: RestoreRow) {
  return {
    id: row.id,
    baselineId: row.baseline_id,
    projectId: row.project_id,
    sourceEnvironmentId: row.source_environment_id,
    sourceResourceId: row.source_resource_id,
    targetEnvironmentId: row.target_environment_id,
    targetResourceId: row.target_resource_id,
    targetEnvironmentName: row.target_environment_name,
    targetTime: row.target_time,
    status: row.status,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    error: row.error,
  };
}

function baseline(context: PlatformContext, baselineId: string): BaselineRow {
  const result = context.store.db.prepare(
    "SELECT * FROM pitr_baselines WHERE id = ? AND project_id = ? AND environment_id = ?",
  ).get(baselineId, context.projectId, context.environmentId) as BaselineRow | undefined;
  if (!result) throw new Error("PITR baseline was not found in this environment");
  return result;
}

export function installPitr(deps: PlatformDeps): void {
  deps.store.db.exec(`
    CREATE TABLE IF NOT EXISTS pitr_baselines (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      environment_id TEXT NOT NULL REFERENCES environments(id),
      resource_id TEXT NOT NULL REFERENCES resources(id),
      status TEXT NOT NULL CHECK(status IN ('creating','succeeded','failed')),
      created_at INTEGER NOT NULL,
      completed_at INTEGER,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS pitr_baselines_source ON pitr_baselines(resource_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS pitr_restores (
      id TEXT PRIMARY KEY,
      baseline_id TEXT NOT NULL REFERENCES pitr_baselines(id),
      project_id TEXT NOT NULL REFERENCES projects(id),
      source_environment_id TEXT NOT NULL REFERENCES environments(id),
      source_resource_id TEXT NOT NULL REFERENCES resources(id),
      target_environment_id TEXT NOT NULL REFERENCES environments(id),
      target_resource_id TEXT NOT NULL REFERENCES resources(id),
      target_environment_name TEXT NOT NULL,
      target_time TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed')),
      created_at INTEGER NOT NULL,
      completed_at INTEGER,
      error TEXT,
      UNIQUE(target_environment_id)
    );
    CREATE INDEX IF NOT EXISTS pitr_restores_ready ON pitr_restores(status, created_at);
  `);
  if (recoveredStores.has(deps.store)) return;
  recoveredStores.add(deps.store);
  const interrupted = deps.store.db.prepare(
    "SELECT id, target_resource_id FROM pitr_restores WHERE status = 'running'",
  ).all() as Array<{ id: string; target_resource_id: string }>;
  if (interrupted.length === 0) return;
  deps.store.db.exec("SAVEPOINT knotplane_pitr_interrupted");
  try {
    for (const job of interrupted) {
      deps.store.resources.failRestore(job.target_resource_id, "PITR restore interrupted by control restart");
      deps.store.db.prepare("UPDATE pitr_restores SET status = 'failed', completed_at = ?, error = ? WHERE id = ? AND status = 'running'")
        .run(Date.now(), "PITR restore interrupted by control restart", job.id);
      audit(deps, "pitr.restore_interrupted", job.id);
    }
    deps.store.db.exec("RELEASE SAVEPOINT knotplane_pitr_interrupted");
  } catch (error) {
    deps.store.db.exec("ROLLBACK TO SAVEPOINT knotplane_pitr_interrupted; RELEASE SAVEPOINT knotplane_pitr_interrupted");
    throw error;
  }
}

function list(context: PlatformContext): unknown {
  const baselines = context.store.db.prepare(
    "SELECT * FROM pitr_baselines WHERE project_id = ? AND environment_id = ? ORDER BY created_at DESC",
  ).all(context.projectId, context.environmentId) as BaselineRow[];
  const restores = context.store.db.prepare(
    "SELECT * FROM pitr_restores WHERE project_id = ? AND source_environment_id = ? ORDER BY created_at DESC",
  ).all(context.projectId, context.environmentId) as RestoreRow[];
  return { baselines: baselines.map(publicBaseline), restores: restores.map(publicRestore) };
}

async function createBaseline(context: PlatformContext, input: Record<string, unknown>): Promise<unknown> {
  if (!context.owner) throw new Error("PITR baseline creation requires owner access");
  const resource = source(context, id(input.resourceId, "resourceId"));
  const baselineId = randomUUID();
  const now = Date.now();
  context.store.db.prepare(
    "INSERT INTO pitr_baselines(id,project_id,environment_id,resource_id,status,created_at,completed_at,error) VALUES (?, ?, ?, ?, 'creating', ?, NULL, NULL)",
  ).run(baselineId, context.projectId, context.environmentId, resource.id, now);
  try {
    await context.agent.platform("recovery", "pitr-create-baseline", {
      source: sourceInput(context, resource), baselineId,
    });
    context.store.db.prepare(
      "UPDATE pitr_baselines SET status = 'succeeded', completed_at = ?, error = NULL WHERE id = ? AND status = 'creating'",
    ).run(Date.now(), baselineId);
    audit(context, "pitr.baseline_completed", baselineId, resource.id);
  } catch (error) {
    context.store.db.prepare(
      "UPDATE pitr_baselines SET status = 'failed', completed_at = ?, error = ? WHERE id = ? AND status = 'creating'",
    ).run(Date.now(), error instanceof Error ? error.message.slice(0, 800) : "PITR baseline failed", baselineId);
    audit(context, "pitr.baseline_failed", baselineId, resource.id);
  }
  return publicBaseline(context.store.db.prepare("SELECT * FROM pitr_baselines WHERE id = ?").get(baselineId) as BaselineRow);
}

function queueRestore(context: PlatformContext, input: Record<string, unknown>): unknown {
  if (!context.owner) throw new Error("PITR restore requires owner access");
  const item = baseline(context, id(input.baselineId, "baselineId"));
  if (item.status !== "succeeded") throw new Error("PITR baseline is unavailable for restore");
  const time = targetTime(input.targetTime);
  if (new Date(time).getTime() < item.created_at) throw new Error("targetTime cannot precede the PITR baseline");
  const environmentName = name(input.environmentName);
  const sourceResource = source(context, item.resource_id);
  if (context.store.state().environments.some((environment) =>
    environment.projectId === context.projectId && environment.name.toLowerCase() === environmentName.toLowerCase())) {
    throw new Error("PITR target environment name already exists");
  }
  const now = Date.now();
  const restoreId = randomUUID();
  context.store.db.exec("SAVEPOINT knotplane_pitr_restore");
  try {
    const targetEnvironment = context.store.createEnvironment(context.projectId, environmentName, { protected: false });
    const target = context.store.resources.createResource(targetEnvironment.id, sourceResource.name, "postgresql");
    context.store.resources.setRestorePending(target.resourceId, true);
    context.store.db.prepare(`INSERT INTO pitr_restores(id,baseline_id,project_id,source_environment_id,source_resource_id,target_environment_id,target_resource_id,target_environment_name,target_time,status,created_at,completed_at,error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, NULL, NULL)`).run(
      restoreId, item.id, context.projectId, context.environmentId, sourceResource.id,
      targetEnvironment.id, target.resourceId, targetEnvironment.name, time, now,
    );
    context.store.db.exec("RELEASE SAVEPOINT knotplane_pitr_restore");
  } catch (error) {
    context.store.db.exec("ROLLBACK TO SAVEPOINT knotplane_pitr_restore; RELEASE SAVEPOINT knotplane_pitr_restore");
    throw error;
  }
  audit(context, "pitr.restore_queued", restoreId, item.id);
  return publicRestore(context.store.db.prepare("SELECT * FROM pitr_restores WHERE id = ?").get(restoreId) as RestoreRow);
}

export async function executePitr(context: PlatformContext, action: string, input: Record<string, unknown>): Promise<unknown> {
  installPitr(context);
  if (action === "list") return list(context);
  if (action === "create-baseline") return createBaseline(context, input);
  if (action === "restore") return queueRestore(context, input);
  if (action === "configure") {
    if (!context.owner) throw new Error("PITR configuration requires owner access");
    const resource = source(context, id(input.resourceId, "resourceId"));
    return { resourceId: resource.id, enabled: true, immutable: true };
  }
  throw new Error("PITR action is unsupported");
}

export async function tickPitr(deps: PlatformDeps): Promise<void> {
  if (activeStores.has(deps.store)) return;
  activeStores.add(deps.store);
  try {
    installPitr(deps);
    const job = deps.store.db.prepare("SELECT * FROM pitr_restores WHERE status = 'queued' ORDER BY created_at LIMIT 1").get() as RestoreRow | undefined;
    if (!job) return;
    const baseline = deps.store.db.prepare("SELECT * FROM pitr_baselines WHERE id = ? AND status = 'succeeded'").get(job.baseline_id) as BaselineRow | undefined;
    const sourceResource = baseline ? deps.store.resources.resourceInstance(job.source_resource_id) : null;
    const target = deps.store.resources.resourceInstance(job.target_resource_id);
    if (!baseline || !sourceResource || !target || target.state === "failed" || !target.restorePending ||
        sourceResource.state === "failed" || sourceResource.desired !== "running") {
      if (target && target.restorePending) deps.store.resources.failRestore(target.id, "PITR restore source or target is unavailable");
      deps.store.db.prepare("UPDATE pitr_restores SET status = 'failed', completed_at = ?, error = ? WHERE id = ? AND status = 'queued'").run(Date.now(), "PITR restore source or target is unavailable", job.id);
      audit(deps, "pitr.restore_failed", job.id);
      return;
    }
    // A new target is intentionally masked (`restore_pending`) while its
    // ordinary resource operation creates and health-checks PostgreSQL. A
    // recovery tick must not turn that expected transient into a permanent
    // failed restore; a later tick runs after both private containers exist.
    if (!sourceResource.containerId || !target.containerId || sourceResource.state !== "running" || target.state !== "running") return;
    const sourceEnvironment = deps.store.environment(sourceResource.environmentId);
    const targetEnvironment = deps.store.environment(target.environmentId);
    if (!sourceEnvironment || !targetEnvironment || sourceEnvironment.projectId !== job.project_id || targetEnvironment.projectId !== job.project_id ||
        !sourceResource.pitrEnabled || sourceResource.environmentId === target.environmentId) {
      deps.store.resources.failRestore(target.id, "PITR restore is not permitted for these resources");
      deps.store.db.prepare("UPDATE pitr_restores SET status = 'failed', completed_at = ?, error = ? WHERE id = ? AND status = 'queued'").run(Date.now(), "PITR restore is not permitted for these resources", job.id);
      audit(deps, "pitr.restore_failed", job.id);
      return;
    }
    deps.store.db.prepare("UPDATE pitr_restores SET status = 'running' WHERE id = ? AND status = 'queued'").run(job.id);
    const context: PlatformContext = {
      ...deps,
      projectId: job.project_id,
      environmentId: job.source_environment_id,
      groupId: job.source_environment_id,
      owner: true,
    };
    try {
      const output = await deps.agent.platform("recovery", "pitr-restore", {
        restoreId: job.id,
        baselineId: job.baseline_id,
        targetTime: job.target_time,
        source: sourceInput(context, sourceResource),
        target: sourceInput({ ...context, environmentId: target.environmentId }, target),
      });
      deps.store.db.exec("SAVEPOINT knotplane_pitr_complete");
      try {
        deps.store.resources.setRestorePending(target.id, false);
        deps.store.db.prepare("UPDATE pitr_restores SET status = 'succeeded', completed_at = ?, error = NULL WHERE id = ? AND status = 'running'").run(Date.now(), job.id);
        deps.store.db.exec("RELEASE SAVEPOINT knotplane_pitr_complete");
      } catch (error) {
        deps.store.db.exec("ROLLBACK TO SAVEPOINT knotplane_pitr_complete; RELEASE SAVEPOINT knotplane_pitr_complete");
        throw error;
      }
      audit(deps, "pitr.restore_completed", job.id, JSON.stringify({ output: output && typeof output === "object" ? "verified" : "completed" }));
    } catch {
      deps.store.resources.failRestore(target.id, "PITR restore failed");
      deps.store.db.prepare("UPDATE pitr_restores SET status = 'failed', completed_at = ?, error = ? WHERE id = ? AND status = 'running'").run(Date.now(), "PITR restore failed", job.id);
      audit(deps, "pitr.restore_failed", job.id);
    }
  } finally {
    activeStores.delete(deps.store);
  }
}
