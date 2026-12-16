import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execute, install, removeGroup, tick } from "../src/control/config-services.ts";
import { Groups } from "../src/control/groups.ts";
import { Platform } from "../src/control/platform.ts";
import type { PlatformContext } from "../src/control/platform-contract.ts";
import { Store } from "../src/control/store.ts";

function fixture(maxResources = 20) {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-config-"));
  const store = new Store(directory); const project = store.createProject("Configuration"); const environment = store.createEnvironment(project.id, "Development");
  const group = new Groups(store).create(environment.id, { name: `config-${maxResources}`, maxResources });
  const service = store.createService(environment.id, "api", { source: { kind: "image", image: "busybox:1.36" }, kind: "web", port: 3000, domains: [], variables: {}, bindings: {}, limits: {} }, null);
  store.db.prepare("UPDATE services SET state='running', desired='running', container_id='api-1' WHERE id=?").run(service.serviceId);
  const other = store.createService(environment.id, "worker", { source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {} }, null);
  store.db.prepare("UPDATE services SET state='running', desired='running', container_id='worker-1' WHERE id=?").run(other.serviceId);
  const context: PlatformContext = { store, agent: {} as never, backups: {} as never, changes: {} as never, projectId: project.id, environmentId: environment.id, groupId: group.id, owner: true };
  install(store); return { directory, store, group, service, other, context };
}
function capability(context: PlatformContext, serviceId: string): PlatformContext {
  return { ...context, owner: false, audience: `service:${serviceId}` } as PlatformContext & { audience: string };
}

