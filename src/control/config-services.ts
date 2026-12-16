import { createHash, randomUUID } from "node:crypto";
import { Groups } from "./groups.ts";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";
import type { Store } from "./store.ts";

type Input = Record<string, unknown>;
type Row = Record<string, unknown>;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const namePattern = /^[A-Z][A-Z0-9_]{0,62}$/;
const flagNamePattern = /^[a-z][a-z0-9-]{0,62}$/;
const audiencePattern = /^service:([0-9a-f-]{36})$/i;
const maximumSecretBytes = 16 * 1024;
const maximumTargets = 100;
const maximumTargetBytes = 128;
const maximumSecretLifetimeMs = 30 * 24 * 60 * 60_000;

function record(value: unknown, label = "input"): Input {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} is invalid`);
  return value as Input;
}
function text(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value) > maximum) throw new Error(`${label} is invalid`);
  return value;
}
function secretName(value: unknown): string {
  const name = text(value, "name", 63);
  if (!namePattern.test(name)) throw new Error("name is invalid");
  return name;
}
function flagName(value: unknown): string {
  const name = text(value, "name", 63);
  if (!flagNamePattern.test(name)) throw new Error("name is invalid");
  return name;
}
function identifier(value: unknown, label: string): string {
  const id = text(value, label, 36);
  if (!uuid.test(id)) throw new Error(`${label} is invalid`);
  return id;
}
function positiveSeconds(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < 60 || (value as number) > maximumSecretLifetimeMs / 1_000) throw new Error("expiresInSeconds is invalid");
  return value as number;
}
function rollout(value: unknown, fallback = 0): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 100) throw new Error("rolloutPercent is invalid");
  return value as number;
}
function targets(value: unknown, fallback: string[] = []): string[] {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || value.length > maximumTargets) throw new Error("targets is invalid");
  const items = value.map((item) => text(item, "target", maximumTargetBytes));
  if (new Set(items).size !== items.length) throw new Error("targets contains duplicates");
  return items.sort();
}
function expiry(value: unknown): number {
  return Date.now() + positiveSeconds(value, 24 * 60 * 60) * 1_000;
}
function audit(store: Store, action: string, targetId: string, detail: Record<string, unknown>): void {
  // Detail is metadata only. In particular, never pass secret values, hashes,
  // encrypted ciphertext, or old values into the audit log.
  store.db.prepare("INSERT INTO audit_events(id, actor, action, target_id, detail, created_at) VALUES (?, 'platform', ?, ?, ?, ?)")
    .run(randomUUID(), action, targetId, JSON.stringify(detail), Date.now());
}
function activeGroup(ctx: PlatformContext): void {
  const group = new Groups(ctx.store).get(ctx.groupId);
  if (!group || group.environmentId !== ctx.environmentId) throw new Error("Configuration group is unavailable");
}
function removeMembership(store: Store, groupId: string, kind: "secrets" | "flags", resourceId: string): void {
  store.db.prepare("DELETE FROM platform_group_members WHERE group_id = ? AND resource_kind = ? AND resource_id = ?").run(groupId, kind, resourceId);
}
function service(ctx: PlatformContext, serviceId: string): { id: string; state: string; desired: string } {
  const row = ctx.store.db.prepare("SELECT id,state,desired FROM services WHERE id = ? AND environment_id = ?").get(serviceId, ctx.environmentId) as { id?: unknown; state?: unknown; desired?: unknown } | undefined;
  if (!row || row.id !== serviceId) throw new Error("Service is unavailable in this environment");
  if (row.state !== "running" || row.desired !== "running") throw new Error("Service is not active");
  return { id: serviceId, state: String(row.state), desired: String(row.desired) };
}
function owner(ctx: PlatformContext): void {
  if (!ctx.owner) throw new Error("Only the environment owner can manage configuration");
  activeGroup(ctx);
}
function audience(ctx: PlatformContext, serviceId: string): void {
  // platform.ts validates the capability token and stamps this context field.
  // Read/evaluate deliberately have no caller-provided service identity.
  const value = (ctx as PlatformContext & { audience?: unknown }).audience;
  if (typeof value !== "string" || value !== `service:${serviceId}` || !audiencePattern.test(value))
    throw new Error("Configuration capability audience is not authorized for this service");
  activeGroup(ctx); service(ctx, serviceId);
}
function stableRollout(flagId: string, subject: string): number {
  const bytes = createHash("sha256").update(`${flagId}\0${subject}`).digest();
  return bytes.readUInt32BE(0) % 100;
}
function secretPresentation(row: Row): Record<string, unknown> {
  return {
    id: String(row.id), name: String(row.name), serviceId: String(row.service_id), state: String(row.state),
    ...(row.active_version_id ? { activeVersionId: String(row.active_version_id), version: Number(row.version), expiresAt: Number(row.expires_at) } : {}),
    ...(row.reads === undefined ? {} : { reads: Number(row.reads), lastReadAt: row.last_read_at === null ? null : Number(row.last_read_at) }),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  };
}
function flagPresentation(row: Row): Record<string, unknown> {
  return {
    id: String(row.id), name: String(row.name), serviceId: String(row.service_id), enabled: Number(row.enabled) === 1,
    rolloutPercent: Number(row.rollout_percent), targets: JSON.parse(String(row.targets_json)) as string[], version: Number(row.version),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  };
}

export function install(store: Store): void {
  new Groups(store);
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS config_secrets (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL,
      name TEXT NOT NULL, service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE, state TEXT NOT NULL CHECK(state IN ('active','revoked')),
      active_version_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(group_id,name)
    );
    CREATE TABLE IF NOT EXISTS config_secret_versions (
      id TEXT PRIMARY KEY, secret_id TEXT NOT NULL REFERENCES config_secrets(id) ON DELETE CASCADE, version INTEGER NOT NULL,
      encrypted_value TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','revoked','expired')), expires_at INTEGER NOT NULL,
      revoked_at INTEGER, created_at INTEGER NOT NULL, UNIQUE(secret_id,version)
    );
    CREATE INDEX IF NOT EXISTS config_secrets_scope ON config_secrets(environment_id,group_id,service_id);
    CREATE INDEX IF NOT EXISTS config_secret_versions_active ON config_secret_versions(secret_id,state,expires_at);
    CREATE TABLE IF NOT EXISTS config_secret_usage (
      secret_id TEXT NOT NULL REFERENCES config_secrets(id) ON DELETE CASCADE, service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      reads INTEGER NOT NULL DEFAULT 0, last_read_at INTEGER, PRIMARY KEY(secret_id,service_id)
    );
    CREATE TABLE IF NOT EXISTS config_flags (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL,
      name TEXT NOT NULL, service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE, enabled INTEGER NOT NULL,
      rollout_percent INTEGER NOT NULL CHECK(rollout_percent BETWEEN 0 AND 100), targets_json TEXT NOT NULL, version INTEGER NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(group_id,name)
    );
    CREATE TABLE IF NOT EXISTS config_flag_history (
      id TEXT PRIMARY KEY, flag_id TEXT NOT NULL REFERENCES config_flags(id) ON DELETE CASCADE, version INTEGER NOT NULL,
      enabled INTEGER NOT NULL, rollout_percent INTEGER NOT NULL, targets_json TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(flag_id,version)
    );
    CREATE INDEX IF NOT EXISTS config_flags_scope ON config_flags(environment_id,group_id,service_id);
  `);
}

