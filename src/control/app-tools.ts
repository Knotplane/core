import { randomUUID } from "node:crypto";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";
import { Groups } from "./groups.ts";

type Row = Record<string, unknown>;
type ToolRow = {
  id: string; project_id: string; environment_id: string; group_id: string;
  name: string; worker_id: string; target_domain: string; target_action: string;
  target_resource_id: string; revoked_at: number | null; expires_at: number; created_at: number;
};
export type AppToolInvocation = {
  tool: { id: string; name: string; sourceGroupId: string; expiresAt: number };
  domain: string; action: string; input: Row;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const namePattern = /^[a-z][a-z0-9-]{0,62}$/;
const allowedTargets = new Set([
  "databases.select", "databases.getRow", "databases.export",
  "documents.get", "documents.export", "buckets.get", "buckets.export",
]);
const reserved = new Set(["resourceId", "environmentId", "projectId", "groupId", "targetDomain", "targetAction", "toolId", "approval", "token", "credentials", "secret", "action"]);

function object(value: unknown, label: string): Row {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Row;
}
function text(value: unknown, label: string, maximum = 256): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum) throw new Error(`${label} is invalid`);
  return value;
}
function id(value: unknown, label: string): string {
  const result = text(value, label, 64);
  if (!uuid.test(result)) throw new Error(`${label} must be a UUID`);
  return result;
}
function expiry(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < Date.now() + 60_000 || (value as number) > Date.now() + 30 * 86_400_000) throw new Error("expiresAt must be between one minute and 30 days");
  return value as number;
}
function present(row: ToolRow) {
  return { id: row.id, name: row.name, workerId: row.worker_id, sourceGroupId: row.group_id, targetDomain: row.target_domain, targetAction: row.target_action, targetResourceId: row.target_resource_id, status: row.revoked_at === null ? "active" : "revoked", expiresAt: row.expires_at, createdAt: row.created_at };
}
function audit(context: PlatformContext, action: string, target: string, detail: string | null): void {
  context.store.db.prepare("INSERT INTO audit_events(id, actor, action, target_id, detail, created_at) VALUES (?, 'platform', ?, ?, ?, ?)").run(randomUUID(), action, target, detail, Date.now());
}

