import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Store } from "./store.ts";

const uuid = /^[0-9a-f-]{36}$/;
const safeName = /^[a-z][a-z0-9-]{0,62}$/;
const serviceAudience = /^service:([0-9a-f-]{36})$/;
const safeOperation = /^[a-z][A-Za-z0-9-]{0,62}\.[a-z][A-Za-z0-9-]{0,62}$/;
const digest = (value: string): string => createHash("sha256").update(value).digest("base64url");

export interface PlatformGroup {
  id: string;
  environmentId: string;
  name: string;
  expiresAt: number | null;
  pinned: boolean;
  state: "active" | "deleting" | "deleted";
  createdAt: number;
  maxResources: number;
}

export interface Capability {
  id: string;
  groupId: string;
  environmentId: string;
  audience: string;
  operations: string[];
  expiresAt: number;
}

export interface GroupCleanupTask {
  groupId: string;
  adapter: "data-plane" | "automation" | "runtime" | "extensions" | "scaling" | "app-tools" | "s3-storage" | "route-policies" | "event-streams" | "config-services" | "ai-services" | "media-tools";
  attempts: number;
}

const cleanupAdapters = ["data-plane", "automation", "runtime", "extensions", "scaling", "app-tools", "s3-storage", "route-policies", "event-streams", "config-services", "ai-services", "media-tools"] as const;
const cleanupAdapterCheck = cleanupAdapters.map((adapter) => `'${adapter}'`).join(",");
const initializedGroupStores = new WeakSet<Store>();

/** A Group defines lifetime and capability scope. It is not OS isolation. */
export class Groups {
  private readonly store: Store;
  constructor(store: Store) {
    this.store = store;
    store.db.exec("CREATE TABLE IF NOT EXISTS platform_groups (id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), name TEXT NOT NULL, expires_at INTEGER, pinned INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL CHECK(state IN ('active','deleting','deleted')), created_at INTEGER NOT NULL, UNIQUE(environment_id, name)); CREATE TABLE IF NOT EXISTS platform_group_members (group_id TEXT NOT NULL REFERENCES platform_groups(id), resource_kind TEXT NOT NULL, resource_id TEXT NOT NULL, ownership TEXT NOT NULL CHECK(ownership IN ('owned','shared','external')), created_at INTEGER NOT NULL, PRIMARY KEY(group_id, resource_kind, resource_id)); CREATE TABLE IF NOT EXISTS platform_capabilities (id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES platform_groups(id), environment_id TEXT NOT NULL REFERENCES environments(id), audience TEXT NOT NULL, operations_json TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL, revoked_at INTEGER, created_at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS platform_capabilities_token ON platform_capabilities(token_hash, expires_at);");
    store.db.exec(`CREATE TABLE IF NOT EXISTS platform_group_grants (id TEXT PRIMARY KEY, source_group_id TEXT NOT NULL REFERENCES platform_groups(id), target_group_id TEXT NOT NULL REFERENCES platform_groups(id), resource_kind TEXT NOT NULL, resource_id TEXT NOT NULL, operations_json TEXT NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER, created_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS platform_group_quotas (group_id TEXT PRIMARY KEY REFERENCES platform_groups(id), max_resources INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS platform_group_cleanup (group_id TEXT NOT NULL REFERENCES platform_groups(id), adapter TEXT NOT NULL CHECK(adapter IN (${cleanupAdapterCheck})), state TEXT NOT NULL CHECK(state IN ('pending','failed','completed')), attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(group_id, adapter));`);
    this.migrateCleanupAdapters();
    if (!initializedGroupStores.has(store)) {
      this.queueMissingCleanupAdapters();
      this.queueInactiveScalingCleanup();
      store.db.exec("INSERT OR IGNORE INTO platform_group_quotas(group_id, max_resources) SELECT id, 1000 FROM platform_groups;");
      if (!store.db.isTransaction) initializedGroupStores.add(store);
    }
  }

  assertActiveEnvironment(environmentId: string): { projectId: string; protected: boolean } {
    if (!uuid.test(environmentId)) throw new Error("Environment is invalid");
    const environment = this.store.environment(environmentId);
    if (!environment) throw new Error("Environment not found");
    if (environment.closedAt || (environment.expiresAt !== null && environment.expiresAt <= Date.now())) throw new Error("Environment is inactive");
    return { projectId: environment.projectId, protected: environment.protected };
  }