function createSecret(ctx: PlatformContext, input: Input): Record<string, unknown> {
  owner(ctx); const name = secretName(input.name); const value = text(input.value, "value", maximumSecretBytes); const serviceId = identifier(input.serviceId, "serviceId"); service(ctx, serviceId);
  const now = Date.now(), secretId = randomUUID(), versionId = randomUUID(), expiresAt = expiry(input.expiresInSeconds);
  ctx.store.db.exec("SAVEPOINT config_secret_create");
  try {
    new Groups(ctx.store).addMember(ctx.groupId, "secrets", secretId, "owned");
    ctx.store.db.prepare("INSERT INTO config_secrets(id,project_id,environment_id,group_id,name,service_id,state,active_version_id,created_at,updated_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)").run(secretId, ctx.projectId, ctx.environmentId, ctx.groupId, name, serviceId, versionId, now, now);
    ctx.store.db.prepare("INSERT INTO config_secret_versions(id,secret_id,version,encrypted_value,state,expires_at,revoked_at,created_at) VALUES (?, ?, 1, ?, 'active', ?, NULL, ?)").run(versionId, secretId, ctx.store.vault.encrypt(value), expiresAt, now);
    ctx.store.db.exec("RELEASE SAVEPOINT config_secret_create");
  } catch (error) { ctx.store.db.exec("ROLLBACK TO SAVEPOINT config_secret_create; RELEASE SAVEPOINT config_secret_create"); throw error; }
  audit(ctx.store, "config.secret.created", secretId, { name, serviceId, version: 1, expiresAt });
  return { id: secretId, name, serviceId, state: "active", activeVersionId: versionId, version: 1, expiresAt, createdAt: now, updatedAt: now };
}
function rotateSecret(ctx: PlatformContext, input: Input): Record<string, unknown> {
  owner(ctx); const secretId = identifier(input.secretId, "secretId"); const value = text(input.value, "value", maximumSecretBytes);
  const current = ctx.store.db.prepare("SELECT * FROM config_secrets WHERE id = ? AND environment_id = ? AND group_id = ?").get(secretId, ctx.environmentId, ctx.groupId) as Row | undefined;
  if (!current || current.state !== "active") throw new Error("Secret is unavailable"); service(ctx, String(current.service_id));
  const now = Date.now(), versionId = randomUUID();
  const latest = ctx.store.db.prepare("SELECT coalesce(max(version),0) AS version FROM config_secret_versions WHERE secret_id = ?").get(secretId) as { version: number };
  const version = Number(latest.version) + 1, expiresAt = expiry(input.expiresInSeconds);
  ctx.store.db.exec("SAVEPOINT config_secret_rotate");
  try {
    ctx.store.db.prepare("UPDATE config_secret_versions SET state = 'revoked', revoked_at = ? WHERE secret_id = ? AND state = 'active'").run(now, secretId);
    ctx.store.db.prepare("INSERT INTO config_secret_versions(id,secret_id,version,encrypted_value,state,expires_at,revoked_at,created_at) VALUES (?, ?, ?, ?, 'active', ?, NULL, ?)").run(versionId, secretId, version, ctx.store.vault.encrypt(value), expiresAt, now);
    ctx.store.db.prepare("UPDATE config_secrets SET active_version_id = ?, updated_at = ? WHERE id = ?").run(versionId, now, secretId);
    ctx.store.db.exec("RELEASE SAVEPOINT config_secret_rotate");
  } catch (error) { ctx.store.db.exec("ROLLBACK TO SAVEPOINT config_secret_rotate; RELEASE SAVEPOINT config_secret_rotate"); throw error; }
  audit(ctx.store, "config.secret.rotated", secretId, { name: String(current.name), serviceId: String(current.service_id), version, expiresAt });
  return { id: secretId, name: String(current.name), serviceId: String(current.service_id), state: "active", activeVersionId: versionId, version, expiresAt, createdAt: Number(current.created_at), updatedAt: now };
}
function revokeSecret(ctx: PlatformContext, input: Input): Record<string, unknown> {
  owner(ctx); const secretId = identifier(input.secretId, "secretId"); const current = ctx.store.db.prepare("SELECT * FROM config_secrets WHERE id = ? AND environment_id = ? AND group_id = ?").get(secretId, ctx.environmentId, ctx.groupId) as Row | undefined;
  if (!current) throw new Error("Secret was not found"); const now = Date.now(); const versionId = input.versionId === undefined ? null : identifier(input.versionId, "versionId");
  ctx.store.db.exec("SAVEPOINT config_secret_revoke");
  try {
    const result = versionId
      ? ctx.store.db.prepare("UPDATE config_secret_versions SET state = 'revoked', revoked_at = ? WHERE id = ? AND secret_id = ? AND state = 'active'").run(now, versionId, secretId)
      : ctx.store.db.prepare("UPDATE config_secret_versions SET state = 'revoked', revoked_at = ? WHERE secret_id = ? AND state = 'active'").run(now, secretId);
    if (versionId && result.changes !== 1) throw new Error("Secret version was not active");
    const active = ctx.store.db.prepare("SELECT id FROM config_secret_versions WHERE secret_id = ? AND state = 'active' AND expires_at > ?").get(secretId, now) as { id?: string } | undefined;
    if (active?.id) ctx.store.db.prepare("UPDATE config_secrets SET state = 'active', active_version_id = ?, updated_at = ? WHERE id = ?").run(active.id, now, secretId);
    else {
      // Full revocation is destructive for the encrypted material. Its
      // metadata-only audit event remains, while the name can be safely
      // recreated later with a fresh secret ID and version sequence.
      ctx.store.db.prepare("DELETE FROM config_secrets WHERE id = ?").run(secretId);
      removeMembership(ctx.store, ctx.groupId, "secrets", secretId);
    }
    ctx.store.db.exec("RELEASE SAVEPOINT config_secret_revoke");
  } catch (error) { ctx.store.db.exec("ROLLBACK TO SAVEPOINT config_secret_revoke; RELEASE SAVEPOINT config_secret_revoke"); throw error; }
  audit(ctx.store, "config.secret.revoked", secretId, { name: String(current.name), serviceId: String(current.service_id), ...(versionId ? { versionId } : {}) });
  return { id: secretId, state: "revoked" };
}
function listSecrets(ctx: PlatformContext): Record<string, unknown>[] {
  owner(ctx);
  return (ctx.store.db.prepare("SELECT s.*,v.version,v.expires_at,u.reads,u.last_read_at FROM config_secrets s LEFT JOIN config_secret_versions v ON v.id=s.active_version_id LEFT JOIN config_secret_usage u ON u.secret_id=s.id AND u.service_id=s.service_id WHERE s.environment_id = ? AND s.group_id = ? ORDER BY s.name").all(ctx.environmentId, ctx.groupId) as Row[]).map(secretPresentation);
}
function readSecret(ctx: PlatformContext, input: Input): Record<string, unknown> {
  if (ctx.owner) throw new Error("Secret values are available only to a service capability");
  activeGroup(ctx); const name = secretName(input.name);
  const secret = ctx.store.db.prepare("SELECT s.*,v.id AS version_id,v.version,v.encrypted_value,v.expires_at FROM config_secrets s JOIN config_secret_versions v ON v.id=s.active_version_id WHERE s.environment_id = ? AND s.group_id = ? AND s.name = ? AND s.state = 'active' AND v.state = 'active' AND v.expires_at > ?").get(ctx.environmentId, ctx.groupId, name, Date.now()) as Row | undefined;
  if (!secret) throw new Error("Secret is unavailable"); audience(ctx, String(secret.service_id));
  const value = ctx.store.vault.decrypt<string>(String(secret.encrypted_value)); const now = Date.now();
  ctx.store.db.prepare("INSERT INTO config_secret_usage(secret_id,service_id,reads,last_read_at) VALUES (?, ?, 1, ?) ON CONFLICT(secret_id,service_id) DO UPDATE SET reads=reads+1,last_read_at=excluded.last_read_at").run(String(secret.id), String(secret.service_id), now);
  audit(ctx.store, "config.secret.read", String(secret.id), { name, serviceId: String(secret.service_id), version: Number(secret.version) });
  return { name, value, version: Number(secret.version), expiresAt: Number(secret.expires_at) };
}

