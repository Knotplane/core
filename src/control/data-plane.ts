import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";
import { Groups } from "./groups.ts";
import { install as installRuntime, restoreSnapshotArtifacts, snapshotArtifacts, type RuntimeSnapshot } from "./runtime.ts";

/**
 * Local, durable data resources used by groups. This intentionally has no
 * general SQL endpoint: user input only addresses a group-owned logical
 * database or collection, never the control-plane SQLite database.
 */
const resourceName = /^[a-z][a-z0-9-]{0,62}$/;
const objectKey =
  /^(?!\/)(?!.*(?:^|\/)\.\.?\/)[A-Za-z0-9][A-Za-z0-9._/-]{0,767}$/;
const MAX_VALUE_BYTES = 1_048_576;
const MAX_ITEMS = 1_000;
const MAX_SCHEMA_FIELDS = 64;
const MAX_BATCH_ITEMS = 100;
const maxTtl = 30 * 24 * 60 * 60 * 1_000;

type RecordRow = {
  key: string;
  value_json: string;
  revision: number;
  updated_at: number;
};
type ResourceRow = {
  id: string;
  name: string;
  group_id: string;
  environment_id: string;
  expires_at: number | null;
  revision: number;
  created_at: number;
  updated_at: number;
  public_id?: string | null;
};

function object(value: unknown, label = "input"): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}
function text(value: unknown, label: string, pattern = resourceName): string {
  if (typeof value !== "string" || !pattern.test(value))
    throw new Error(`${label} is invalid`);
  return value;
}
function optionalTtl(value: unknown): number | null {
  if (value === undefined) return null;
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 1_000 ||
    (value as number) > maxTtl
  )
    throw new Error("ttlMs must be between 1000 and 30 days");
  return Date.now() + (value as number);
}
function expected(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1)
    throw new Error("expectedRevision is required");
  return value as number;
}
function jsonValue(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined || Buffer.byteLength(encoded) > MAX_VALUE_BYTES)
    throw new Error("value exceeds 1 MiB");
  return encoded;
}
function decoded(row: RecordRow) {
  return {
    key: row.key,
    value: JSON.parse(row.value_json) as unknown,
    revision: row.revision,
    updatedAt: row.updated_at,
  };
}
function rows<T>(db: DatabaseSync, sql: string, ...args: any[]): T[] {
  return db.prepare(sql).all(...args) as T[];
}
function row<T>(db: DatabaseSync, sql: string, ...args: any[]): T | null {
  return (db.prepare(sql).get(...args) as T | undefined) ?? null;
}
function audit(
  db: DatabaseSync,
  action: string,
  target: string,
  detail: string | null = null,
) {
  db.prepare(
    "INSERT INTO audit_events(id, actor, action, target_id, detail, created_at) VALUES (?, 'platform', ?, ?, ?, ?)",
  ).run(randomUUID(), action, target, detail, Date.now());
}
function expired(where = "expires_at"): string {
  return `(${where} IS NULL OR ${where} > ${Date.now()})`;
}
function microPath(context: PlatformContext, resourceId: string): string {
  if (!/^[0-9a-f-]{36}$/.test(resourceId))
    throw new Error("Micro database identifier is invalid");
  const directory = join(context.store.dataDir, "platform-micro");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return join(directory, `${resourceId}.sqlite`);
}
function microArtifactPaths(dataDir: string, resourceId: string): string[] {
  if (!/^[0-9a-f-]{36}$/.test(resourceId))
    throw new Error("Micro database identifier is invalid");
  const base = join(dataDir, "platform-micro", `${resourceId}.sqlite`);
  return [base, `${base}-shm`, `${base}-wal`];
}
function removeMicroArtifacts(dataDir: string, resourceId: string): void {
  for (const filename of microArtifactPaths(dataDir, resourceId))
    rmSync(filename, { force: true });
}
function micro(context: PlatformContext, resourceId: string): DatabaseSync {
  const database = new DatabaseSync(microPath(context, resourceId));
  database.exec(
    "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS rows (id TEXT PRIMARY KEY, kind TEXT NOT NULL, value_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS rows_kind_id ON rows(kind,id); CREATE TABLE IF NOT EXISTS logical_tables (name TEXT PRIMARY KEY, schema_json TEXT NOT NULL, indexes_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS logical_table_rows (table_name TEXT NOT NULL REFERENCES logical_tables(name) ON DELETE CASCADE, id TEXT NOT NULL, value_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(table_name,id)); CREATE TABLE IF NOT EXISTS logical_table_indexes (table_name TEXT NOT NULL, field TEXT NOT NULL, value_json TEXT NOT NULL, row_id TEXT NOT NULL, PRIMARY KEY(table_name,field,value_json,row_id)); CREATE INDEX IF NOT EXISTS logical_table_index_lookup ON logical_table_indexes(table_name,field,value_json,row_id);",
  );
  return database;
}