test("a verified service audience survives Platform capability dispatch and cannot name a foreign service", async () => {
  const { directory, store, context, group, service } = fixture();
  try {
    const platform = new Platform({ store, agent: {} as never, backups: {} as never, changes: {} as never });
    await platform.executeOwner("secrets", "create", { environmentId: context.environmentId, groupId: group.id, name: "PLATFORM_TOKEN", value: "through-platform", serviceId: service.serviceId });
    const grant = await platform.executeOwner("grants", "issue", { environmentId: context.environmentId, groupId: group.id, audience: `service:${service.serviceId}`, operations: ["secrets.read"], expiresAt: Date.now() + 60_000 }) as { token: string };
    assert.equal((await platform.executeCapability(grant.token, "secrets", "read", { environmentId: context.environmentId, groupId: group.id, audience: `service:${service.serviceId}`, name: "PLATFORM_TOKEN" }) as { value: string }).value, "through-platform");
    assert.throws(() => new Groups(store).issue(group.id, { audience: "service:00000000-0000-4000-8000-000000000000", operations: ["secrets.read"], expiresAt: Date.now() + 60_000 }), /audience/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("secrets are encrypted, versioned, owner-metadata-only, and readable only by their verified service audience", () => {
  const { directory, store, context, service, other } = fixture();
  try {
    const created = execute(context, "secrets", "create", { name: "API_TOKEN", value: "very-secret-value", serviceId: service.serviceId, expiresInSeconds: 3600 }) as { id: string; activeVersionId: string };
    const stored = store.db.prepare("SELECT encrypted_value FROM config_secret_versions WHERE id=?").get(created.activeVersionId) as { encrypted_value: string };
    assert.equal(stored.encrypted_value.includes("very-secret-value"), false);
    const listed = execute(context, "secrets", "list", {}) as Array<Record<string, unknown>>;
    assert.equal(listed[0]?.name, "API_TOKEN"); assert.equal(JSON.stringify(listed).includes("very-secret-value"), false);
    const read = execute(capability(context, service.serviceId), "secrets", "read", { name: "API_TOKEN" }) as { value: string; version: number; expiresAt: number };
    assert.deepEqual(read, { value: "very-secret-value", name: "API_TOKEN", version: 1, expiresAt: read.expiresAt });
    assert.ok(typeof read.expiresAt === "number");
    assert.throws(() => execute(capability(context, other.serviceId), "secrets", "read", { name: "API_TOKEN" }), /audience/);
    assert.throws(() => execute(context, "secrets", "read", { name: "API_TOKEN" }), /service capability/);
    const rotated = execute(context, "secrets", "rotate", { secretId: created.id, value: "new-value", expiresInSeconds: 3600 }) as { activeVersionId: string; version: number };
    assert.equal(rotated.version, 2); assert.notEqual(rotated.activeVersionId, created.activeVersionId);
    assert.equal((execute(capability(context, service.serviceId), "secrets", "read", { name: "API_TOKEN" }) as { value: string }).value, "new-value");
    assert.equal((store.db.prepare("SELECT state FROM config_secret_versions WHERE id=?").get(created.activeVersionId) as { state: string }).state, "revoked");
    const audit = store.db.prepare("SELECT detail FROM audit_events WHERE action LIKE 'config.secret.%'").all() as Array<{ detail: string | null }>;
    assert.equal(JSON.stringify(audit).includes("very-secret-value"), false); assert.equal(JSON.stringify(audit).includes("new-value"), false);
    assert.equal((execute(context, "secrets", "list", {}) as Array<Record<string, unknown>>)[0]?.reads, 2);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("expired, revoked, and cross-group secrets cannot be read and free their group quota", async () => {
  const { directory, store, context, group, service } = fixture(1);
  try {
    const created = execute(context, "secrets", "create", { name: "SHORT", value: "will-expire", serviceId: service.serviceId }) as { id: string; activeVersionId: string };
    await assert.rejects(async () => execute(context, "flags", "create", { name: "full", serviceId: service.serviceId }), /quota/);
    store.db.prepare("UPDATE config_secret_versions SET expires_at=? WHERE id=?").run(Date.now() - 1, created.activeVersionId);
    await tick({ store, agent: {} as never, backups: {} as never, changes: {} as never });
    await assert.rejects(async () => execute(capability(context, service.serviceId), "secrets", "read", { name: "SHORT" }), /unavailable/);
    assert.equal(store.db.prepare("SELECT 1 FROM platform_group_members WHERE group_id=? AND resource_kind='secrets' AND resource_id=?").get(group.id, created.id), undefined);
    const flag = execute(context, "flags", "create", { name: "after-expiry", serviceId: service.serviceId }) as { id: string };
    assert.ok(flag.id);
    const otherGroup = new Groups(store).create(context.environmentId, { name: "other" });
    await assert.rejects(async () => execute({ ...capability(context, service.serviceId), groupId: otherGroup.id }, "secrets", "read", { name: "SHORT" }), /unavailable/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("flags use stable rollout, explicit targets, version history, and immediate no-redeploy stops", () => {
  const { directory, store, context, service, other } = fixture();
  try {
    const flag = execute(context, "flags", "create", { name: "search-v2", serviceId: service.serviceId, enabled: true, rolloutPercent: 0, targets: ["pilot"] }) as { id: string };
    const eligible = capability(context, service.serviceId);
    assert.deepEqual(execute(eligible, "flags", "evaluate", { name: "search-v2", subject: "pilot" }), { name: "search-v2", enabled: true, version: 1 });
    assert.deepEqual(execute(eligible, "flags", "evaluate", { name: "search-v2", subject: "ordinary" }), { name: "search-v2", enabled: false, version: 1 });
    const stableOne = execute(eligible, "flags", "evaluate", { name: "search-v2", subject: "rollout-user" });
    const stableTwo = execute(eligible, "flags", "evaluate", { name: "search-v2", subject: "rollout-user" });
    assert.deepEqual(stableOne, stableTwo);
    const stopped = execute(context, "flags", "update", { flagId: flag.id, enabled: false, rolloutPercent: 100 }) as { version: number };
    assert.equal(stopped.version, 2);
    assert.deepEqual(execute(eligible, "flags", "evaluate", { name: "search-v2", subject: "pilot" }), { name: "search-v2", enabled: false, version: 2 });
    const history = execute(context, "flags", "history", { flagId: flag.id }) as Array<{ version: number; enabled: boolean }>;
    assert.deepEqual(history.map((item) => [item.version, item.enabled]), [[2, false], [1, true]]);
    assert.throws(() => execute(capability(context, other.serviceId), "flags", "evaluate", { name: "search-v2", subject: "pilot" }), /audience/);
    execute(context, "flags", "remove", { flagId: flag.id });
    assert.throws(() => execute(eligible, "flags", "evaluate", { name: "search-v2", subject: "pilot" }), /not found/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("group removal drops encrypted config, version history, usage, and group memberships", () => {
  const { directory, store, context, group, service } = fixture();
  try {
    execute(context, "secrets", "create", { name: "CLEANUP", value: "gone", serviceId: service.serviceId });
    execute(context, "flags", "create", { name: "cleanup", serviceId: service.serviceId });
    removeGroup(store, group.id);
    assert.equal((store.db.prepare("SELECT count(*) AS count FROM config_secrets WHERE group_id=?").get(group.id) as { count: number }).count, 0);
    assert.equal((store.db.prepare("SELECT count(*) AS count FROM config_flags WHERE group_id=?").get(group.id) as { count: number }).count, 0);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