function createFlag(ctx: PlatformContext, input: Input): Record<string, unknown> {
  owner(ctx); const name = flagName(input.name); const serviceId = identifier(input.serviceId, "serviceId"); service(ctx, serviceId);
  const enabled = input.enabled === undefined ? true : input.enabled === true; const rolloutPercent = rollout(input.rolloutPercent); const explicitTargets = targets(input.targets); const now = Date.now(), id = randomUUID();
  ctx.store.db.exec("SAVEPOINT config_flag_create");
  try {
    new Groups(ctx.store).addMember(ctx.groupId, "flags", id, "owned");
    ctx.store.db.prepare("INSERT INTO config_flags(id,project_id,environment_id,group_id,name,service_id,enabled,rollout_percent,targets_json,version,created_at,updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)").run(id, ctx.projectId, ctx.environmentId, ctx.groupId, name, serviceId, enabled ? 1 : 0, rolloutPercent, JSON.stringify(explicitTargets), now, now);
    ctx.store.db.prepare("INSERT INTO config_flag_history(id,flag_id,version,enabled,rollout_percent,targets_json,created_at) VALUES (?, ?, 1, ?, ?, ?, ?)").run(randomUUID(), id, enabled ? 1 : 0, rolloutPercent, JSON.stringify(explicitTargets), now);
    ctx.store.db.exec("RELEASE SAVEPOINT config_flag_create");
  } catch (error) { ctx.store.db.exec("ROLLBACK TO SAVEPOINT config_flag_create; RELEASE SAVEPOINT config_flag_create"); throw error; }
  audit(ctx.store, "config.flag.created", id, { name, serviceId, enabled, rolloutPercent, targetCount: explicitTargets.length });
  return { id, name, serviceId, enabled, rolloutPercent, targets: explicitTargets, version: 1, createdAt: now, updatedAt: now };
}
function updateFlag(ctx: PlatformContext, input: Input): Record<string, unknown> {
  owner(ctx); const id = identifier(input.flagId, "flagId"); const current = ctx.store.db.prepare("SELECT * FROM config_flags WHERE id = ? AND environment_id = ? AND group_id = ?").get(id, ctx.environmentId, ctx.groupId) as Row | undefined;
  if (!current) throw new Error("Flag was not found"); service(ctx, String(current.service_id));
  const enabled = input.enabled === undefined ? Number(current.enabled) === 1 : input.enabled === true;
  const rolloutPercent = rollout(input.rolloutPercent, Number(current.rollout_percent)); const explicitTargets = targets(input.targets, JSON.parse(String(current.targets_json)) as string[]); const version = Number(current.version) + 1, now = Date.now();
  ctx.store.db.exec("SAVEPOINT config_flag_update");
  try {
    ctx.store.db.prepare("UPDATE config_flags SET enabled = ?, rollout_percent = ?, targets_json = ?, version = ?, updated_at = ? WHERE id = ?").run(enabled ? 1 : 0, rolloutPercent, JSON.stringify(explicitTargets), version, now, id);
    ctx.store.db.prepare("INSERT INTO config_flag_history(id,flag_id,version,enabled,rollout_percent,targets_json,created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(randomUUID(), id, version, enabled ? 1 : 0, rolloutPercent, JSON.stringify(explicitTargets), now);
    ctx.store.db.exec("RELEASE SAVEPOINT config_flag_update");
  } catch (error) { ctx.store.db.exec("ROLLBACK TO SAVEPOINT config_flag_update; RELEASE SAVEPOINT config_flag_update"); throw error; }
  audit(ctx.store, "config.flag.updated", id, { name: String(current.name), serviceId: String(current.service_id), enabled, rolloutPercent, targetCount: explicitTargets.length, version });
  return { id, name: String(current.name), serviceId: String(current.service_id), enabled, rolloutPercent, targets: explicitTargets, version, createdAt: Number(current.created_at), updatedAt: now };
}
function listFlags(ctx: PlatformContext): Record<string, unknown>[] {
  owner(ctx); return (ctx.store.db.prepare("SELECT * FROM config_flags WHERE environment_id = ? AND group_id = ? ORDER BY name").all(ctx.environmentId, ctx.groupId) as Row[]).map(flagPresentation);
}
function flagHistory(ctx: PlatformContext, input: Input): Record<string, unknown>[] {
  owner(ctx); const id = identifier(input.flagId, "flagId");
  const exists = ctx.store.db.prepare("SELECT 1 FROM config_flags WHERE id = ? AND environment_id = ? AND group_id = ?").get(id, ctx.environmentId, ctx.groupId); if (!exists) throw new Error("Flag was not found");
  return (ctx.store.db.prepare("SELECT version,enabled,rollout_percent,targets_json,created_at FROM config_flag_history WHERE flag_id = ? ORDER BY version DESC").all(id) as Row[]).map((row) => ({ version: Number(row.version), enabled: Number(row.enabled) === 1, rolloutPercent: Number(row.rollout_percent), targets: JSON.parse(String(row.targets_json)) as string[], createdAt: Number(row.created_at) }));
}
function evaluateFlag(ctx: PlatformContext, input: Input): Record<string, unknown> {
  if (ctx.owner) throw new Error("Feature flags are evaluated only by a service capability"); activeGroup(ctx); const name = flagName(input.name); const subject = text(input.subject, "subject", maximumTargetBytes);
  const flag = ctx.store.db.prepare("SELECT * FROM config_flags WHERE environment_id = ? AND group_id = ? AND name = ?").get(ctx.environmentId, ctx.groupId, name) as Row | undefined;
  if (!flag) throw new Error("Flag was not found"); audience(ctx, String(flag.service_id));
  const explicitTargets = JSON.parse(String(flag.targets_json)) as string[];
  const enabled = Number(flag.enabled) === 1 && (explicitTargets.includes(subject) || stableRollout(String(flag.id), subject) < Number(flag.rollout_percent));
  return { name, enabled, version: Number(flag.version) };
}
function removeFlag(ctx: PlatformContext, input: Input): Record<string, unknown> {
  owner(ctx); const id = identifier(input.flagId, "flagId"); const item = ctx.store.db.prepare("SELECT name,service_id FROM config_flags WHERE id = ? AND environment_id = ? AND group_id = ?").get(id, ctx.environmentId, ctx.groupId) as { name?: unknown; service_id?: unknown } | undefined;
  if (!item || typeof item.name !== "string" || typeof item.service_id !== "string") throw new Error("Flag was not found");
  ctx.store.db.exec("SAVEPOINT config_flag_remove");
  try { ctx.store.db.prepare("DELETE FROM config_flags WHERE id = ?").run(id); removeMembership(ctx.store, ctx.groupId, "flags", id); ctx.store.db.exec("RELEASE SAVEPOINT config_flag_remove"); }
  catch (error) { ctx.store.db.exec("ROLLBACK TO SAVEPOINT config_flag_remove; RELEASE SAVEPOINT config_flag_remove"); throw error; }
  audit(ctx.store, "config.flag.removed", id, { name: item.name, serviceId: item.service_id }); return { id, removed: true };
}

export function execute(ctx: PlatformContext, domain: string, action: string, input: Input): unknown {
  install(ctx.store);
  if (domain === "secrets") {
    if (action === "create") return createSecret(ctx, input);
    if (action === "rotate") return rotateSecret(ctx, input);
    if (action === "revoke") return revokeSecret(ctx, input);
    if (action === "list") return listSecrets(ctx);
    if (action === "read") return readSecret(ctx, input);
  }
  if (domain === "flags") {
    if (action === "create") return createFlag(ctx, input);
    if (action === "update") return updateFlag(ctx, input);
    if (action === "list") return listFlags(ctx);
    if (action === "history") return flagHistory(ctx, input);
    if (action === "evaluate") return evaluateFlag(ctx, input);
    if (action === "remove") return removeFlag(ctx, input);
  }
  throw new Error("Configuration action is unsupported");
}

/** Expiry invalidates active versions without retaining an active pointer. */
export async function tick(deps: PlatformDeps): Promise<void> {
  install(deps.store); const now = Date.now();
  const expired = deps.store.db.prepare("SELECT s.id,s.name,s.service_id,s.group_id FROM config_secrets s JOIN config_secret_versions v ON v.id=s.active_version_id WHERE s.state='active' AND v.state='active' AND v.expires_at <= ?").all(now) as Row[];
  deps.store.db.exec("SAVEPOINT config_secret_expiry");
  try {
    for (const secret of expired) {
      deps.store.db.prepare("UPDATE config_secret_versions SET state='expired',revoked_at=? WHERE id=(SELECT active_version_id FROM config_secrets WHERE id=?) AND state='active'").run(now, String(secret.id));
      deps.store.db.prepare("DELETE FROM config_secrets WHERE id=?").run(String(secret.id));
      removeMembership(deps.store, String(secret.group_id), "secrets", String(secret.id));
      audit(deps.store, "config.secret.expired", String(secret.id), { name: String(secret.name), serviceId: String(secret.service_id) });
    }
    deps.store.db.exec("RELEASE SAVEPOINT config_secret_expiry");
  } catch (error) { deps.store.db.exec("ROLLBACK TO SAVEPOINT config_secret_expiry; RELEASE SAVEPOINT config_secret_expiry"); throw error; }
}

export function removeGroup(store: Store, groupId: string): void {
  if (!uuid.test(groupId)) throw new Error("Group id is invalid"); install(store);
  store.db.exec("SAVEPOINT config_services_group_remove");
  try {
    store.db.prepare("DELETE FROM config_secrets WHERE group_id = ?").run(groupId);
    store.db.prepare("DELETE FROM config_flags WHERE group_id = ?").run(groupId);
    store.db.exec("RELEASE SAVEPOINT config_services_group_remove");
    audit(store, "config.group.removed", groupId, {});
  } catch (error) { store.db.exec("ROLLBACK TO SAVEPOINT config_services_group_remove; RELEASE SAVEPOINT config_services_group_remove"); throw error; }
}
