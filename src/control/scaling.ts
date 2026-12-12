import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";
import { Groups } from "./groups.ts";
import type { ServiceRow } from "./store.ts";
import type { ServiceSpec } from "./types.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maximumReplicas = 16;

type Row = Record<string, unknown>;
type ScalePolicy = {
  serviceId: string;
  replicas: number;
  idleMs: number | null;
  updatedAt: number;
};

// Control's periodic reconciliation and an owner action can arrive together.
// Serialize per service (not globally) so a stale tick cannot re-create a
// proxy after remove has selected the ordinary direct-route transition.
const serviceWriters = new WeakMap<object, Map<string, Promise<void>>>();

function serializeService<T>(store: PlatformDeps["store"], serviceId: string, operation: () => Promise<T>): Promise<T> {
  const owner = store as object;
  let writers = serviceWriters.get(owner);
  if (!writers) {
    writers = new Map();
    serviceWriters.set(owner, writers);
  }
  const prior = writers.get(serviceId) ?? Promise.resolve();
  let release!: () => void;
  const reservation = new Promise<void>((resolve) => { release = resolve; });
  const tail = prior.catch(() => undefined).then(() => reservation);
  writers.set(serviceId, tail);
  return prior.catch(() => undefined).then(operation).finally(() => {
    release();
    if (writers.get(serviceId) === tail) writers.delete(serviceId);
  });
}

function record(value: unknown): Row {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Input must be an object");
  return value as Row;
}

function integer(value: unknown, name: string, minimum: number, maximum: number): number {
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum)
    throw new Error(`${name} is invalid`);
  return value as number;
}

function policy(row: Row): ScalePolicy {
  return {
    serviceId: String(row.service_id),
    replicas: Number(row.replicas),
    idleMs: row.idle_ms === null ? null : Number(row.idle_ms),
    updatedAt: Number(row.updated_at),
  };
}