export function install(store: { db: DatabaseSync }): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS platform_data_resources (
      id TEXT PRIMARY KEY, domain TEXT NOT NULL CHECK(domain IN ('databases','documents','buckets','sites')),
      environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL, name TEXT NOT NULL,
      expires_at INTEGER, public_id TEXT UNIQUE, revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(domain, group_id, name)
    );
    CREATE TABLE IF NOT EXISTS platform_data_records (
      resource_id TEXT NOT NULL REFERENCES platform_data_resources(id) ON DELETE CASCADE,
      key TEXT NOT NULL, value_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL,
      PRIMARY KEY(resource_id, key)
    );
    CREATE TABLE IF NOT EXISTS platform_site_versions (
      id TEXT PRIMARY KEY, resource_id TEXT NOT NULL REFERENCES platform_data_resources(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, files_json TEXT NOT NULL, content_hash TEXT NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(resource_id, revision)
    );
    CREATE TABLE IF NOT EXISTS platform_snapshots (
      id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), source_group_id TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER, manifest_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS platform_data_scope ON platform_data_resources(environment_id, group_id, domain);
    CREATE INDEX IF NOT EXISTS platform_data_expiry ON platform_data_resources(expires_at);
    CREATE TABLE IF NOT EXISTS platform_document_collections (
      resource_id TEXT NOT NULL REFERENCES platform_data_resources(id) ON DELETE CASCADE,
      name TEXT NOT NULL, schema_json TEXT NOT NULL, indexes_json TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(resource_id, name)
    );
    CREATE TABLE IF NOT EXISTS platform_document_collection_records (
      resource_id TEXT NOT NULL, collection TEXT NOT NULL, key TEXT NOT NULL,
      value_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL,
      PRIMARY KEY(resource_id, collection, key),
      FOREIGN KEY(resource_id, collection) REFERENCES platform_document_collections(resource_id, name) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS platform_document_collection_indexes (
      resource_id TEXT NOT NULL, collection TEXT NOT NULL, field TEXT NOT NULL,
      value_json TEXT NOT NULL, record_key TEXT NOT NULL,
      PRIMARY KEY(resource_id, collection, field, value_json, record_key)
    );
    CREATE INDEX IF NOT EXISTS platform_document_index_lookup ON platform_document_collection_indexes(resource_id, collection, field, value_json, record_key);
  `);
  try {
    store.db.exec(
      "ALTER TABLE platform_data_resources ADD COLUMN public_id TEXT",
    );
  } catch {
    // Existing local control databases already have the migration.
  }
  const now = Date.now();
  store.db.prepare("INSERT OR IGNORE INTO platform_document_collections(resource_id,name,schema_json,indexes_json,created_at,updated_at) SELECT id,'default','{}','[]',?,? FROM platform_data_resources WHERE domain='documents'").run(now, now);
  store.db.exec("INSERT OR IGNORE INTO platform_document_collection_records(resource_id,collection,key,value_json,revision,updated_at) SELECT r.resource_id,'default',r.key,r.value_json,r.revision,r.updated_at FROM platform_data_records r JOIN platform_data_resources d ON d.id=r.resource_id AND d.domain='documents'");
}

function activeResource(
  ctx: PlatformContext,
  domain: string,
  input: Record<string, unknown>,
): ResourceRow {
  const caller = new Groups(ctx.store).get(ctx.groupId);
  if (!caller || caller.environmentId !== ctx.environmentId || caller.state !== "active") throw new Error("Group is unavailable in this environment");
  const id = text(input.resourceId, "resourceId", /^[0-9a-f-]{36}$/);
  const result = row<ResourceRow>(
    ctx.store.db,
    `SELECT id,name,group_id,environment_id,expires_at,public_id,revision,created_at,updated_at FROM platform_data_resources WHERE id = ? AND domain = ? AND environment_id = ? AND ${expired()}`,
    id,
    domain,
    ctx.environmentId,
  );
  if (!result) throw new Error("Resource is unavailable in this group");
  if (result.group_id !== ctx.groupId) {
    const action = typeof input.action === "string" ? input.action : "";
    const read = new Set(["get", "list", "listRecords", "select", "getRow", "export", "listTables", "queryRows", "listCollections", "query"]);
    if (!read.has(action) || !new Groups(ctx.store).authorizeSharedResource(ctx.groupId, domain, result.id, domain + "." + action))
      throw new Error("Resource is unavailable in this group");
  }
  return result;
}
function resources(ctx: PlatformContext, domain: string) {
  return rows<ResourceRow>(
    ctx.store.db,
    `SELECT id,name,group_id,environment_id,expires_at,public_id,revision,created_at,updated_at FROM platform_data_resources WHERE domain = ? AND environment_id = ? AND group_id = ? AND ${expired()} ORDER BY name`,
    domain,
    ctx.environmentId,
    ctx.groupId,
  ).map(summary);
}
function summary(value: ResourceRow) {
  return {
    id: value.id,
    name: value.name,
    groupId: value.group_id,
    environmentId: value.environment_id,
    expiresAt: value.expires_at,
    revision: value.revision,
    createdAt: value.created_at,
    updatedAt: value.updated_at,
    ...(value.public_id ? { publicId: value.public_id } : {}),
    ...(value.public_id ? { url: siteUrl(value.public_id) } : {}),
  };
}
function siteUrl(publicId: string): string {
  const base = process.env.KNOTPLANE_SITES_URL ?? "http://sites.localhost:4311";
  return new URL("/sites/" + publicId + "/", base).toString();
}
function create(
  ctx: PlatformContext,
  domain: string,
  input: Record<string, unknown>,
) {
  const groups = new Groups(ctx.store);
  groups.assertActiveEnvironment(ctx.environmentId);
  const group = groups.get(ctx.groupId);
  if (!group || group.environmentId !== ctx.environmentId || group.state !== "active") throw new Error("Group is unavailable in this environment");
  const name = text(input.name, "name");
  const now = Date.now();
  const id = randomUUID();
  const expiresAt = optionalTtl(input.ttlMs);
  const publicId = domain === "sites" ? randomUUID().replaceAll("-", "") : null;
  ctx.store.db.exec("SAVEPOINT platform_data_resource_create");
  try {
    ctx.store.db
      .prepare(
        "INSERT INTO platform_data_resources(id,domain,environment_id,group_id,name,expires_at,public_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        domain,
        ctx.environmentId,
        ctx.groupId,
        name,
        expiresAt,
        publicId,
        now,
        now,
      );
    // Membership is the authoritative quota record. Keep it in the same
    // savepoint as the data row so a quota failure never leaks a usable
    // unowned resource.
    groups.addMember(ctx.groupId, domain, id, "owned");
    if (domain === "databases") {
      const isolated = micro(ctx, id);
      isolated.close();
    }
    if (domain === "documents")
      ctx.store.db.prepare("INSERT INTO platform_document_collections(resource_id,name,schema_json,indexes_json,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(id, "default", "{}", "[]", now, now);
    ctx.store.db.exec("RELEASE SAVEPOINT platform_data_resource_create");
  } catch (error) {
    ctx.store.db.exec(
      "ROLLBACK TO SAVEPOINT platform_data_resource_create; RELEASE SAVEPOINT platform_data_resource_create",
    );
    if (domain === "databases") removeMicroArtifacts(ctx.store.dataDir, id);
    throw error;
  }
  audit(ctx.store.db, `platform.${domain}.created`, id, name);
  return summary({
    id,
    name,
    group_id: ctx.groupId,
    environment_id: ctx.environmentId,
    expires_at: expiresAt,
    revision: 1,
    created_at: now,
    updated_at: now,
    public_id: publicId,
  });
}
function updateResource(
  ctx: PlatformContext,
  domain: string,
  input: Record<string, unknown>,
) {
  const resource = activeResource(ctx, domain, input);
  const revision = expected(input.expectedRevision);
  const expiresAt = optionalTtl(input.ttlMs);
  const changed = ctx.store.db
    .prepare(
      "UPDATE platform_data_resources SET expires_at=?, revision=revision+1,updated_at=? WHERE id=? AND revision=?",
    )
    .run(expiresAt, Date.now(), resource.id, revision).changes;
  if (changed !== 1) throw new Error("Resource revision conflict");
  return activeResource(ctx, domain, { resourceId: resource.id });
}
function removeResource(
  ctx: PlatformContext,
  domain: string,
  input: Record<string, unknown>,
) {
  const resource = activeResource(ctx, domain, input);
  ctx.store.db.exec("SAVEPOINT platform_data_resource_delete");
  try {
    const changed = ctx.store.db
      .prepare("DELETE FROM platform_data_resources WHERE id=? AND revision=?")
      .run(resource.id, expected(input.expectedRevision)).changes;
    if (changed !== 1) throw new Error("Resource revision conflict");
    forgetResourceOwnership(ctx.store.db, domain, resource.id);
    ctx.store.db.exec("RELEASE SAVEPOINT platform_data_resource_delete");
  } catch (error) {
    ctx.store.db.exec(
      "ROLLBACK TO SAVEPOINT platform_data_resource_delete; RELEASE SAVEPOINT platform_data_resource_delete",
    );
    throw error;
  }
  if (domain === "databases") removeMicroArtifacts(ctx.store.dataDir, resource.id);
  audit(ctx.store.db, `platform.${domain}.deleted`, resource.id);
  return { deleted: true, id: resource.id };
}
/**
 * Resource membership and a grant are scoped by the globally unique resource
 * ID. Removing a resource must revoke every grant before removing its owned
 * and shared membership records, otherwise stale entries could occupy quota
 * or make an already-deleted ID appear shareable.
 */
function forgetResourceOwnership(db: DatabaseSync, domain: string, resourceId: string): void {
  const now = Date.now();
  db.prepare(
    "UPDATE platform_group_grants SET revoked_at = ? WHERE resource_kind = ? AND resource_id = ? AND revoked_at IS NULL",
  ).run(now, domain, resourceId);
  db.prepare(
    "DELETE FROM platform_group_members WHERE resource_kind = ? AND resource_id = ?",
  ).run(domain, resourceId);
}

type FieldType = "string" | "number" | "boolean" | "object" | "array" | "null";
type LogicalSchema = Record<string, FieldType>;
const fieldName = /^[a-z][a-z0-9_]{0,62}$/;
const recordKey = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const collectionName = /^[a-z][a-z0-9-]{0,62}$/;

function logicalSchema(value: unknown, label = "schema"): LogicalSchema {
  const input = object(value, label);
  const fields = Object.entries(input);
  if (!fields.length || fields.length > MAX_SCHEMA_FIELDS)
    throw new Error(`${label} must have 1 to ${MAX_SCHEMA_FIELDS} fields`);
  const allowed = new Set<FieldType>(["string", "number", "boolean", "object", "array", "null"]);
  const result: LogicalSchema = {};
  for (const [name, type] of fields) {
    if (!fieldName.test(name) || typeof type !== "string" || !allowed.has(type as FieldType))
      throw new Error(`${label} is invalid`);
    result[name] = type as FieldType;
  }
  return result;
}
function logicalIndexes(value: unknown, schema: LogicalSchema): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16 || value.some((field) => typeof field !== "string" || !(field in schema)))
    throw new Error("indexes is invalid");
  return [...new Set(value as string[])].sort();
}
function scalarIndexValue(value: unknown): string | null {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    return JSON.stringify(value);
  return null;
}
function validValue(schema: LogicalSchema, value: unknown): Record<string, unknown> {
  const item = object(value, "value");
  for (const [name, type] of Object.entries(schema)) {
    const current = item[name];
    if (current === undefined) throw new Error(`value.${name} is required`);
    const actual = current === null ? "null" : Array.isArray(current) ? "array" : typeof current;
    if (actual !== type) throw new Error(`value.${name} must be ${type}`);
  }
  if (Object.keys(item).some((name) => !(name in schema))) throw new Error("value has undeclared fields");
  return item;
}
function validateWhere(value: unknown, schema: LogicalSchema): Record<string, string> {
  if (value === undefined) return {};
  const where = object(value, "where");
  if (Object.keys(where).length > 8) throw new Error("where has too many fields");
  const result: Record<string, string> = {};
  for (const [field, target] of Object.entries(where)) {
    if ((Object.keys(schema).length > 0 && !(field in schema)) || scalarIndexValue(target) === null) throw new Error("where is invalid");
    result[field] = scalarIndexValue(target)!;
  }
  return result;
}
function limit(value: unknown): number {
  if (value === undefined) return 100;
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > MAX_ITEMS)
    throw new Error(`limit must be between 1 and ${MAX_ITEMS}`);
  return value as number;
}
function updateLogicalIndexes(db: DatabaseSync, table: string, id: string, value: Record<string, unknown>, indexes: string[]): void {
  db.prepare("DELETE FROM logical_table_indexes WHERE table_name=? AND row_id=?").run(table, id);
  const insert = db.prepare("INSERT INTO logical_table_indexes(table_name,field,value_json,row_id) VALUES(?,?,?,?)");
  for (const field of indexes) {
    const encoded = scalarIndexValue(value[field]);
    if (encoded !== null) insert.run(table, field, encoded, id);
  }
}
function logicalTable(database: DatabaseSync, table: string): { schema: LogicalSchema; indexes: string[] } {
  const found = row<{ schema_json: string; indexes_json: string }>(database, "SELECT schema_json,indexes_json FROM logical_tables WHERE name=?", table);
  if (!found) throw new Error("Table not found");
  try { return { schema: logicalSchema(JSON.parse(found.schema_json)), indexes: logicalIndexes(JSON.parse(found.indexes_json), logicalSchema(JSON.parse(found.schema_json))) }; }
  catch { throw new Error("Table schema is invalid"); }
}
function tablePut(database: DatabaseSync, table: string, id: string, value: unknown, revision: unknown): unknown {
  const spec = logicalTable(database, table);
  const item = validValue(spec.schema, value);
  const encoded = jsonValue(item), now = Date.now();
  const current = row<{ revision: number }>(database, "SELECT revision FROM logical_table_rows WHERE table_name=? AND id=?", table, id);
  if (current) {
    if (expected(revision) !== current.revision) throw new Error("Row revision conflict");
    database.prepare("UPDATE logical_table_rows SET value_json=?,revision=revision+1,updated_at=? WHERE table_name=? AND id=?").run(encoded, now, table, id);
  } else {
    if (revision !== undefined && revision !== 0) throw new Error("Row does not exist");
    const count = row<{ count: number }>(database, "SELECT count(*) AS count FROM logical_table_rows WHERE table_name=?", table)!;
    if (count.count >= MAX_ITEMS) throw new Error("Table row quota exceeded");
    database.prepare("INSERT INTO logical_table_rows(table_name,id,value_json,revision,created_at,updated_at) VALUES(?,?,?,1,?,?)").run(table, id, encoded, now, now);
  }
  updateLogicalIndexes(database, table, id, item, spec.indexes);
  const output = row<{ id: string; value_json: string; revision: number; created_at: number; updated_at: number }>(database, "SELECT id,value_json,revision,created_at,updated_at FROM logical_table_rows WHERE table_name=? AND id=?", table, id)!;
  return { id: output.id, value: JSON.parse(output.value_json), revision: output.revision, createdAt: output.created_at, updatedAt: output.updated_at };
}
function tableDelete(database: DatabaseSync, table: string, id: string, revision: unknown): { deleted: true; id: string } {
  if (database.prepare("DELETE FROM logical_table_rows WHERE table_name=? AND id=? AND revision=?").run(table, id, expected(revision)).changes !== 1)
    throw new Error("Row revision conflict");
  database.prepare("DELETE FROM logical_table_indexes WHERE table_name=? AND row_id=?").run(table, id);
  return { deleted: true, id };
}
function microDatabaseAction(
  ctx: PlatformContext,
  action: string,
  input: Record<string, unknown>,
): unknown {
  const resource = activeResource(ctx, "databases", input);
  const database = micro(ctx, resource.id);
  try {
    if (action === "createTable") {
      const name = text(input.table, "table", collectionName);
      const schema = logicalSchema(input.schema);
      const indexes = logicalIndexes(input.indexes, schema);
      const now = Date.now();
      try {
        database.prepare("INSERT INTO logical_tables(name,schema_json,indexes_json,created_at,updated_at) VALUES(?,?,?,?,?)").run(name, JSON.stringify(schema), JSON.stringify(indexes), now, now);
      } catch { throw new Error("Table already exists"); }
      audit(ctx.store.db, "platform.databases.table_created", resource.id, name);
      return { name, schema, indexes, revision: 1, createdAt: now, updatedAt: now };
    }
    if (action === "listTables")
      return rows<{ name: string; schema_json: string; indexes_json: string; revision: number; created_at: number; updated_at: number }>(database, "SELECT name,schema_json,indexes_json,revision,created_at,updated_at FROM logical_tables ORDER BY name").map((item) => ({ name: item.name, schema: JSON.parse(item.schema_json), indexes: JSON.parse(item.indexes_json), revision: item.revision, createdAt: item.created_at, updatedAt: item.updated_at }));
    if (action === "putRow") {
      const table = text(input.table, "table", collectionName);
      const id = text(input.id, "id", recordKey);
      const output = tablePut(database, table, id, input.value, input.expectedRevision);
      audit(ctx.store.db, "platform.databases.table_row_written", resource.id, `${table}/${id}`);
      return output;
    }
    if (action === "queryRows") {
      const table = text(input.table, "table", collectionName);
      const spec = logicalTable(database, table);
      const where = validateWhere(input.where, spec.schema);
      const requested = limit(input.limit);
      let candidates: string[] | null = null;
      for (const [field, value] of Object.entries(where)) {
        if (!spec.indexes.includes(field)) continue;
        const matches = rows<{ row_id: string }>(database, "SELECT row_id FROM logical_table_indexes WHERE table_name=? AND field=? AND value_json=? ORDER BY row_id LIMIT ?", table, field, value, requested).map((item) => item.row_id);
        candidates = candidates === null ? matches : candidates.filter((id) => matches.includes(id));
      }
      const values = candidates === null
        ? rows<{ id: string; value_json: string; revision: number; created_at: number; updated_at: number }>(database, "SELECT id,value_json,revision,created_at,updated_at FROM logical_table_rows WHERE table_name=? ORDER BY id LIMIT ?", table, MAX_ITEMS)
        : candidates.map((id) => row<{ id: string; value_json: string; revision: number; created_at: number; updated_at: number }>(database, "SELECT id,value_json,revision,created_at,updated_at FROM logical_table_rows WHERE table_name=? AND id=?", table, id)).filter((item): item is NonNullable<typeof item> => item !== null);
      const field = input.orderBy === undefined ? undefined : text(object(input.orderBy, "orderBy").field, "orderBy.field", fieldName);
      if (field !== undefined && !(field in spec.schema)) throw new Error("orderBy.field is invalid");
      const descending = input.orderBy !== undefined && object(input.orderBy, "orderBy").direction === "desc";
      return values.filter((item) => {
        const value = JSON.parse(item.value_json) as Record<string, unknown>;
        return Object.entries(where).every(([key, expectedValue]) => scalarIndexValue(value[key]) === expectedValue);
      }).sort((left, right) => {
        if (!field) return left.id.localeCompare(right.id);
        const a = JSON.stringify((JSON.parse(left.value_json) as Record<string, unknown>)[field]);
        const b = JSON.stringify((JSON.parse(right.value_json) as Record<string, unknown>)[field]);
        return (descending ? -1 : 1) * a.localeCompare(b);
      }).slice(0, requested).map((item) => ({ id: item.id, value: JSON.parse(item.value_json), revision: item.revision, createdAt: item.created_at, updatedAt: item.updated_at }));
    }
    if (action === "deleteTableRow") {
      const table = text(input.table, "table", collectionName), id = text(input.id, "id", recordKey);
      const output = tableDelete(database, table, id, input.expectedRevision);
      audit(ctx.store.db, "platform.databases.table_row_deleted", resource.id, `${table}/${id}`);
      return output;
    }
    if (action === "transaction") {
      if (!Array.isArray(input.operations) || input.operations.length < 1 || input.operations.length > MAX_BATCH_ITEMS) throw new Error("operations must contain 1 to 100 items");
      database.exec("BEGIN IMMEDIATE");
      try {
        const output = input.operations.map((raw) => {
          const operation = object(raw, "operation");
          const table = text(operation.table, "table", collectionName), id = text(operation.id, "id", recordKey);
          if (operation.type === "put") return tablePut(database, table, id, operation.value, operation.expectedRevision);
          if (operation.type === "delete") return tableDelete(database, table, id, operation.expectedRevision);
          throw new Error("operation.type is invalid");
        });
        database.exec("COMMIT");
        audit(ctx.store.db, "platform.databases.transaction", resource.id, String(output.length));
        return { operations: output };
      } catch (error) { database.exec("ROLLBACK"); throw error; }
    }
    if (action === "insert") {
      const id = text(input.id, "id", /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
      const kind = text(input.kind, "kind", /^[a-z][a-z0-9_-]{0,62}$/);
      const value = jsonValue(input.value);
      const current = row<{ revision: number }>(
        database,
        "SELECT revision FROM rows WHERE id=?",
        id,
      );
      const now = Date.now();
      if (current) {
        if (expected(input.expectedRevision) !== current.revision)
          throw new Error("Row revision conflict");
        database
          .prepare(
            "UPDATE rows SET kind=?,value_json=?,revision=revision+1,updated_at=? WHERE id=?",
          )
          .run(kind, value, now, id);
      } else {
        if (
          input.expectedRevision !== undefined &&
          input.expectedRevision !== 0
        )
          throw new Error("Row does not exist");
        database
          .prepare(
            "INSERT INTO rows(id,kind,value_json,revision,created_at,updated_at) VALUES(?,?,?,?,?,?)",
          )
          .run(id, kind, value, 1, now, now);
      }
      const result = row<{
        id: string;
        kind: string;
        value_json: string;
        revision: number;
        created_at: number;
        updated_at: number;
      }>(
        database,
        "SELECT id,kind,value_json,revision,created_at,updated_at FROM rows WHERE id=?",
        id,
      )!;
      audit(ctx.store.db, "platform.databases.row_written", resource.id, id);
      return microRow(result);
    }
    if (action === "select") {
      const kind =
        input.kind === undefined
          ? undefined
          : text(input.kind, "kind", /^[a-z][a-z0-9_-]{0,62}$/);
      const limit = Math.min(
        Math.max(Number(input.limit) || 100, 1),
        MAX_ITEMS,
      );
      return kind
        ? rows<{
            id: string;
            kind: string;
            value_json: string;
            revision: number;
            created_at: number;
            updated_at: number;
          }>(
            database,
            "SELECT id,kind,value_json,revision,created_at,updated_at FROM rows WHERE kind=? ORDER BY id LIMIT ?",
            kind,
            limit,
          ).map(microRow)
        : rows<{
            id: string;
            kind: string;
            value_json: string;
            revision: number;
            created_at: number;
            updated_at: number;
          }>(
            database,
            "SELECT id,kind,value_json,revision,created_at,updated_at FROM rows ORDER BY id LIMIT ?",
            limit,
          ).map(microRow);
    }
    if (action === "getRow") {
      const id = text(input.id, "id", /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
      const found = row<{
        id: string;
        kind: string;
        value_json: string;
        revision: number;
        created_at: number;
        updated_at: number;
      }>(
        database,
        "SELECT id,kind,value_json,revision,created_at,updated_at FROM rows WHERE id=?",
        id,
      );
      if (!found) throw new Error("Row not found");
      return microRow(found);
    }
    if (action === "deleteRow") {
      const id = text(input.id, "id", /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
      if (
        database
          .prepare("DELETE FROM rows WHERE id=? AND revision=?")
          .run(id, expected(input.expectedRevision)).changes !== 1
      )
        throw new Error("Row revision conflict");
      audit(ctx.store.db, "platform.databases.row_deleted", resource.id, id);
      return { deleted: true, id };
    }
    if (action === "export")
      return {
        resource: summary(resource),
        rows: rows<{
          id: string;
          kind: string;
          value_json: string;
          revision: number;
          created_at: number;
          updated_at: number;
        }>(
          database,
          "SELECT id,kind,value_json,revision,created_at,updated_at FROM rows ORDER BY id",
        ).map(microRow),
      };
    if (action === "import") {
      const data = object(input.data, "data");
      if (!Array.isArray(data.rows) || data.rows.length > MAX_ITEMS)
        throw new Error("rows is invalid");
      database.exec("BEGIN IMMEDIATE");
      try {
        database.exec("DELETE FROM rows");
        for (const raw of data.rows) {
          const item = object(raw, "row");
          database
            .prepare(
              "INSERT INTO rows(id,kind,value_json,revision,created_at,updated_at) VALUES(?,?,?,?,?,?)",
            )
            .run(
              text(item.id, "id", /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
              text(item.kind, "kind", /^[a-z][a-z0-9_-]{0,62}$/),
              jsonValue(item.value),
              1,
              Date.now(),
              Date.now(),
            );
        }
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
      return microDatabaseAction(ctx, "export", { resourceId: resource.id });
    }
    throw new Error("Unsupported micro database action");
  } finally {
    database.close();
  }
}
function microRow(value: {
  id: string;
  kind: string;
  value_json: string;
  revision: number;
  created_at: number;
  updated_at: number;
}) {
  return {
    id: value.id,
    kind: value.kind,
    value: JSON.parse(value.value_json) as unknown,
    revision: value.revision,
    createdAt: value.created_at,
    updatedAt: value.updated_at,
  };
}

function documentCollection(ctx: PlatformContext, resourceId: string, name: string): { schema: LogicalSchema; indexes: string[] } {
  const item = row<{ schema_json: string; indexes_json: string }>(ctx.store.db, "SELECT schema_json,indexes_json FROM platform_document_collections WHERE resource_id=? AND name=?", resourceId, name);
  if (!item) throw new Error("Collection not found");
  try {
    const rawSchema = JSON.parse(item.schema_json) as unknown;
    const schema = rawSchema && typeof rawSchema === "object" && !Array.isArray(rawSchema) && Object.keys(rawSchema as object).length === 0 ? {} : logicalSchema(rawSchema);
    return { schema, indexes: logicalIndexes(JSON.parse(item.indexes_json), schema) };
  } catch { throw new Error("Collection schema is invalid"); }
}
function updateDocumentIndexes(ctx: PlatformContext, resourceId: string, collection: string, key: string, value: Record<string, unknown>, indexes: string[]): void {
  ctx.store.db.prepare("DELETE FROM platform_document_collection_indexes WHERE resource_id=? AND collection=? AND record_key=?").run(resourceId, collection, key);
  const insert = ctx.store.db.prepare("INSERT INTO platform_document_collection_indexes(resource_id,collection,field,value_json,record_key) VALUES(?,?,?,?,?)");
  for (const field of indexes) { const encoded = scalarIndexValue(value[field]); if (encoded !== null) insert.run(resourceId, collection, field, encoded, key); }
}
function documentPut(ctx: PlatformContext, resourceId: string, collection: string, key: string, value: unknown, revision: unknown): unknown {
  const spec = documentCollection(ctx, resourceId, collection);
  const item = Object.keys(spec.schema).length ? validValue(spec.schema, value) : object(value, "value");
  const encoded = jsonValue(item), now = Date.now();
  const current = row<{ revision: number }>(ctx.store.db, "SELECT revision FROM platform_document_collection_records WHERE resource_id=? AND collection=? AND key=?", resourceId, collection, key);
  if (current) {
    if (expected(revision) !== current.revision) throw new Error("Record revision conflict");
    ctx.store.db.prepare("UPDATE platform_document_collection_records SET value_json=?,revision=revision+1,updated_at=? WHERE resource_id=? AND collection=? AND key=?").run(encoded, now, resourceId, collection, key);
  } else {
    if (revision !== undefined && revision !== 0) throw new Error("Record does not exist");
    const count = row<{ count: number }>(ctx.store.db, "SELECT count(*) AS count FROM platform_document_collection_records WHERE resource_id=? AND collection=?", resourceId, collection)!;
    if (count.count >= MAX_ITEMS) throw new Error("Collection record quota exceeded");
    ctx.store.db.prepare("INSERT INTO platform_document_collection_records(resource_id,collection,key,value_json,revision,updated_at) VALUES(?,?,?,?,1,?)").run(resourceId, collection, key, encoded, now);
  }
  updateDocumentIndexes(ctx, resourceId, collection, key, item, spec.indexes);
  if (collection === "default") {
    const legacy = row<{ revision: number }>(ctx.store.db, "SELECT revision FROM platform_data_records WHERE resource_id=? AND key=?", resourceId, key);
    if (legacy) ctx.store.db.prepare("UPDATE platform_data_records SET value_json=?,revision=?,updated_at=? WHERE resource_id=? AND key=?").run(encoded, current ? current.revision + 1 : 1, now, resourceId, key);
    else ctx.store.db.prepare("INSERT INTO platform_data_records(resource_id,key,value_json,revision,updated_at) VALUES(?,?,?,?,?)").run(resourceId, key, encoded, current ? current.revision + 1 : 1, now);
  }
  const output = row<RecordRow>(ctx.store.db, "SELECT key,value_json,revision,updated_at FROM platform_document_collection_records WHERE resource_id=? AND collection=? AND key=?", resourceId, collection, key)!;
  return { ...decoded(output), collection };
}
function documentAction(ctx: PlatformContext, action: string, input: Record<string, unknown>): unknown {
  if (action === "create" || action === "list" || action === "update" || action === "deleteResource") {
    if (action === "create") return create(ctx, "documents", input);
    if (action === "list") return resources(ctx, "documents");
    return action === "update" ? summary(updateResource(ctx, "documents", input)) : removeResource(ctx, "documents", input);
  }
  const resource = activeResource(ctx, "documents", input);
  if (action === "createCollection") {
    const name = text(input.collection, "collection", collectionName), schema = logicalSchema(input.schema), indexes = logicalIndexes(input.indexes, schema), now = Date.now();
    try { ctx.store.db.prepare("INSERT INTO platform_document_collections(resource_id,name,schema_json,indexes_json,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(resource.id, name, JSON.stringify(schema), JSON.stringify(indexes), now, now); }
    catch { throw new Error("Collection already exists"); }
    audit(ctx.store.db, "platform.documents.collection_created", resource.id, name);
    return { name, schema, indexes, revision: 1, createdAt: now, updatedAt: now };
  }
  if (action === "listCollections") return rows<{ name: string; schema_json: string; indexes_json: string; revision: number; created_at: number; updated_at: number }>(ctx.store.db, "SELECT name,schema_json,indexes_json,revision,created_at,updated_at FROM platform_document_collections WHERE resource_id=? ORDER BY name", resource.id).map((item) => ({ name: item.name, schema: JSON.parse(item.schema_json), indexes: JSON.parse(item.indexes_json), revision: item.revision, createdAt: item.created_at, updatedAt: item.updated_at }));
  const collection = input.collection === undefined ? "default" : text(input.collection, "collection", collectionName);
  if (action === "put") {
    const key = text(input.key, "key", /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/);
    const output = documentPut(ctx, resource.id, collection, key, input.value, input.expectedRevision);
    audit(ctx.store.db, "platform.documents.put", resource.id, `${collection}/${key}`);
    return output;
  }
  if (action === "get") {
    documentCollection(ctx, resource.id, collection);
    const key = text(input.key, "key", /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/);
    const found = row<RecordRow>(ctx.store.db, "SELECT key,value_json,revision,updated_at FROM platform_document_collection_records WHERE resource_id=? AND collection=? AND key=?", resource.id, collection, key);
    if (!found) throw new Error("Key not found");
    return { ...decoded(found), collection };
  }
  if (action === "delete") {
    const key = text(input.key, "key", /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/);
    if (ctx.store.db.prepare("DELETE FROM platform_document_collection_records WHERE resource_id=? AND collection=? AND key=? AND revision=?").run(resource.id, collection, key, expected(input.expectedRevision)).changes !== 1) throw new Error("Record revision conflict");
    ctx.store.db.prepare("DELETE FROM platform_document_collection_indexes WHERE resource_id=? AND collection=? AND record_key=?").run(resource.id, collection, key);
    if (collection === "default") ctx.store.db.prepare("DELETE FROM platform_data_records WHERE resource_id=? AND key=?").run(resource.id, key);
    audit(ctx.store.db, "platform.documents.deleted", resource.id, `${collection}/${key}`);
    return { deleted: true, key, collection };
  }
  if (action === "listRecords" || action === "query") {
    const spec = documentCollection(ctx, resource.id, collection), where = validateWhere(input.where, spec.schema), requested = limit(input.limit);
    let candidates: string[] | null = null;
    for (const [field, value] of Object.entries(where)) if (spec.indexes.includes(field)) {
      const matches = rows<{ record_key: string }>(ctx.store.db, "SELECT record_key FROM platform_document_collection_indexes WHERE resource_id=? AND collection=? AND field=? AND value_json=? ORDER BY record_key LIMIT ?", resource.id, collection, field, value, requested).map((item) => item.record_key);
      candidates = candidates === null ? matches : candidates.filter((key) => matches.includes(key));
    }
    const all = candidates === null ? rows<RecordRow>(ctx.store.db, "SELECT key,value_json,revision,updated_at FROM platform_document_collection_records WHERE resource_id=? AND collection=? ORDER BY key LIMIT ?", resource.id, collection, MAX_ITEMS) : candidates.map((key) => row<RecordRow>(ctx.store.db, "SELECT key,value_json,revision,updated_at FROM platform_document_collection_records WHERE resource_id=? AND collection=? AND key=?", resource.id, collection, key)).filter((item): item is RecordRow => item !== null);
    return all.filter((item) => { const value = JSON.parse(item.value_json) as Record<string, unknown>; return Object.entries(where).every(([field, expectedValue]) => scalarIndexValue(value[field]) === expectedValue); }).slice(0, requested).map((item) => ({ ...decoded(item), collection }));
  }
  if (action === "batch") {
    if (!Array.isArray(input.operations) || input.operations.length < 1 || input.operations.length > MAX_BATCH_ITEMS) throw new Error("operations must contain 1 to 100 items");
    ctx.store.db.exec("SAVEPOINT platform_document_batch");
    try {
      const operations = input.operations.map((raw) => { const operation = object(raw, "operation"), target = operation.collection === undefined ? "default" : text(operation.collection, "collection", collectionName), key = text(operation.key, "key", /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/); if (operation.type === "put") return documentPut(ctx, resource.id, target, key, operation.value, operation.expectedRevision); if (operation.type === "delete") { const result = ctx.store.db.prepare("DELETE FROM platform_document_collection_records WHERE resource_id=? AND collection=? AND key=? AND revision=?").run(resource.id, target, key, expected(operation.expectedRevision)); if (result.changes !== 1) throw new Error("Record revision conflict"); ctx.store.db.prepare("DELETE FROM platform_document_collection_indexes WHERE resource_id=? AND collection=? AND record_key=?").run(resource.id, target, key); if (target === "default") ctx.store.db.prepare("DELETE FROM platform_data_records WHERE resource_id=? AND key=?").run(resource.id, key); return { deleted: true, key, collection: target }; } throw new Error("operation.type is invalid"); });
      ctx.store.db.exec("RELEASE SAVEPOINT platform_document_batch");
      audit(ctx.store.db, "platform.documents.batch", resource.id, String(operations.length));
      return { operations };
    } catch (error) { ctx.store.db.exec("ROLLBACK TO SAVEPOINT platform_document_batch; RELEASE SAVEPOINT platform_document_batch"); throw error; }
  }
  if (action === "export") {
    const collections = rows<{ name: string; schema_json: string; indexes_json: string }>(ctx.store.db, "SELECT name,schema_json,indexes_json FROM platform_document_collections WHERE resource_id=? ORDER BY name", resource.id).map((item) => ({ name: item.name, schema: JSON.parse(item.schema_json), indexes: JSON.parse(item.indexes_json) }));
    const records = rows<{ collection: string; key: string; value_json: string }>(ctx.store.db, "SELECT collection,key,value_json FROM platform_document_collection_records WHERE resource_id=? ORDER BY collection,key", resource.id).map((item) => ({ collection: item.collection, key: item.key, value: JSON.parse(item.value_json) }));
    return { resource: summary(resource), collections, records };
  }
  if (action === "import") {
    const data = object(input.data, "data"), collections = Array.isArray(data.collections) ? data.collections : [], records = Array.isArray(data.records) ? data.records : [];
    if (collections.length > 64 || records.length > MAX_ITEMS) throw new Error("document import is invalid");
    if (ctx.store.db.prepare("UPDATE platform_data_resources SET revision=revision+1,updated_at=? WHERE id=? AND revision=?").run(Date.now(), resource.id, expected(input.expectedRevision)).changes !== 1) throw new Error("Resource revision conflict");
    ctx.store.db.exec("SAVEPOINT platform_document_import");
    try {
      ctx.store.db.prepare("DELETE FROM platform_document_collection_records WHERE resource_id=?").run(resource.id);
      ctx.store.db.prepare("DELETE FROM platform_document_collection_indexes WHERE resource_id=?").run(resource.id);
      ctx.store.db.prepare("DELETE FROM platform_data_records WHERE resource_id=?").run(resource.id);
      ctx.store.db.prepare("DELETE FROM platform_document_collections WHERE resource_id=?").run(resource.id);
      const definitions = collections.length ? collections : [{ name: "default", schema: {}, indexes: [] }];
      for (const raw of definitions) { const definition = object(raw, "collection"), name = text(definition.name, "collection", collectionName), rawSchema = object(definition.schema, "schema"), schema = Object.keys(rawSchema).length ? logicalSchema(rawSchema) : {}, indexes = logicalIndexes(definition.indexes, schema); ctx.store.db.prepare("INSERT INTO platform_document_collections(resource_id,name,schema_json,indexes_json,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(resource.id, name, JSON.stringify(schema), JSON.stringify(indexes), Date.now(), Date.now()); }
      for (const raw of records) { const item = object(raw, "record"), collection = item.collection === undefined ? "default" : text(item.collection, "collection", collectionName), key = text(item.key, "key", /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/); documentPut(ctx, resource.id, collection, key, item.value, 0); }
      ctx.store.db.exec("RELEASE SAVEPOINT platform_document_import");
    } catch (error) { ctx.store.db.exec("ROLLBACK TO SAVEPOINT platform_document_import; RELEASE SAVEPOINT platform_document_import"); throw error; }
    audit(ctx.store.db, "platform.documents.imported", resource.id);
    return documentAction(ctx, "export", { resourceId: resource.id });
  }
  throw new Error("Unsupported document action");
}
function recordAction(
  ctx: PlatformContext,
  domain: string,
  input: Record<string, unknown>,
): unknown {
  const resource = activeResource(ctx, domain, input);
  const keyPattern =
    domain === "buckets" ? objectKey : /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
  const key = text(input.key, "key", keyPattern);
  if (input.action === "get") {
    const found = row<RecordRow>(
      ctx.store.db,
      "SELECT key,value_json,revision,updated_at FROM platform_data_records WHERE resource_id=? AND key=?",
      resource.id,
      key,
    );
    if (!found) throw new Error("Key not found");
    return decoded(found);
  }
  if (input.action === "list")
    return rows<RecordRow>(
      ctx.store.db,
      "SELECT key,value_json,revision,updated_at FROM platform_data_records WHERE resource_id=? ORDER BY key LIMIT ?",
      resource.id,
      Math.min(Number(input.limit) || 100, MAX_ITEMS),
    ).map(decoded);
  if (input.action === "put") {
    const value =
      domain === "buckets" ? bucketValue(input) : jsonValue(input.value);
    const now = Date.now();
    const previous = row<RecordRow>(
      ctx.store.db,
      "SELECT key,value_json,revision,updated_at FROM platform_data_records WHERE resource_id=? AND key=?",
      resource.id,
      key,
    );
    if (previous) {
      if (expected(input.expectedRevision) !== previous.revision)
        throw new Error("Record revision conflict");
      ctx.store.db
        .prepare(
          "UPDATE platform_data_records SET value_json=?,revision=revision+1,updated_at=? WHERE resource_id=? AND key=?",
        )
        .run(value, now, resource.id, key);
    } else {
      if (input.expectedRevision !== undefined && input.expectedRevision !== 0)
        throw new Error("Record does not exist");
      ctx.store.db
        .prepare(
          "INSERT INTO platform_data_records(resource_id,key,value_json,revision,updated_at) VALUES(?,?,?,1,?)",
        )
        .run(resource.id, key, value, now);
    }
    audit(ctx.store.db, `platform.${domain}.put`, resource.id, key);
    return decoded(
      row<RecordRow>(
        ctx.store.db,
        "SELECT key,value_json,revision,updated_at FROM platform_data_records WHERE resource_id=? AND key=?",
        resource.id,
        key,
      )!,
    );
  }
  if (input.action === "delete") {
    const changed = ctx.store.db
      .prepare(
        "DELETE FROM platform_data_records WHERE resource_id=? AND key=? AND revision=?",
      )
      .run(resource.id, key, expected(input.expectedRevision)).changes;
    if (!changed) throw new Error("Record revision conflict");
    audit(ctx.store.db, `platform.${domain}.deleted`, resource.id, key);
    return { deleted: true, key };
  }
  throw new Error("Unsupported record action");
}
function bucketValue(input: Record<string, unknown>): string {
  if (
    typeof input.base64 !== "string" ||
    !/^[A-Za-z0-9_-]*$/.test(input.base64)
  )
    throw new Error("base64 is invalid");
  const binary = Buffer.from(input.base64, "base64url");
  if (binary.length > MAX_VALUE_BYTES) throw new Error("value exceeds 1 MiB");
  return JSON.stringify({
    base64: binary.toString("base64url"),
    contentType:
      typeof input.contentType === "string" && input.contentType.length <= 160
        ? input.contentType
        : "application/octet-stream",
  });
}
function exportResource(
  ctx: PlatformContext,
  domain: string,
  input: Record<string, unknown>,
) {
  const resource = activeResource(ctx, domain, input);
  return {
    resource: summary(resource),
    records: rows<RecordRow>(
      ctx.store.db,
      "SELECT key,value_json,revision,updated_at FROM platform_data_records WHERE resource_id=? ORDER BY key",
      resource.id,
    ).map(decoded),
  };
}
function importResource(
  ctx: PlatformContext,
  domain: string,
  input: Record<string, unknown>,
) {
  const resource = activeResource(ctx, domain, input);
  const data = object(input.data, "data");
  if (!Array.isArray(data.records) || data.records.length > MAX_ITEMS)
    throw new Error("records is invalid");
  const revision = expected(input.expectedRevision);
  const now = Date.now();
  ctx.store.db.exec("SAVEPOINT platform_data_import");
  try {
    if (
      ctx.store.db
        .prepare(
          "UPDATE platform_data_resources SET revision=revision+1,updated_at=? WHERE id=? AND revision=?",
        )
        .run(now, resource.id, revision).changes !== 1
    )
      throw new Error("Resource revision conflict");
    ctx.store.db
      .prepare("DELETE FROM platform_data_records WHERE resource_id=?")
      .run(resource.id);
    for (const item of data.records) {
      const entry = object(item, "record");
      const key = text(
        entry.key,
        "key",
        domain === "buckets"
          ? objectKey
          : /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/,
      );
      const value =
        domain === "buckets" ? bucketValue(entry) : jsonValue(entry.value);
      ctx.store.db
        .prepare(
          "INSERT INTO platform_data_records(resource_id,key,value_json,revision,updated_at) VALUES(?,?,?,1,?)",
        )
        .run(resource.id, key, value, now);
    }
    ctx.store.db.exec("RELEASE SAVEPOINT platform_data_import");
  } catch (error) {
    ctx.store.db.exec(
      "ROLLBACK TO SAVEPOINT platform_data_import; RELEASE SAVEPOINT platform_data_import",
    );
    throw error;
  }
  audit(ctx.store.db, `platform.${domain}.imported`, resource.id);
  return exportResource(ctx, domain, { resourceId: resource.id });
}

function site(ctx: PlatformContext, input: Record<string, unknown>): unknown {
  if (input.action === "create") return create(ctx, "sites", input);
  if (input.action === "list") return resources(ctx, "sites");
  const resource = activeResource(ctx, "sites", input);
  if (input.action === "publish") {
    const files = object(input.files, "files");
    const stored: Record<string, string> = {};
    for (const [path, content] of Object.entries(files)) {
      if (!objectKey.test(path) || typeof content !== "string")
        throw new Error("site files are invalid");
      const bytes = Buffer.from(content, "base64url");
      if (bytes.length > MAX_VALUE_BYTES)
        throw new Error("site file exceeds 1 MiB");
      stored[path] = bytes.toString("base64url");
    }
    if (!Object.keys(stored).length || Object.keys(stored).length > 256)
      throw new Error("site must contain 1 to 256 files");
    if (
      ctx.store.db
        .prepare(
          "UPDATE platform_data_resources SET revision=revision+1,updated_at=? WHERE id=? AND revision=?",
        )
        .run(Date.now(), resource.id, expected(input.expectedRevision))
        .changes !== 1
    )
      throw new Error("Resource revision conflict");
    const current = activeResource(ctx, "sites", { resourceId: resource.id });
    const encoded = JSON.stringify(stored);
    const hash = createHash("sha256").update(encoded).digest("hex");
    ctx.store.db
      .prepare(
        "INSERT INTO platform_site_versions(id,resource_id,revision,files_json,content_hash,created_at) VALUES(?,?,?,?,?,?)",
      )
      .run(
        randomUUID(),
        resource.id,
        current.revision,
        encoded,
        hash,
        Date.now(),
      );
    const publicId = current.public_id;
    if (!publicId) throw new Error("Site public identity is unavailable");
    audit(ctx.store.db, "platform.sites.published", resource.id, hash);
    return {
      ...summary(current),
      contentHash: hash,
      urlPath: `/sites/${publicId}/`,
      url: siteUrl(publicId),
    };
  }
  if (input.action === "versions")
    return rows<{ revision: number; content_hash: string; created_at: number }>(
      ctx.store.db,
      "SELECT revision,content_hash,created_at FROM platform_site_versions WHERE resource_id=? ORDER BY revision DESC",
      resource.id,
    ).map((item) => ({
      revision: item.revision,
      contentHash: item.content_hash,
      createdAt: item.created_at,
    }));
  if (input.action === "rollback") {
    const target = Number(input.toRevision);
    if (
      !Number.isSafeInteger(target) ||
      target < 2 ||
      !row(
        ctx.store.db,
        "SELECT 1 FROM platform_site_versions WHERE resource_id=? AND revision=?",
        resource.id,
        target,
      )
    )
      throw new Error("Site version is unavailable");
    if (
      ctx.store.db
        .prepare(
          "UPDATE platform_data_resources SET revision=revision+1,updated_at=? WHERE id=? AND revision=?",
        )
        .run(Date.now(), resource.id, expected(input.expectedRevision))
        .changes !== 1
    )
      throw new Error("Resource revision conflict");
    const old = row<{ files_json: string }>(
      ctx.store.db,
      "SELECT files_json FROM platform_site_versions WHERE resource_id=? AND revision=?",
      resource.id,
      target,
    )!;
    const next = activeResource(ctx, "sites", { resourceId: resource.id });
    const hash = createHash("sha256").update(old.files_json).digest("hex");
    ctx.store.db
      .prepare(
        "INSERT INTO platform_site_versions(id,resource_id,revision,files_json,content_hash,created_at) VALUES(?,?,?,?,?,?)",
      )
      .run(
        randomUUID(),
        resource.id,
        next.revision,
        old.files_json,
        hash,
        Date.now(),
      );
    return { ...summary(next), contentHash: hash };
  }
  if (input.action === "delete" || input.action === "update")
    return input.action === "delete"
      ? removeResource(ctx, "sites", input)
      : updateResource(ctx, "sites", input);
  throw new Error("Unsupported site action");
}

function snapshot(
  ctx: PlatformContext,
  input: Record<string, unknown>,
): unknown {
  // Snapshot manifests may pre-date the runtime feature.  Install its small
  // metadata schema before querying the optional preview mapping below.
  installRuntime(ctx.store);
  if (input.action === "list")
    return rows<{
      id: string;
      source_group_id: string;
      created_at: number;
      expires_at: number | null;
    }>(
      ctx.store.db,
      `SELECT id,source_group_id,created_at,expires_at FROM platform_snapshots WHERE environment_id=? AND source_group_id=? AND ${expired()} ORDER BY created_at DESC`,
      ctx.environmentId,
      ctx.groupId,
    ).map((item) => ({
      id: item.id,
      sourceGroupId: item.source_group_id,
      createdAt: item.created_at,
      expiresAt: item.expires_at,
    }));
  if (input.action === "create") {
    const resources = resourcesForSnapshot(ctx);
    const manifest = { resources, runtime: snapshotArtifacts(ctx) };
    const id = randomUUID();
    const expiresAt = optionalTtl(input.ttlMs);
    ctx.store.db
      .prepare(
        "INSERT INTO platform_snapshots(id,environment_id,source_group_id,created_at,expires_at,manifest_json) VALUES(?,?,?,?,?,?)",
      )
      .run(
        id,
        ctx.environmentId,
        ctx.groupId,
        Date.now(),
        expiresAt,
        JSON.stringify(manifest),
      );
    audit(
      ctx.store.db,
      "platform.snapshot.created",
      id,
      String(resources.length),
    );
    return { id, createdAt: Date.now(), expiresAt, resources: resources.length, workers: manifest.runtime.workers.length, sessions: manifest.runtime.sessions.length };
  }
  if (input.action === "restore") {
    if (!ctx.owner) throw new Error("Only the environment owner can restore a snapshot");
    const snapshotId = text(input.snapshotId, "snapshotId", /^[0-9a-f-]{36}$/);
    const targetGroupId = text(
      input.targetGroupId,
      "targetGroupId",
      /^[0-9a-f-]{36}$/,
    );
    const item = row<{ manifest_json: string }>(
      ctx.store.db,
      `SELECT manifest_json FROM platform_snapshots WHERE id=? AND environment_id=? AND ${expired()}`,
      snapshotId,
      ctx.environmentId,
    );
    if (!item) throw new Error("Snapshot is unavailable");
    if (targetGroupId === ctx.groupId)
      throw new Error("Snapshot restore requires a fresh target group");
    assertFreshTargetGroup(ctx, targetGroupId);
    const parsed = JSON.parse(item.manifest_json) as unknown;
    const snapshot = Array.isArray(parsed) ? { resources: parsed, runtime: { workers: [], sessions: [], functions: [], bindings: [] } as RuntimeSnapshot } : object(parsed, "snapshot");
    const manifest = (Array.isArray(snapshot.resources) ? snapshot.resources : []) as Array<{
      domain: string;
      name: string;
      expiresAt: number | null;
      records: Array<{ key: string; value: unknown }>;
      rows?: Array<{ id: string; kind: string; value: unknown }>;
      tables?: Array<{ name: string; schema: Record<string, unknown>; indexes: string[]; rows: Array<{ id: string; value: unknown }> }>;
      collections?: Array<{ name: string; schema: Record<string, unknown>; indexes: string[] }>;
      documentRecords?: Array<{ collection: string; key: string; value: unknown }>;
    }>;
    const runtime = snapshot.runtime as RuntimeSnapshot | undefined;
    const now = Date.now();
    const groups = new Groups(ctx.store);
    const targetGroup = groups.get(targetGroupId);
    if (!targetGroup || targetGroup.environmentId !== ctx.environmentId || targetGroup.state !== "active") throw new Error("Snapshot target group is unavailable");
    ctx.store.db.exec("SAVEPOINT platform_snapshot_restore");
    try {
      for (const source of manifest) {
        const id = randomUUID();
        ctx.store.db
          .prepare(
            "INSERT INTO platform_data_resources(id,domain,environment_id,group_id,name,expires_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
          )
          .run(
            id,
            source.domain,
            ctx.environmentId,
            targetGroupId,
            source.name,
            source.expiresAt,
            now,
            now,
          );
        if (source.domain === "documents" && !source.collections)
          ctx.store.db.prepare("INSERT INTO platform_document_collections(resource_id,name,schema_json,indexes_json,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(id, "default", "{}", "[]", now, now);
        if (source.domain === "databases") {
          const isolated = micro(ctx, id);
          try {
            for (const value of source.rows ?? [])
              isolated
                .prepare(
                  "INSERT INTO rows(id,kind,value_json,revision,created_at,updated_at) VALUES(?,?,?,1,?,?)",
                )
                .run(value.id, value.kind, jsonValue(value.value), now, now);
            for (const table of source.tables ?? []) {
              const schema = logicalSchema(table.schema), indexes = logicalIndexes(table.indexes, schema);
              isolated.prepare("INSERT INTO logical_tables(name,schema_json,indexes_json,created_at,updated_at) VALUES(?,?,?,?,?)").run(text(table.name, "table", collectionName), JSON.stringify(schema), JSON.stringify(indexes), now, now);
              for (const value of table.rows) tablePut(isolated, table.name, text(value.id, "id", recordKey), value.value, 0);
            }
          } finally {
            isolated.close();
          }
        } else if (source.domain === "documents" && source.collections) {
          for (const collection of source.collections) {
            const schema = Object.keys(collection.schema).length ? logicalSchema(collection.schema) : {};
            ctx.store.db.prepare("INSERT INTO platform_document_collections(resource_id,name,schema_json,indexes_json,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(id, text(collection.name, "collection", collectionName), JSON.stringify(schema), JSON.stringify(logicalIndexes(collection.indexes, schema)), now, now);
          }
          for (const record of source.documentRecords ?? []) documentPut(ctx, id, text(record.collection, "collection", collectionName), text(record.key, "key", /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/), record.value, 0);
        } else
          for (const record of source.records)
            ctx.store.db
              .prepare(
                "INSERT INTO platform_data_records(resource_id,key,value_json,revision,updated_at) VALUES(?,?,?,1,?)",
              )
              .run(id, record.key, jsonValue(record.value), now);
        // Clone ownership rather than source grants.  addMember performs the
        // target group's capacity check and remains inside this restore
        // transaction, so any later failure rolls every clone back.
        groups.addMember(targetGroupId, source.domain, id, "owned");
      }
      if (runtime) restoreSnapshotArtifacts({ ...ctx, groupId: targetGroupId }, runtime);
      ctx.store.db.exec("RELEASE SAVEPOINT platform_snapshot_restore");
    } catch (error) {
      ctx.store.db.exec(
        "ROLLBACK TO SAVEPOINT platform_snapshot_restore; RELEASE SAVEPOINT platform_snapshot_restore",
      );
      throw error;
    }
    audit(
      ctx.store.db,
      "platform.snapshot.restored",
      snapshotId,
      targetGroupId,
    );
    return { snapshotId, targetGroupId, resources: manifest.length, workers: runtime?.workers.length ?? 0, sessions: runtime?.sessions.length ?? 0 };
  }
  throw new Error("Unsupported snapshot action");
}
function resourcesForSnapshot(ctx: PlatformContext) {
  return rows<ResourceRow & { domain: string }>(
    ctx.store.db,
    `SELECT id,name,group_id,environment_id,expires_at,revision,created_at,updated_at,domain FROM platform_data_resources WHERE environment_id=? AND group_id=? AND ${expired()} AND id NOT IN (SELECT site_id FROM runtime_session_previews)`,
    ctx.environmentId,
    ctx.groupId,
  ).map((resource) => {
    if (resource.domain === "databases") {
      const isolated = micro(ctx, resource.id);
      try {
        return {
          domain: resource.domain,
          name: resource.name,
          expiresAt: resource.expires_at,
          records: [],
          rows: rows<{ id: string; kind: string; value_json: string }>(
            isolated,
            "SELECT id,kind,value_json FROM rows ORDER BY id",
          ).map((value) => ({
            id: value.id,
            kind: value.kind,
            value: JSON.parse(value.value_json),
          })),
          tables: rows<{ name: string; schema_json: string; indexes_json: string }>(isolated, "SELECT name,schema_json,indexes_json FROM logical_tables ORDER BY name").map((table) => ({ name: table.name, schema: JSON.parse(table.schema_json), indexes: JSON.parse(table.indexes_json), rows: rows<{ id: string; value_json: string }>(isolated, "SELECT id,value_json FROM logical_table_rows WHERE table_name=? ORDER BY id", table.name).map((value) => ({ id: value.id, value: JSON.parse(value.value_json) })) })),
        };
      } finally {
        isolated.close();
      }
    }
    if (resource.domain === "documents") {
      return {
        domain: resource.domain, name: resource.name, expiresAt: resource.expires_at, rows: [], records: [],
        collections: rows<{ name: string; schema_json: string; indexes_json: string }>(ctx.store.db, "SELECT name,schema_json,indexes_json FROM platform_document_collections WHERE resource_id=? ORDER BY name", resource.id).map((item) => ({ name: item.name, schema: JSON.parse(item.schema_json), indexes: JSON.parse(item.indexes_json) })),
        documentRecords: rows<{ collection: string; key: string; value_json: string }>(ctx.store.db, "SELECT collection,key,value_json FROM platform_document_collection_records WHERE resource_id=? ORDER BY collection,key", resource.id).map((item) => ({ collection: item.collection, key: item.key, value: JSON.parse(item.value_json) })),
      };
    }
    return {
      domain: resource.domain,
      name: resource.name,
      expiresAt: resource.expires_at,
      records: rows<RecordRow>(
        ctx.store.db,
        "SELECT key,value_json,revision,updated_at FROM platform_data_records WHERE resource_id=?",
        resource.id,
      ).map((value) => ({
        key: value.key,
        value: JSON.parse(value.value_json),
      })),
    };
  });
}

function assertFreshTargetGroup(ctx: PlatformContext, groupId: string): void {
  const target = row<{
    environment_id: string;
    state: string;
    expires_at: number | null;
  }>(
    ctx.store.db,
    "SELECT environment_id,state,expires_at FROM platform_groups WHERE id=?",
    groupId,
  );
  if (
    !target ||
    target.environment_id !== ctx.environmentId ||
    target.state !== "active" ||
    (target.expires_at !== null && target.expires_at <= Date.now())
  )
    throw new Error("Snapshot target group is unavailable");
  const occupied = ctx.store.db.prepare("SELECT (SELECT count(*) FROM platform_data_resources WHERE group_id = ?) + (SELECT count(*) FROM runtime_workers WHERE group_id = ?) + (SELECT count(*) FROM runtime_sessions WHERE group_id = ?) + (SELECT count(*) FROM runtime_dynamic_sites WHERE group_id = ?) AS count").get(groupId, groupId, groupId, groupId) as { count: number };
  if (Number(occupied.count) !== 0) throw new Error("Snapshot restore requires an empty target group");
}

/** Group deletion invokes this to remove only owned local data and DB files. */
export function cleanupGroup(
  store: { db: DatabaseSync; dataDir: string },
  groupId: string,
): void {
  if (!/^[0-9a-f-]{36}$/.test(groupId)) throw new Error("Group is invalid");
  const resources = rows<{ id: string; domain: string }>(
    store.db,
    "SELECT id,domain FROM platform_data_resources WHERE group_id=?",
    groupId,
  );
  store.db.exec("SAVEPOINT platform_data_group_cleanup");
  try {
    store.db
      .prepare("DELETE FROM platform_data_resources WHERE group_id=?")
      .run(groupId);
    for (const resource of resources)
      forgetResourceOwnership(store.db, resource.domain, resource.id);
    store.db.exec("RELEASE SAVEPOINT platform_data_group_cleanup");
  } catch (error) {
    store.db.exec(
      "ROLLBACK TO SAVEPOINT platform_data_group_cleanup; RELEASE SAVEPOINT platform_data_group_cleanup",
    );
    throw error;
  }
  for (const resource of resources)
    if (resource.domain === "databases")
      removeMicroArtifacts(store.dataDir, resource.id);
}

/** Resolves a static asset for a dedicated, cookie-free public site origin. */
export function siteAsset(
  store: { db: DatabaseSync },
  publicId: string,
  pathname: string,
): { body: Buffer; contentType: string; csp: string } | null {
  if (!/^[a-f0-9]{32}$/.test(publicId)) return null;
  const requested = pathname.replace(/^\/+/, "") || "index.html";
  if (!objectKey.test(requested)) return null;
  const resource = row<ResourceRow>(
    store.db,
    `SELECT r.id,r.name,r.group_id,r.environment_id,r.expires_at,r.public_id,r.revision,r.created_at,r.updated_at FROM platform_data_resources r JOIN platform_groups g ON g.id=r.group_id WHERE r.domain='sites' AND r.public_id=? AND ${expired("r.expires_at")} AND g.state='active' AND (g.expires_at IS NULL OR g.expires_at > ${Date.now()})`,
    publicId,
  );
  if (!resource) return null;
  const version = row<{ files_json: string }>(
    store.db,
    "SELECT files_json FROM platform_site_versions WHERE resource_id=? AND revision=?",
    resource.id,
    resource.revision,
  );
  if (!version) return null;
  const files = JSON.parse(version.files_json) as Record<string, unknown>;
  const encoded = files[requested];
  if (typeof encoded !== "string" || !/^[A-Za-z0-9_-]*$/.test(encoded))
    return null;
  const extension = requested.split(".").at(-1)?.toLowerCase() ?? "";
  const contentType =
    (
      {
        html: "text/html; charset=utf-8",
        css: "text/css; charset=utf-8",
        js: "text/javascript; charset=utf-8",
        json: "application/json; charset=utf-8",
        svg: "image/svg+xml",
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        webp: "image/webp",
        ico: "image/x-icon",
        txt: "text/plain; charset=utf-8",
      } as Record<string, string>
    )[extension] ?? "application/octet-stream";
  return {
    body: Buffer.from(encoded, "base64url"),
    contentType,
    csp: "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
  };
}

export async function execute(
  ctx: PlatformContext,
  domain: string,
  action: string,
  raw: Record<string, unknown>,
): Promise<unknown> {
  const input = { ...raw, action };
  if (domain === "sites") return site(ctx, input);
  if (domain === "snapshots") return snapshot(ctx, input);
  if (!["databases", "documents", "buckets"].includes(domain))
    throw new Error("Unsupported data-plane domain");
  if (domain === "documents") return documentAction(ctx, action, input);
  if (
    domain === "databases" &&
    ["insert", "select", "getRow", "deleteRow", "export", "import", "createTable", "listTables", "putRow", "queryRows", "deleteTableRow", "transaction"].includes(
      action,
    )
  )
    return microDatabaseAction(ctx, action, input);
  if (action === "create") return create(ctx, domain, input);
  if (action === "list") return resources(ctx, domain);
  if (action === "update") return summary(updateResource(ctx, domain, input));
  if (action === "deleteResource") return removeResource(ctx, domain, input);
  if (action === "export") return exportResource(ctx, domain, input);
  if (action === "import") return importResource(ctx, domain, input);
  if (["get", "put", "delete", "listRecords"].includes(action))
    return recordAction(ctx, domain, {
      ...input,
      action: action === "listRecords" ? "list" : action,
    });
  throw new Error("Unsupported data-plane action");
}

export async function tick(deps: PlatformDeps): Promise<void> {
  const now = Date.now();
  const expiredResources = rows<{ id: string; domain: string }>(
    deps.store.db,
    "SELECT id,domain FROM platform_data_resources WHERE expires_at IS NOT NULL AND expires_at <= ?",
    now,
  );
  if (expiredResources.length) {
    deps.store.db.exec("SAVEPOINT platform_data_expiry_cleanup");
    try {
      deps.store.db
        .prepare(
          "DELETE FROM platform_data_resources WHERE expires_at IS NOT NULL AND expires_at <= ?",
        )
        .run(now);
      for (const resource of expiredResources)
        forgetResourceOwnership(deps.store.db, resource.domain, resource.id);
      deps.store.db.exec("RELEASE SAVEPOINT platform_data_expiry_cleanup");
    } catch (error) {
      deps.store.db.exec(
        "ROLLBACK TO SAVEPOINT platform_data_expiry_cleanup; RELEASE SAVEPOINT platform_data_expiry_cleanup",
      );
      throw error;
    }
    for (const resource of expiredResources)
      if (resource.domain === "databases")
        removeMicroArtifacts(deps.store.dataDir, resource.id);
  }
  deps.store.db
    .prepare(
      "DELETE FROM platform_snapshots WHERE expires_at IS NOT NULL AND expires_at <= ?",
    )
    .run(now);
}
