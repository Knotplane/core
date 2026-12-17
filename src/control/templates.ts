import { randomUUID } from "node:crypto";
import {
  catalogTemplate,
  listCatalog,
  validateTemplatePayload,
  type TemplatePayload,
} from "../bundled/templates/src/registry.ts";
import { Groups } from "./groups.ts";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";
import type { Store } from "./store.ts";

type RecordValue = Record<string, unknown>;
type Row = Record<string, string | number | null>;

const namePattern = /^[a-z][a-z0-9-]{0,62}$/;
const maximumPayloadBytes = 64 * 1024;

function now(): number {
  return Date.now();
}

function named(value: unknown): string {
  if (typeof value !== "string" || !namePattern.test(value)) {
    throw new Error("name must be lowercase DNS-safe text");
  }
  return value;
}

function text(value: unknown, label: string, maximum = 512): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function encode(value: unknown, label: string): string {
  const result = JSON.stringify(value);
  if (result === undefined || Buffer.byteLength(result) > maximumPayloadBytes) {
    throw new Error(`${label} exceeds the size limit`);
  }
  return result;
}

function contextStore(context: PlatformContext): Store {
  const environment = context.store.environment(context.environmentId);
  if (!environment || environment.projectId !== context.projectId || environment.closedAt ||
    (environment.expiresAt !== null && environment.expiresAt <= now())) {
    throw new Error("Environment is unavailable");
  }
  install(context.store);
  return context.store;
}

function trackOwned(
  context: PlatformContext,
  resourceId: string,
  insert: () => void,
): void {
  const store = contextStore(context);
  if (context.groupId === context.environmentId) {
    insert();
    return;
  }
  const groups = new Groups(store);
  const group = groups.get(context.groupId);
  if (!group || group.environmentId !== context.environmentId) {
    throw new Error("Resource Group is unavailable");
  }
  store.db.exec("SAVEPOINT template_group_member");
  try {
    groups.assertCapacity(group.id, group);
    insert();
    groups.addMember(group.id, "template", resourceId, "owned");
    store.db.exec("RELEASE SAVEPOINT template_group_member");
  } catch (error) {
    store.db.exec("ROLLBACK TO SAVEPOINT template_group_member; RELEASE SAVEPOINT template_group_member");
    throw error;
  }
}

function save(context: PlatformContext, name: unknown, payload: TemplatePayload): RecordValue {
  const store = contextStore(context);
  const row = { id: randomUUID(), name: named(name), createdAt: now() };
  trackOwned(context, row.id, () => store.db.prepare(
    "INSERT INTO automation_templates(id, environment_id, group_id, name, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(row.id, context.environmentId, context.groupId, row.name, encode(payload, "payload"), row.createdAt));
  return row;
}

function scoped(store: Store, context: PlatformContext, id: string): Row {
  const row = store.db.prepare(
    "SELECT * FROM automation_templates WHERE id = ? AND environment_id = ? AND group_id = ?",
  ).get(id, context.environmentId, context.groupId) as Row | undefined;
  if (!row) throw new Error("Template was not found");
  return row;
}

export function install(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS automation_templates (
      id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL,
      name TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(group_id, name)
    );
  `);
}

export async function execute(
  context: PlatformContext,
  domain: string,
  action: string,
  input: RecordValue,
): Promise<unknown> {
  if (domain !== "templates") throw new Error("Unsupported template domain");
  if (action === "catalog") return listCatalog();
  if (action === "create") return save(context, input.name, validateTemplatePayload(input.payload));
  if (action === "createFromCatalog") {
    const template = catalogTemplate(input.catalogTemplateId);
    return save(context, input.name ?? template.id, template.payload);
  }
  if (action === "plan") {
    const store = contextStore(context);
    const row = scoped(store, context, text(input.templateId, "templateId", 64));
    const payload = validateTemplatePayload(JSON.parse(String(row.payload_json)));
    return context.changes.plan({ ...payload, environmentId: context.environmentId });
  }
  if (action === "list") {
    const store = contextStore(context);
    return store.db.prepare(
      "SELECT id, name, created_at AS createdAt FROM automation_templates WHERE environment_id = ? AND group_id = ? ORDER BY name",
    ).all(context.environmentId, context.groupId);
  }
  throw new Error("Unsupported template action");
}

export async function tick(_deps: PlatformDeps): Promise<void> {}