export function install(store: PlatformDeps["store"]): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS platform_app_tools (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, environment_id TEXT NOT NULL REFERENCES environments(id),
      group_id TEXT NOT NULL REFERENCES platform_groups(id), name TEXT NOT NULL, worker_id TEXT NOT NULL,
      target_domain TEXT NOT NULL, target_action TEXT NOT NULL, target_resource_id TEXT NOT NULL,
      revoked_at INTEGER, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(group_id, name)
    );
    CREATE INDEX IF NOT EXISTS platform_app_tools_environment ON platform_app_tools(environment_id, expires_at);
  `);
}

export async function execute(context: PlatformContext, _domain: string, action: string, raw: Row): Promise<unknown> {
  install(context.store);
  if (action === "list") {
    if (!context.owner) throw new Error("Only the environment owner can list application tools");
    return (context.store.db.prepare("SELECT * FROM platform_app_tools WHERE environment_id = ? AND group_id = ? ORDER BY name").all(context.environmentId, context.groupId) as ToolRow[]).map(present);
  }
  if (action === "create") {
    if (!context.owner) throw new Error("Only the environment owner can register an application tool");
    const name = text(raw.name, "name", 63); if (!namePattern.test(name)) throw new Error("name is invalid");
    const workerId = id(raw.workerId, "workerId");
    const targetDomain = text(raw.targetDomain, "targetDomain", 32), targetAction = text(raw.targetAction, "targetAction", 32);
    if (!allowedTargets.has(`${targetDomain}.${targetAction}`)) throw new Error("Application tool target is not read-only or supported");
    const targetResourceId = id(raw.targetResourceId, "targetResourceId");
    const worker = context.store.db.prepare("SELECT 1 FROM runtime_workers WHERE id = ? AND environment_id = ? AND group_id = ? AND trusted = 1 AND status = 'ready' AND expires_at > ?").get(workerId, context.environmentId, context.groupId, Date.now());
    if (!worker) throw new Error("Application tool worker is unavailable");
    const resource = context.store.db.prepare("SELECT 1 FROM platform_data_resources WHERE id = ? AND domain = ? AND environment_id = ? AND group_id = ? AND (expires_at IS NULL OR expires_at > ?)").get(targetResourceId, targetDomain, context.environmentId, context.groupId, Date.now());
    if (!resource) throw new Error("Application tool target resource is unavailable");
    const item: ToolRow = { id: randomUUID(), project_id: context.projectId, environment_id: context.environmentId, group_id: context.groupId, name, worker_id: workerId, target_domain: targetDomain, target_action: targetAction, target_resource_id: targetResourceId, revoked_at: null, expires_at: expiry(raw.expiresAt), created_at: Date.now() };
    context.store.db.prepare("INSERT INTO platform_app_tools(id,project_id,environment_id,group_id,name,worker_id,target_domain,target_action,target_resource_id,revoked_at,expires_at,created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)").run(item.id, item.project_id, item.environment_id, item.group_id, item.name, item.worker_id, item.target_domain, item.target_action, item.target_resource_id, item.expires_at, item.created_at);
    audit(context, "platform.app-tool.created", item.id, JSON.stringify({ name, workerId, target: `${targetDomain}.${targetAction}` }));
    return present(item);
  }
  if (action === "revoke") {
    if (!context.owner) throw new Error("Only the environment owner can revoke an application tool");
    const toolId = id(raw.toolId, "toolId");
    const tool = context.store.db.prepare("SELECT * FROM platform_app_tools WHERE id = ? AND environment_id = ? AND group_id = ?").get(toolId, context.environmentId, context.groupId) as ToolRow | undefined;
    if (!tool) throw new Error("Application tool was not found");
    if (context.store.db.prepare("UPDATE platform_app_tools SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(Date.now(), toolId).changes !== 1) throw new Error("Application tool is unavailable");
    audit(context, "platform.app-tool.revoked", toolId, null);
    return { ...present(tool), status: "revoked" };
  }
  throw new Error("Application tool action is unsupported");
}

/** Direct invocation is useful for an owner or a capability bearing exactly
 * app-tools.invoke. A cross-group caller also needs the matching read share. */
export function prepareInvocation(context: PlatformContext, raw: Row): AppToolInvocation {
  const item = available(context, id(raw.toolId, "toolId"));
  authorizeResource(context, item);
  const payload = validatePayload(item.target_domain, item.target_action, raw.input);
  audit(context, "platform.app-tool.invoked", item.id, JSON.stringify({ callerGroupId: context.groupId, target: `${item.target_domain}.${item.target_action}` }));
  return invocation(item, payload);
}

/** A Worker can request only the named tool explicitly registered for its own
 * ID. It cannot select a different resource, action, or worker. */
export function prepareWorkerInvocation(context: PlatformContext, workerId: string, raw: unknown): AppToolInvocation | null {
  install(context.store);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const output = raw as Row;
  if (output.toolIntent === undefined) return null;
  const request = object(output.toolIntent, "toolIntent");
  const name = text(request.name, "toolIntent.name", 63); if (!namePattern.test(name)) throw new Error("toolIntent.name is invalid");
  const row = context.store.db.prepare("SELECT * FROM platform_app_tools WHERE environment_id = ? AND group_id = ? AND worker_id = ? AND name = ?").get(context.environmentId, context.groupId, id(workerId, "workerId"), name) as ToolRow | undefined;
  if (!row) throw new Error("Application tool is unavailable to this worker");
  const item = available(context, row.id);
  const payload = validatePayload(item.target_domain, item.target_action, request.input);
  audit(context, "platform.app-tool.invoked", item.id, JSON.stringify({ callerGroupId: context.groupId, workerId, target: `${item.target_domain}.${item.target_action}` }));
  return invocation(item, payload);
}

function available(context: PlatformContext, toolId: string): ToolRow {
  install(context.store);
  const item = context.store.db.prepare("SELECT * FROM platform_app_tools WHERE id = ? AND environment_id = ?").get(toolId, context.environmentId) as ToolRow | undefined;
  if (!item || item.revoked_at !== null || item.expires_at <= Date.now()) throw new Error("Application tool is unavailable");
  if (!allowedTargets.has(`${item.target_domain}.${item.target_action}`)) throw new Error("Application tool target is invalid");
  const source = new Groups(context.store).get(item.group_id);
  if (!source || source.environmentId !== context.environmentId) throw new Error("Application tool source group is unavailable");
  const worker = context.store.db.prepare("SELECT 1 FROM runtime_workers WHERE id = ? AND environment_id = ? AND group_id = ? AND trusted = 1 AND status = 'ready' AND expires_at > ?").get(item.worker_id, context.environmentId, item.group_id, Date.now());
  const resource = context.store.db.prepare("SELECT 1 FROM platform_data_resources WHERE id = ? AND domain = ? AND environment_id = ? AND group_id = ? AND (expires_at IS NULL OR expires_at > ?)").get(item.target_resource_id, item.target_domain, context.environmentId, item.group_id, Date.now());
  if (!worker || !resource) throw new Error("Application tool target is unavailable");
  return item;
}
function authorizeResource(context: PlatformContext, item: ToolRow): void {
  if (context.groupId === item.group_id) return;
  if (!new Groups(context.store).authorizeSharedResource(context.groupId, item.target_domain, item.target_resource_id, `${item.target_domain}.${item.target_action}`)) throw new Error("Application tool target is not shared with this group");
}
function invocation(item: ToolRow, payload: Row): AppToolInvocation {
  return { tool: { id: item.id, name: item.name, sourceGroupId: item.group_id, expiresAt: item.expires_at }, domain: item.target_domain, action: item.target_action, input: { ...payload, resourceId: item.target_resource_id } };
}
function validatePayload(domain: string, action: string, value: unknown): Row {
  const payload = object(value, "toolIntent.input");
  for (const key of Object.keys(payload)) if (reserved.has(key)) throw new Error("Application tool input contains a reserved field");
  const allowed = domain === "databases" && action === "select" ? new Set(["kind", "limit"])
    : domain === "databases" && action === "getRow" ? new Set(["id"])
    : (domain === "documents" || domain === "buckets") && action === "get" ? new Set(["key"])
    : action === "export" ? new Set<string>() : null;
  if (!allowed || Object.keys(payload).some((key) => !allowed.has(key))) throw new Error("Application tool input is invalid");
  if (domain === "databases" && action === "select") {
    if (payload.kind !== undefined && (typeof payload.kind !== "string" || !/^[a-z][a-z0-9_-]{0,62}$/.test(payload.kind))) throw new Error("Application tool input kind is invalid");
    if (payload.limit !== undefined && (!Number.isInteger(payload.limit) || (payload.limit as number) < 1 || (payload.limit as number) > 1000)) throw new Error("Application tool input limit is invalid");
  }
  const key = action === "getRow" ? "id" : action === "get" ? "key" : undefined;
  if (key && (typeof payload[key] !== "string" || String(payload[key]).length === 0)) throw new Error("Application tool input key is invalid");
  return payload;
}

export async function tick(deps: PlatformDeps): Promise<void> {
  install(deps.store);
  const now = Date.now();
  deps.store.db.prepare("UPDATE platform_app_tools SET revoked_at = ? WHERE revoked_at IS NULL AND expires_at <= ?").run(now, now);
  deps.store.db.prepare("DELETE FROM platform_app_tools WHERE group_id IN (SELECT id FROM platform_groups WHERE state <> 'active')").run();
}

export function cleanupGroup(store: PlatformDeps["store"], groupId: string): void {
  store.db.prepare("DELETE FROM platform_app_tools WHERE group_id = ?").run(groupId);
}