export function install(store: PlatformDeps["store"]): void {
  // Scaling also supports direct control-domain use in local tooling and
  // focused tests. Ensure Group schema and legacy cleanup backfill exist
  // before any policy or lifecycle query touches platform_groups.
  new Groups(store);
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS scale_policies (
      service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id),
      environment_id TEXT NOT NULL REFERENCES environments(id),
      group_id TEXT NOT NULL,
      revision_id TEXT NOT NULL,
      replicas INTEGER NOT NULL CHECK(replicas BETWEEN 0 AND 16),
      idle_ms INTEGER,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scale_policies_scope ON scale_policies(environment_id, group_id);
  `);
  const columns = store.db.prepare("PRAGMA table_info(scale_policies)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "revision_id"))
    store.db.exec("ALTER TABLE scale_policies ADD COLUMN revision_id TEXT NOT NULL DEFAULT ''");
}

function service(context: PlatformContext, serviceId: string): ServiceRow {
  if (!uuid.test(serviceId)) throw new Error("serviceId must be a UUID");
  const publicService = context.store.state().services.find((item) => item.id === serviceId);
  if (!publicService || publicService.environmentId !== context.environmentId)
    throw new Error("Service was not found in this environment");
  if (publicService.kind !== "web" || !publicService.port || publicService.domains.length === 0)
    throw new Error("Only public web services can scale");
  const row = context.store.db.prepare("SELECT spec_json FROM revisions WHERE id = ?").get(publicService.revisionId) as { spec_json: string } | undefined;
  if (!row) throw new Error("Service revision was not found");
  let spec: ServiceSpec;
  try { spec = JSON.parse(row.spec_json) as ServiceSpec; }
  catch { throw new Error("Service revision is invalid"); }
  if (!spec.source || spec.kind !== "web" || spec.port !== publicService.port)
    throw new Error("Service revision is invalid");
  return { ...publicService, projectId: context.projectId, spec } as ServiceRow;
}

function hasInboundPrivateLink(context: PlatformContext, publicService: ServiceRow): boolean {
  // Scaling to zero would make an internal caller wait behind the public wake
  // proxy. Keep that path explicit until an authenticated private wake route is
  // available. This is checked only when enabling a policy: removal must
  // always remain possible so it can restore the direct public route.
  if (context.store.db.prepare("SELECT r.spec_json FROM services s JOIN revisions r ON r.id = s.revision_id WHERE s.environment_id = ? AND s.id <> ?").all(context.environmentId, publicService.id)
    .some((candidate) => Object.values(JSON.parse(String((candidate as { spec_json: string }).spec_json)).links ?? {}).includes(publicService.name)))
    return true;
  return false;
}

function agentInput(context: PlatformContext, current: ServiceRow): Record<string, unknown> {
  return {
    instanceId: context.store.instanceId(), projectId: context.projectId,
    environmentId: context.environmentId, serviceId: current.id, revisionId: current.revisionId,
    ...(current.name.match(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/) ? { serviceName: current.name } : {}),
    source: current.spec.source, kind: "web", port: current.spec.port,
    domains: current.spec.domains, env: context.store.runtimeFor(current), limits: current.spec.limits,
    desired: "running",
  };
}

function validatePolicy(input: Row): { replicas: number; idleMs: number | null } {
  const replicas = integer(input.replicas, "replicas", 0, maximumReplicas);
  const idleMs = input.idleMs === undefined || input.idleMs === null
    ? null
    : integer(input.idleMs, "idleMs", 30_000, 30 * 24 * 60 * 60 * 1_000);
  if (replicas === 0 && idleMs === null)
    throw new Error("idleMs is required when replicas is zero");
  return { replicas, idleMs };
}

function explicitGroupIsActive(context: PlatformContext): boolean {
  const groups = new Groups(context.store);
  // The Environment itself is the only implicit Group. Any other identifier
  // must resolve to a live explicit Group, including callers that invoke the
  // domain directly instead of coming through Platform.ownerContext.
  if (context.groupId === context.environmentId) return true;
  const group = groups.get(context.groupId);
  return group !== null && group.environmentId === context.environmentId;
}

function policyStillMatches(store: PlatformDeps["store"], snapshot: Row): boolean {
  const current = store.db.prepare("SELECT group_id, revision_id, replicas, idle_ms FROM scale_policies WHERE service_id = ?").get(String(snapshot.service_id)) as Row | undefined;
  return Boolean(current &&
    String(current.group_id) === String(snapshot.group_id) &&
    String(current.revision_id) === String(snapshot.revision_id) &&
    Number(current.replicas) === Number(snapshot.replicas) &&
    (current.idle_ms === null ? null : Number(current.idle_ms)) === (snapshot.idle_ms === null ? null : Number(snapshot.idle_ms)));
}

function scopedService(deps: PlatformDeps, row: Row): { context: PlatformContext; service: ServiceRow } | null {
  const environment = deps.store.environment(String(row.environment_id));
  const summary = deps.store.state().services.find((item) => item.id === String(row.service_id));
  if (!environment || !summary || summary.kind !== "web") return null;
  const revision = deps.store.db.prepare("SELECT spec_json FROM revisions WHERE id = ?").get(summary.revisionId) as { spec_json: string } | undefined;
  if (!revision) throw new Error("Scale policy service revision is unavailable");
  let spec: ServiceSpec;
  try { spec = JSON.parse(revision.spec_json) as ServiceSpec; }
  catch { throw new Error("Scale policy service revision is invalid"); }
  if (!spec.source || spec.kind !== "web" || !spec.port) throw new Error("Scale policy service revision is invalid");
  return {
    context: { ...deps, environmentId: environment.id, projectId: environment.projectId, groupId: String(row.group_id), owner: true },
    service: { ...summary, projectId: environment.projectId, spec } as ServiceRow,
  };
}

/**
 * Removes policies owned by a deleted Group only after the Agent has restored
 * the ordinary route and service reconciliation has been requested. Keeping
 * the row on either failure lets Platform's durable cleanup queue retry it.
 */
export async function cleanupGroup(deps: PlatformDeps, groupId: string): Promise<void> {
  install(deps.store);
  const policies = deps.store.db.prepare("SELECT service_id, project_id, environment_id, group_id, revision_id, replicas, idle_ms FROM scale_policies WHERE group_id = ? ORDER BY service_id").all(groupId) as Row[];
  for (const snapshot of policies) {
    await serializeService(deps.store, String(snapshot.service_id), async () => {
      // Re-read after acquiring the service writer. A different active Group
      // may have configured this service while this cleanup was waiting.
      const current = deps.store.db.prepare("SELECT service_id, project_id, environment_id, group_id, revision_id, replicas, idle_ms FROM scale_policies WHERE service_id = ? AND group_id = ?").get(String(snapshot.service_id), groupId) as Row | undefined;
      if (!current) return;
      const scoped = scopedService(deps, current);
      if (!scoped) {
        deps.store.db.prepare("DELETE FROM scale_policies WHERE service_id = ? AND group_id = ?").run(String(current.service_id), groupId);
        return;
      }
      await deps.agent.platform("scaling", "remove", { request: agentInput(scoped.context, scoped.service) });
      await deps.agent.reconcile(agentInput(scoped.context, scoped.service) as never);
      // Do not delete a policy reconfigured by another Group after the Agent
      // work completed. That later Group now owns the next lifecycle action.
      deps.store.db.prepare("DELETE FROM scale_policies WHERE service_id = ? AND group_id = ?").run(String(current.service_id), groupId);
    });
  }
}

export async function execute(context: PlatformContext, domain: string, action: string, raw: Record<string, unknown>): Promise<unknown> {
  if (domain !== "scale") throw new Error("Scaling domain is unsupported");
  if (!context.owner) throw new Error("Scaling policies require an owner session");
  install(context.store);
  const input = record(raw);
  if (action === "list") {
    return (context.store.db.prepare("SELECT service_id, replicas, idle_ms, updated_at FROM scale_policies WHERE environment_id = ? AND group_id = ? ORDER BY updated_at DESC").all(context.environmentId, context.groupId) as Row[]).map(policy);
  }
  const serviceId = typeof input.serviceId === "string" ? input.serviceId : "";
  const current = service(context, serviceId);
  return serializeService(context.store, current.id, async () => {
  if (action === "configure") {
    if (!explicitGroupIsActive(context)) throw new Error("Group is unavailable in this environment");
    if (hasInboundPrivateLink(context, current))
      throw new Error("A service with private links cannot use the scale policy");
    const next = validatePolicy(input);
    const now = Date.now();
    // The Agent proves every candidate and atomically publishes the wake route
    // before this durable policy is recorded. A rejected rollout leaves the
    // previous policy/status intact.
    const result = await context.agent.platform("scaling", "sync", { request: agentInput(context, current), ...next });
    // A Group can expire or be deleted while its Agent sync is in flight.
    // Do not persist a new policy for that now-inactive owner. Ask the Agent
    // to restore the direct route, and leave a durable task for any transient
    // Agent/reconciler failure.
    if (!explicitGroupIsActive(context)) {
      const groups = new Groups(context.store);
      // Persist a reclaimable marker before the compensating Agent call. If
      // that call fails, the Group cleanup queue has enough information to
      // retry instead of leaving an untracked wake proxy behind.
      context.store.db.prepare(`INSERT INTO scale_policies(service_id,project_id,environment_id,group_id,revision_id,replicas,idle_ms,updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(service_id) DO UPDATE SET group_id = excluded.group_id, revision_id = excluded.revision_id, replicas = excluded.replicas, idle_ms = excluded.idle_ms, updated_at = excluded.updated_at`)
        .run(current.id, context.projectId, context.environmentId, context.groupId, current.revisionId, next.replicas, next.idleMs, now);
      groups.queueInactiveScalingCleanup();
      try {
        await context.agent.platform("scaling", "remove", { request: agentInput(context, current) });
        await context.agent.reconcile(agentInput(context, current) as never);
        context.store.db.prepare("DELETE FROM scale_policies WHERE service_id = ? AND group_id = ?").run(current.id, context.groupId);
      } finally {
        groups.queueInactiveScalingCleanup();
      }
      throw new Error("Group is unavailable in this environment");
    }
    context.store.db.prepare(`INSERT INTO scale_policies(service_id,project_id,environment_id,group_id,revision_id,replicas,idle_ms,updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(service_id) DO UPDATE SET group_id = excluded.group_id, revision_id = excluded.revision_id, replicas = excluded.replicas, idle_ms = excluded.idle_ms, updated_at = excluded.updated_at`)
      .run(current.id, context.projectId, context.environmentId, context.groupId, current.revisionId, next.replicas, next.idleMs, now);
    return { ...next, serviceId: current.id, updatedAt: now, status: result };
  }
  if (action === "status") {
    const currentPolicy = context.store.db.prepare("SELECT service_id, replicas, idle_ms, updated_at FROM scale_policies WHERE service_id = ? AND environment_id = ? AND group_id = ?").get(current.id, context.environmentId, context.groupId) as Row | undefined;
    if (!currentPolicy) return null;
    return context.agent.platform("scaling", "status", { serviceId: current.id });
  }
  if (action === "remove") {
    const prior = context.store.db.prepare("SELECT 1 FROM scale_policies WHERE service_id = ? AND environment_id = ? AND group_id = ?").get(current.id, context.environmentId, context.groupId);
    if (!prior) return { serviceId: current.id, removed: false };
    await context.agent.platform("scaling", "remove", { request: agentInput(context, current) });
    context.store.db.prepare("DELETE FROM scale_policies WHERE service_id = ?").run(current.id);
    // Restore the ordinary direct route and ensure the primary is running.
    await context.agent.reconcile(agentInput(context, current) as never);
    return { serviceId: current.id, removed: true };
  }
  throw new Error("Scaling action is unsupported");
  });
}

export async function tick(deps: PlatformDeps): Promise<void> {
  install(deps.store);
  const rows = deps.store.db.prepare("SELECT service_id, project_id, environment_id, group_id, revision_id, replicas, idle_ms FROM scale_policies ORDER BY updated_at").all() as Row[];
  for (const row of rows) {
    await serializeService(deps.store, String(row.service_id), async () => {
    // The row snapshot can outlive an owner removal or a reconfiguration by a
    // different Group. Do not mutate the Agent from stale policy data.
    if (!policyStillMatches(deps.store, row)) return;
    // Environment-default policies use the Environment id as group_id and do
    // not have a platform_groups row. Explicit inactive Groups stay inert
    // until their durable cleanup task removes the policy.
    const explicitGroup = deps.store.db.prepare("SELECT 1 FROM platform_groups WHERE id = ?").get(String(row.group_id));
    if (explicitGroup && !new Groups(deps.store).get(String(row.group_id))) return;
    const environment = deps.store.environment(String(row.environment_id));
    const serviceRow = deps.store.state().services.find((item) => item.id === String(row.service_id));
    if (!environment || environment.closedAt || (environment.expiresAt !== null && environment.expiresAt <= Date.now())) {
      if (serviceRow) {
        const revision = deps.store.db.prepare("SELECT spec_json FROM revisions WHERE id = ?").get(serviceRow.revisionId) as { spec_json: string } | undefined;
        if (revision) {
          const spec = JSON.parse(revision.spec_json) as ServiceSpec;
          const full = { ...serviceRow, projectId: String(row.project_id), spec } as ServiceRow;
          await deps.agent.platform("scaling", "remove", { request: agentInput({ ...deps, environmentId: String(row.environment_id), projectId: String(row.project_id), groupId: String(row.group_id), owner: true }, full) }).catch(() => undefined);
        }
      }
      deps.store.db.prepare("DELETE FROM scale_policies WHERE service_id = ?").run(String(row.service_id));
      return;
    }
    if (!serviceRow || serviceRow.kind !== "web") {
      deps.store.db.prepare("DELETE FROM scale_policies WHERE service_id = ?").run(String(row.service_id));
      return;
    }
    const revision = deps.store.db.prepare("SELECT spec_json FROM revisions WHERE id = ?").get(serviceRow.revisionId) as { spec_json: string } | undefined;
    if (!revision) return;
    const spec = JSON.parse(revision.spec_json) as ServiceSpec;
    const full = { ...serviceRow, projectId: environment.projectId, spec } as ServiceRow;
    if (serviceRow.desired !== "running") {
      await deps.agent.platform("scaling", "remove", { request: agentInput({ ...deps, environmentId: environment.id, projectId: environment.projectId, groupId: String(row.group_id), owner: true }, full) }).catch(() => undefined);
      deps.store.db.prepare("DELETE FROM scale_policies WHERE service_id = ?").run(String(row.service_id));
      return;
    }
    const reported = await deps.agent.platform("scaling", "status", { serviceId: full.id }).catch(() => null) as { revisionId?: unknown } | null;
    if (!reported || reported.revisionId !== full.revisionId) {
      const synced = await deps.agent.platform("scaling", "sync", {
        request: agentInput({ ...deps, environmentId: environment.id, projectId: environment.projectId, groupId: String(row.group_id), owner: true }, full),
        replicas: Number(row.replicas), idleMs: row.idle_ms === null ? null : Number(row.idle_ms),
      }).then(() => true, () => false);
      if (synced)
        deps.store.db.prepare("UPDATE scale_policies SET revision_id = ?, updated_at = ? WHERE service_id = ?").run(full.revisionId, Date.now(), full.id);
    }
    });
  }
  await deps.agent.platform("scaling", "tick", {}).catch(() => undefined);
}