  list(environmentId: string): PlatformGroup[] {
    const now = Date.now();
    return (this.store.db.prepare("SELECT g.id, g.environment_id, g.name, g.expires_at, g.pinned, g.state, g.created_at, COALESCE(q.max_resources, 1000) AS max_resources FROM platform_groups g LEFT JOIN platform_group_quotas q ON q.group_id = g.id WHERE g.environment_id = ? AND g.state = 'active' AND (g.expires_at IS NULL OR g.expires_at > ?) ORDER BY g.created_at DESC").all(environmentId, now) as Array<Record<string, unknown>>).map((row) => this.group(row));
  }

  get(id: string): PlatformGroup | null {
    if (!uuid.test(id)) return null;
    const row = this.row(id);
    return row && this.isActive(row) ? this.group(row) : null;
  }

  create(environmentId: string, input: Record<string, unknown>): PlatformGroup {
    this.assertActiveEnvironment(environmentId);
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!safeName.test(name)) throw new Error("Group name must be lowercase DNS-safe text");
    const maxResources = input.maxResources === undefined ? 1_000 : this.maximum(input.maxResources);
    const item: PlatformGroup = { id: randomUUID(), environmentId, name, expiresAt: input.expiresAt === undefined ? null : this.expiry(input.expiresAt), pinned: input.pinned === true, state: "active", createdAt: Date.now(), maxResources };
    try { this.store.db.prepare("INSERT INTO platform_groups(id, environment_id, name, expires_at, pinned, state, created_at) VALUES (?, ?, ?, ?, ?, 'active', ?)").run(item.id, item.environmentId, item.name, item.expiresAt, item.pinned ? 1 : 0, item.createdAt); }
    catch { throw new Error("A group with that name already exists in this environment"); }
    this.store.db.prepare("INSERT INTO platform_group_quotas(group_id, max_resources) VALUES (?, ?)").run(item.id, item.maxResources);
    this.audit("platform.group.created", item.id, JSON.stringify({ environmentId, name, expiresAt: item.expiresAt }));
    return item;
  }

  update(id: string, input: Record<string, unknown>): PlatformGroup {
    const previous = this.require(id);
    const expiresAt = input.expiresAt === undefined ? previous.expiresAt : this.expiry(input.expiresAt);
    const pinned = input.pinned === undefined ? previous.pinned : input.pinned === true;
    this.store.db.prepare("UPDATE platform_groups SET expires_at = ?, pinned = ? WHERE id = ?").run(expiresAt, pinned ? 1 : 0, id);
    this.audit("platform.group.updated", id, JSON.stringify({ expiresAt, pinned }));
    return this.require(id);
  }

  delete(id: string): { group: PlatformGroup; owned: Array<{ kind: string; id: string }> } {
    const row = this.row(id);
    if (!row || !this.isActive(row)) throw new Error("Group not found");
    return this.tombstone(this.group(row));
  }

  private tombstone(current: PlatformGroup): { group: PlatformGroup; owned: Array<{ kind: string; id: string }> } {
    const id = current.id, now = Date.now();
    this.store.db.exec("SAVEPOINT platform_group_delete");
    try {
      this.store.db.prepare("UPDATE platform_groups SET state = 'deleting' WHERE id = ?").run(id);
      this.store.db.prepare("UPDATE platform_capabilities SET revoked_at = ? WHERE group_id = ? AND revoked_at IS NULL").run(now, id);
      this.store.db.prepare("UPDATE platform_group_grants SET revoked_at = ? WHERE (source_group_id = ? OR target_group_id = ?) AND revoked_at IS NULL").run(now, id, id);
      const owned = this.store.db.prepare("SELECT resource_kind, resource_id FROM platform_group_members WHERE group_id = ? AND ownership = 'owned'").all(id) as Array<{ resource_kind: string; resource_id: string }>;
      this.store.db.prepare("DELETE FROM platform_group_members WHERE group_id = ? OR (ownership = 'shared' AND EXISTS (SELECT 1 FROM platform_group_grants g WHERE g.source_group_id = ? AND g.target_group_id = platform_group_members.group_id AND g.resource_kind = platform_group_members.resource_kind AND g.resource_id = platform_group_members.resource_id))").run(id, id);
      const queueCleanup = this.store.db.prepare("INSERT OR IGNORE INTO platform_group_cleanup(group_id, adapter, state, attempts, last_error, created_at, updated_at) VALUES (?, ?, 'pending', 0, NULL, ?, ?)");
      for (const adapter of cleanupAdapters) queueCleanup.run(id, adapter, now, now);
      this.store.db.prepare("UPDATE platform_groups SET state = 'deleted' WHERE id = ?").run(id);
      this.store.db.exec("RELEASE SAVEPOINT platform_group_delete");
      this.audit("platform.group.deleted", id, JSON.stringify({ owned: owned.length }));
      return { group: { ...current, state: "deleted" }, owned: owned.map((row) => ({ kind: row.resource_kind, id: row.resource_id })) };
    } catch (error) { this.store.db.exec("ROLLBACK TO SAVEPOINT platform_group_delete; RELEASE SAVEPOINT platform_group_delete"); throw error; }
  }

  addMember(groupId: string, kind: string, id: string, ownership: "owned" | "shared" | "external" = "owned"): void {
    if (!safeName.test(kind) || !uuid.test(id)) throw new Error("Group member is invalid");
    const group = this.require(groupId);
    if (ownership === "owned") this.assertCapacity(groupId, group);
    this.store.db.prepare("INSERT OR REPLACE INTO platform_group_members(group_id, resource_kind, resource_id, ownership, created_at) VALUES (?, ?, ?, ?, ?)").run(groupId, kind, id, ownership, Date.now());
  }

  assertCapacity(groupId: string, group = this.require(groupId)): void {
    const count = this.store.db.prepare("SELECT count(*) AS count FROM platform_group_members WHERE group_id = ? AND ownership = 'owned'").get(groupId) as { count: number };
    if (count.count >= group.maxResources) throw new Error("Group resource quota exceeded");
  }

  issue(groupId: string, input: Record<string, unknown>): Capability & { token: string } {
    const group = this.require(groupId), audience = typeof input.audience === "string" ? input.audience.trim() : "";
    const operations = Array.isArray(input.operations) ? input.operations : [];
    if (!this.validAudience(group, audience) || operations.length < 1 || operations.length > 64 || operations.some((item) => typeof item !== "string" || !safeOperation.test(item))) throw new Error("Capability audience or operations are invalid");
    const expiresAt = this.expiry(input.expiresAt); if (expiresAt === null) throw new Error("Capability expiry is required");
    const token = "kp_cap_" + randomBytes(32).toString("base64url");
    const item: Capability = { id: randomUUID(), groupId, environmentId: group.environmentId, audience, operations: [...new Set(operations as string[])].sort(), expiresAt };
    this.store.db.prepare("INSERT INTO platform_capabilities(id, group_id, environment_id, audience, operations_json, token_hash, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)").run(item.id, item.groupId, item.environmentId, item.audience, JSON.stringify(item.operations), digest(token), item.expiresAt, Date.now());
    this.audit("platform.capability.issued", item.id, JSON.stringify({ groupId, audience, operations: item.operations, expiresAt }));
    return { ...item, token };
  }

  listCapabilities(groupId: string): Capability[] {
    this.require(groupId);
    return (this.store.db.prepare("SELECT id, group_id, environment_id, audience, operations_json, expires_at FROM platform_capabilities WHERE group_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC").all(groupId, Date.now()) as Array<Record<string, unknown>>).map((row) => this.capability(row));
  }

  revoke(groupId: string, id: string): void {
    this.require(groupId);
    if (!uuid.test(id) || this.store.db.prepare("UPDATE platform_capabilities SET revoked_at = ? WHERE id = ? AND group_id = ? AND revoked_at IS NULL").run(Date.now(), id, groupId).changes !== 1) throw new Error("Capability not found");
    this.audit("platform.capability.revoked", id, null);
  }

  issueShare(sourceGroupId: string, input: Record<string, unknown>): { id: string; targetGroupId: string; resourceId: string; operations: string[]; expiresAt: number } {
    const source = this.require(sourceGroupId);
    const targetGroupId = typeof input.targetGroupId === "string" ? input.targetGroupId : "";
    const target = this.require(targetGroupId);
    const resourceKind = typeof input.resourceKind === "string" ? input.resourceKind : "";
    const resourceId = typeof input.resourceId === "string" ? input.resourceId : "";
    const operations = Array.isArray(input.operations) ? input.operations : [];
    const expiresAt = this.expiry(input.expiresAt);
    if (target.id === source.id || target.environmentId !== source.environmentId || !safeName.test(resourceKind) || !uuid.test(resourceId) || !expiresAt || operations.length < 1 || operations.length > 32 || operations.some((item) => typeof item !== "string" || !safeOperation.test(item))) throw new Error("Resource share is invalid");
    const membership = this.store.db.prepare("SELECT 1 FROM platform_group_members WHERE group_id = ? AND resource_kind = ? AND resource_id = ? AND ownership = 'owned'").get(source.id, resourceKind, resourceId);
    if (!membership) throw new Error("Only an owned resource can be shared");
    const id = randomUUID(), allowed = [...new Set(operations as string[])].sort();
    this.store.db.prepare("INSERT INTO platform_group_grants(id, source_group_id, target_group_id, resource_kind, resource_id, operations_json, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)").run(id, source.id, target.id, resourceKind, resourceId, JSON.stringify(allowed), expiresAt, Date.now());
    this.addMember(target.id, resourceKind, resourceId, "shared");
    this.audit("platform.share.issued", id, JSON.stringify({ sourceGroupId, targetGroupId, resourceKind, resourceId, operations: allowed }));
    return { id, targetGroupId, resourceId, operations: allowed, expiresAt };
  }

  revokeShare(sourceGroupId: string, id: string): void {
    this.require(sourceGroupId);
    const result = this.store.db.prepare("UPDATE platform_group_grants SET revoked_at = ? WHERE id = ? AND source_group_id = ? AND revoked_at IS NULL").run(Date.now(), id, sourceGroupId);
    if (result.changes !== 1) throw new Error("Resource share not found");
    this.audit("platform.share.revoked", id, null);
  }

  authorize(token: string | undefined, environmentId: string, groupId: string, requested: string, audience: string | undefined): Capability | null {
    if (!token || !token.startsWith("kp_cap_") || !uuid.test(groupId) || !safeOperation.test(requested) || !audience) return null;
    const group = this.get(groupId);
    if (!group || group.environmentId !== environmentId || !this.validAudience(group, audience)) return null;
    const tokenHash = digest(token);
    const row = this.store.db.prepare("SELECT id, group_id, environment_id, audience, operations_json, token_hash, expires_at, revoked_at FROM platform_capabilities WHERE token_hash = ?").get(tokenHash) as (Record<string, unknown> & { token_hash: string; revoked_at: number | null }) | undefined;
    if (!row || row.revoked_at !== null || Number(row.expires_at) <= Date.now() || row.group_id !== groupId || row.environment_id !== environmentId || row.audience !== audience || !sameHash(row.token_hash, tokenHash)) return null;
    const capability = this.capability(row); return capability.operations.includes(requested) ? capability : null;
  }

  authorizeSharedResource(targetGroupId: string, kind: string, resourceId: string, requested: string): boolean {
    const target = this.get(targetGroupId);
    if (!target || !safeName.test(kind) || !uuid.test(resourceId) || !safeOperation.test(requested)) return false;
    const row = this.store.db.prepare("SELECT operations_json FROM platform_group_grants g JOIN platform_groups s ON s.id = g.source_group_id WHERE g.target_group_id = ? AND g.resource_kind = ? AND g.resource_id = ? AND g.revoked_at IS NULL AND g.expires_at > ? AND s.state = 'active' AND (s.expires_at IS NULL OR s.expires_at > ?)").get(targetGroupId, kind, resourceId, Date.now(), Date.now()) as { operations_json: string } | undefined;
    if (!row) return false;
    try { const operations = JSON.parse(row.operations_json); return Array.isArray(operations) && operations.includes(requested); } catch { return false; }
  }

  expire(): Array<{ group: PlatformGroup; owned: Array<{ kind: string; id: string }> }> {
    const now = Date.now();
    const rows = this.store.db.prepare("SELECT g.id, g.environment_id, g.name, g.expires_at, g.pinned, g.state, g.created_at, COALESCE(q.max_resources, 1000) AS max_resources FROM platform_groups g LEFT JOIN platform_group_quotas q ON q.group_id = g.id WHERE g.state = 'active' AND g.pinned = 0 AND g.expires_at IS NOT NULL AND g.expires_at <= ?").all(now) as Array<Record<string, unknown>>;
    const deleted = rows.map((row) => this.tombstone(this.group(row)));
    this.queueInactiveScalingCleanup();
    this.store.db.prepare("UPDATE platform_capabilities SET revoked_at = ? WHERE revoked_at IS NULL AND expires_at <= ?").run(now, now);
    return deleted;
  }

  pendingCleanup(): GroupCleanupTask[] {
    return (this.store.db.prepare("SELECT group_id, adapter, attempts FROM platform_group_cleanup WHERE state != 'completed' ORDER BY created_at, adapter").all() as Array<Record<string, unknown>>).map((row) => ({ groupId: String(row.group_id), adapter: row.adapter as GroupCleanupTask["adapter"], attempts: Number(row.attempts) }));
  }

  noteCleanupAttempt(groupId: string, adapter: GroupCleanupTask["adapter"]): void {
    const changed = this.store.db.prepare("UPDATE platform_group_cleanup SET attempts = attempts + 1, state = 'pending', updated_at = ? WHERE group_id = ? AND adapter = ? AND state != 'completed'").run(Date.now(), groupId, adapter).changes;
    if (changed !== 1) throw new Error("Cleanup task not found");
  }

  completeCleanup(groupId: string, adapter: GroupCleanupTask["adapter"]): void {
    this.store.db.prepare("UPDATE platform_group_cleanup SET state = 'completed', last_error = NULL, updated_at = ? WHERE group_id = ? AND adapter = ?").run(Date.now(), groupId, adapter);
  }

  failCleanup(groupId: string, adapter: GroupCleanupTask["adapter"], error: unknown): void {
    const message = error instanceof Error ? error.message : "Cleanup failed";
    this.store.db.prepare("UPDATE platform_group_cleanup SET state = 'failed', last_error = ?, updated_at = ? WHERE group_id = ? AND adapter = ? AND state != 'completed'").run(message.slice(0, 300), Date.now(), groupId, adapter);
  }

  cleanupState(groupId: string): Array<{ adapter: GroupCleanupTask["adapter"]; state: "pending" | "failed" | "completed"; attempts: number }> {
    return (this.store.db.prepare("SELECT adapter, state, attempts FROM platform_group_cleanup WHERE group_id = ? ORDER BY adapter").all(groupId) as Array<Record<string, unknown>>).map((row) => ({ adapter: row.adapter as GroupCleanupTask["adapter"], state: row.state as "pending" | "failed" | "completed", attempts: Number(row.attempts) }));
  }

  /** SQLite cannot extend a CHECK constraint in-place. Keep completed cleanup
   * records while upgrading an existing P2 database so scale policies gain the
   * same durable lifecycle treatment as the other Group-owned resources. */
  private migrateCleanupAdapters(): void {
    const current = this.store.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'platform_group_cleanup'").get() as { sql?: string } | undefined;
    if (!current?.sql || cleanupAdapters.every((adapter) => current.sql!.includes(`'${adapter}'`))) return;
    initializedGroupStores.delete(this.store);
    this.store.db.exec("SAVEPOINT platform_group_cleanup_migration");
    try {
      this.store.db.exec(`ALTER TABLE platform_group_cleanup RENAME TO platform_group_cleanup_legacy; CREATE TABLE platform_group_cleanup (group_id TEXT NOT NULL REFERENCES platform_groups(id), adapter TEXT NOT NULL CHECK(adapter IN (${cleanupAdapterCheck})), state TEXT NOT NULL CHECK(state IN ('pending','failed','completed')), attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(group_id, adapter)); INSERT INTO platform_group_cleanup(group_id, adapter, state, attempts, last_error, created_at, updated_at) SELECT group_id, adapter, state, attempts, last_error, created_at, updated_at FROM platform_group_cleanup_legacy; DROP TABLE platform_group_cleanup_legacy;`);
      this.store.db.exec("RELEASE SAVEPOINT platform_group_cleanup_migration");
    } catch (error) {
      this.store.db.exec("ROLLBACK TO SAVEPOINT platform_group_cleanup_migration; RELEASE SAVEPOINT platform_group_cleanup_migration");
      throw error;
    }
  }

  /**
   * Cleanup adapters are append-only. When Control upgrades, a Group might
   * already be tombstoned under an older CHECK constraint. Queue each newly
   * known adapter for those Groups before a module can retain state forever.
   * Adapter cleanup is required to be idempotent, so an empty legacy table is
   * safe and a completed existing task is never restarted.
   */
  private queueMissingCleanupAdapters(): void {
    const now = Date.now();
    const inactive = this.store.db.prepare("SELECT id FROM platform_groups WHERE state <> 'active'").all() as Array<{ id: string }>;
    if (inactive.length === 0) return;
    const queueCleanup = this.store.db.prepare("INSERT OR IGNORE INTO platform_group_cleanup(group_id, adapter, state, attempts, last_error, created_at, updated_at) VALUES (?, ?, 'pending', 0, NULL, ?, ?)");
    for (const group of inactive)
      for (const adapter of cleanupAdapters)
        queueCleanup.run(group.id, adapter, now, now);
  }

  /**
   * P2 databases created before the scaling cleanup adapter can already have
   * a tombstoned Group with a live scale_policies row. Add its missing task on
   * startup. This only considers non-active Groups, so a current policy can
   * never be claimed by this migration.
   */
  queueInactiveScalingCleanup(): void {
    const present = this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'scale_policies'").get();
    if (!present) return;
    const now = Date.now();
    const stale = this.store.db.prepare("SELECT DISTINCT p.group_id FROM scale_policies p JOIN platform_groups g ON g.id = p.group_id WHERE g.state <> 'active'").all() as Array<{ group_id: string }>;
    if (stale.length === 0) return;
    const state = this.store.db.prepare("SELECT state FROM platform_group_cleanup WHERE group_id = ? AND adapter = 'scaling'");
    const queueCleanup = this.store.db.prepare("INSERT INTO platform_group_cleanup(group_id, adapter, state, attempts, last_error, created_at, updated_at) VALUES (?, 'scaling', 'pending', 0, NULL, ?, ?)");
    const retryCleanup = this.store.db.prepare("UPDATE platform_group_cleanup SET state = 'pending', last_error = NULL, updated_at = ? WHERE group_id = ? AND adapter = 'scaling'");
    for (const row of stale) {
      const existing = state.get(row.group_id) as { state: string } | undefined;
      if (!existing)
        queueCleanup.run(row.group_id, now, now);
      else if (existing.state === "completed")
        retryCleanup.run(now, row.group_id);
    }
  }

  private require(id: string): PlatformGroup { const group = this.get(id); if (!group) throw new Error("Group not found"); return group; }
  private validAudience(group: PlatformGroup, audience: string): boolean {
    if (safeName.test(audience)) return true;
    const match = serviceAudience.exec(audience);
    if (!match || !uuid.test(match[1]!)) return false;
    const service = this.store.db.prepare("SELECT 1 FROM services WHERE id = ? AND environment_id = ?").get(match[1], group.environmentId);
    return Boolean(service);
  }
  private row(id: string): Record<string, unknown> | undefined {
    return this.store.db.prepare("SELECT g.id, g.environment_id, g.name, g.expires_at, g.pinned, g.state, g.created_at, COALESCE(q.max_resources, 1000) AS max_resources FROM platform_groups g LEFT JOIN platform_group_quotas q ON q.group_id = g.id WHERE g.id = ?").get(id) as Record<string, unknown> | undefined;
  }
  private isActive(row: Record<string, unknown>): boolean {
    return row.state === "active" && (row.expires_at === null || Number(row.expires_at) > Date.now());
  }
  private expiry(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    if (!Number.isSafeInteger(value) || (value as number) <= Date.now() || (value as number) > Date.now() + 366 * 86400000) throw new Error("Expiry must be within one year");
    return value as number;
  }
  private maximum(value: unknown): number {
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 10_000) throw new Error("maxResources must be between 1 and 10000");
    return value as number;
  }
  private group(row: Record<string, unknown>): PlatformGroup {
    return { id: String(row.id), environmentId: String(row.environment_id), name: String(row.name), expiresAt: row.expires_at === null ? null : Number(row.expires_at), pinned: Number(row.pinned) === 1, state: row.state as PlatformGroup["state"], createdAt: Number(row.created_at), maxResources: Number(row.max_resources) };
  }
  private capability(row: Record<string, unknown>): Capability {
    let operations: unknown = []; try { operations = JSON.parse(String(row.operations_json)); } catch {}
    return { id: String(row.id), groupId: String(row.group_id), environmentId: String(row.environment_id), audience: String(row.audience), operations: Array.isArray(operations) ? operations.filter((item): item is string => typeof item === "string") : [], expiresAt: Number(row.expires_at) };
  }
  private audit(action: string, targetId: string, detail: string | null): void {
    this.store.db.prepare("INSERT INTO audit_events(id, actor, action, target_id, detail, created_at) VALUES (?, 'owner', ?, ?, ?, ?)").run(randomUUID(), action, targetId, detail, Date.now());
  }
}

function sameHash(left: string, right: string): boolean {
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
