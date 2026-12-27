import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveReferences, validateReferences } from "./references.ts";

export type ResourceType = "postgresql" | "mysql" | "mariadb" | "valkey";
export type ResourceState =
  | "pending"
  | "running"
  | "stopped"
  | "failed"
  | "unknown";

export interface ResourceSummary {
  id: string;
  environmentId: string;
  name: string;
  type: ResourceType;
  pool?: "pgbouncer";
  state: ResourceState;
  lastError: string | null;
}

export interface ResourceOperation {
  resourceId: string;
  operationId: string;
}

export interface ResourceOperationRow {
  id: string;
  resourceId: string;
  state: "queued" | "running" | "succeeded" | "failed";
  attempts: number;
  error: string | null;
  nextAttemptAt: number;
}

export interface ResourceRuntime {
  id: string;
  projectId: string;
  environmentId: string;
  name: string;
  type: ResourceType;
  desired: "running" | "stopped";
  revisionId: string;
  /** Set only when the operator enabled WAL archiving before resource creation. */
  pitrEnabled: boolean;
  /** Immutable at provisioning time. Existing databases preserve direct access. */
  poolEnabled: boolean;
  credentials: ResourceCredentials;
}

/** Internal recovery view. Credentials never leave the control-agent socket. */
export interface ResourceInstance extends ResourceRuntime {
  containerId: string | null;
  state: ResourceState;
  restorePending: boolean;
}

export interface ResourceCredentials {
  adminPassword: string;
  applicationUser: string;
  applicationPassword: string;
  database: string;
}

export interface ResolvedServiceRuntime {
  variables: Record<string, string>;
  bindings: Record<string, ResourceType>;
  environment: Record<string, string>;
}

const resourceNamePattern = /^[a-z][a-z0-9-]{0,62}$/;
const bindingAliasPattern = /^[A-Z][A-Z0-9_]{0,62}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSecretRecord(
  value: unknown,
  field: string,
): Record<string, string> {
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      !bindingAliasPattern.test(key) ||
      typeof item !== "string" ||
      item.length > 8_192
    ) {
      throw new Error(`${field} contains an invalid entry`);
    }
    result[key] = item;
  }
  return result;
}

/**
 * Encrypts secrets before they reach SQLite. The control-plane key is stored
 * outside the database, allowing metadata backups to be handled separately.
 */
export class SecretVault {
  private readonly key: Buffer;

  constructor(dataDir: string) {
    const keyPath = join(dataDir, "secret-key");
    if (!existsSync(keyPath)) {
      writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
      chmodSync(keyPath, 0o600);
    }
    this.key = readFileSync(keyPath);
    if (this.key.byteLength !== 32)
      throw new Error("Knotplane secret key has an invalid length");
  }

  encrypt(value: unknown): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const plaintext = Buffer.from(JSON.stringify(value), "utf8");
    const ciphertext = Buffer.concat([
      cipher.update(plaintext),
      cipher.final(),
    ]);
    return [
      "v1",
      iv.toString("base64url"),
      cipher.getAuthTag().toString("base64url"),
      ciphertext.toString("base64url"),
    ].join(".");
  }

  decrypt<T>(encrypted: string): T {
    const [version, ivText, tagText, ciphertextText, extra] =
      encrypted.split(".");
    if (version !== "v1" || !ivText || !tagText || !ciphertextText || extra)
      throw new Error("Stored secret has an invalid format");
    try {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        this.key,
        Buffer.from(ivText, "base64url"),
      );
      decipher.setAuthTag(Buffer.from(tagText, "base64url"));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(ciphertextText, "base64url")),
        decipher.final(),
      ]);
      return JSON.parse(plaintext.toString("utf8")) as T;
    } catch {
      throw new Error("Stored secret cannot be decrypted");
    }
  }
}

export class ResourceStore {
  private readonly db: DatabaseSync;
  /** Internal use by durable intent stores. Never expose encrypted plaintext through API state. */
  readonly vault: SecretVault;

  constructor(db: DatabaseSync, dataDir = ".data") {
    this.db = db;
    this.vault = new SecretVault(dataDir);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS resources (
        id TEXT PRIMARY KEY,
        environment_id TEXT NOT NULL REFERENCES environments(id),
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('postgresql', 'mysql', 'mariadb', 'valkey')),
        desired TEXT NOT NULL CHECK(desired IN ('running', 'stopped')),
        state TEXT NOT NULL,
        container_id TEXT,
        revision_id TEXT NOT NULL,
        last_error TEXT,
        pool_enabled INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(environment_id, name)
      );
      CREATE TABLE IF NOT EXISTS resource_credentials (
        resource_id TEXT PRIMARY KEY REFERENCES resources(id) ON DELETE CASCADE,
        encrypted_value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS resource_operations (
        id TEXT PRIMARY KEY,
        resource_id TEXT NOT NULL REFERENCES resources(id),
        state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'succeeded', 'failed')),
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS service_runtime_specs (
        service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
        encrypted_variables TEXT NOT NULL,
        bindings_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS revision_runtime_specs (
        revision_id TEXT PRIMARY KEY REFERENCES revisions(id) ON DELETE CASCADE,
        encrypted_variables TEXT NOT NULL,
        encrypted_effective_variables TEXT,
        bindings_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS resources_environment ON resources(environment_id);
    `);
    this.ensureColumn("revision_runtime_specs", "encrypted_effective_variables", "TEXT");
    this.ensureColumn("resources", "restore_pending", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("resources", "pitr_enabled", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("resources", "pool_enabled", "INTEGER NOT NULL DEFAULT 0");
    this.migrateResourceTypeCheck();
  }

  createResource(
    environmentId: string,
    name: string,
    type: ResourceType,
    options: { pool?: "pgbouncer" } = {},
  ): ResourceOperation {
    if (!resourceNamePattern.test(name))
      throw new Error(
        "Resource name must use lowercase letters, numbers, and hyphens",
      );
    if (type !== "postgresql" && type !== "mysql" && type !== "mariadb" && type !== "valkey")
      throw new Error("Unsupported resource type");
    if (options.pool !== undefined && options.pool !== "pgbouncer")
      throw new Error("Unsupported connection pool");
    if (options.pool === "pgbouncer" && type !== "postgresql")
      throw new Error("PgBouncer is available only for PostgreSQL resources");
    const environment = this.db
      .prepare("SELECT 1 FROM environments WHERE id = ?")
      .get(environmentId);
    if (!environment) throw new Error("Environment not found");
    const resourceId = randomUUID();
    const operationId = randomUUID();
    const revisionId = randomUUID();
    const now = Date.now();
    const credentials = this.credentialsFor(resourceId);
    this.db.exec("SAVEPOINT knotplane_resource_mutation");
    try {
      this.db
        .prepare(
          "INSERT INTO resources(id, environment_id, name, type, desired, state, container_id, revision_id, last_error, pitr_enabled, pool_enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 'running', 'pending', NULL, ?, NULL, ?, ?, ?, ?)",
        )
        .run(resourceId, environmentId, name, type, revisionId, type === "postgresql" && process.env.KNOTPLANE_PITR_ENABLED === "1" ? 1 : 0, options.pool === "pgbouncer" ? 1 : 0, now, now);
      this.db
        .prepare(
          "INSERT INTO resource_credentials(resource_id, encrypted_value) VALUES (?, ?)",
        )
        .run(resourceId, this.vault.encrypt(credentials));
      this.db
        .prepare(
          "INSERT INTO resource_operations(id, resource_id, state, error, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, 'queued', NULL, 0, ?, ?, ?)",
        )
        .run(operationId, resourceId, now, now, now);
      this.db.exec("RELEASE SAVEPOINT knotplane_resource_mutation");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT knotplane_resource_mutation; RELEASE SAVEPOINT knotplane_resource_mutation");
      throw error;
    }
    return { resourceId, operationId };
  }

  nextOperation(): ResourceOperationRow | null {
    const row = this.db
      .prepare(
        "SELECT id, resource_id, state, attempts, error, next_attempt_at FROM resource_operations WHERE state = 'queued' AND next_attempt_at <= ? ORDER BY created_at LIMIT 1",
      )
      .get(Date.now()) as Record<string, unknown> | undefined;
    return row ? this.mapOperation(row) : null;
  }

  startOperation(id: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE resource_operations SET state = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ? AND state = 'queued'",
      )
      .run(Date.now(), id);
    return result.changes === 1;
  }

  completeOperation(
    operation: ResourceOperationRow,
    result: { containerId: string | null; state: "running" | "stopped" },
  ): void {
    const now = Date.now();
    this.db.exec("SAVEPOINT knotplane_resource_mutation");
    try {
      this.db
        .prepare(
          "UPDATE resource_operations SET state = 'succeeded', error = NULL, updated_at = ? WHERE id = ?",
        )
        .run(now, operation.id);
      this.completeResource(
        operation.resourceId,
        result.state,
        result.containerId,
      );
      this.db.exec("RELEASE SAVEPOINT knotplane_resource_mutation");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT knotplane_resource_mutation; RELEASE SAVEPOINT knotplane_resource_mutation");
      throw error;
    }
  }

  failOperation(operation: ResourceOperationRow, message: string): void {
    const attempts = operation.attempts + 1;
    const retry = attempts < 3;
    const now = Date.now();
    const error = message.slice(0, 800);
    this.db.exec("SAVEPOINT knotplane_resource_mutation");
    try {
      this.db
        .prepare(
          "UPDATE resource_operations SET state = ?, error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?",
        )
        .run(
          retry ? "queued" : "failed",
          error,
          now + Math.min(30_000, 1_000 * 2 ** Math.max(0, attempts - 1)),
          now,
          operation.id,
        );
      this.db
        .prepare(
          "UPDATE resources SET state = ?, last_error = ?, updated_at = ? WHERE id = ?",
        )
        .run(retry ? "pending" : "failed", error, now, operation.resourceId);
      this.db.exec("RELEASE SAVEPOINT knotplane_resource_mutation");
    } catch (failure) {
      this.db.exec("ROLLBACK TO SAVEPOINT knotplane_resource_mutation; RELEASE SAVEPOINT knotplane_resource_mutation");
      throw failure;
    }
  }

  recoverPendingOperations(): void {
    const now = Date.now();
    this.db
      .prepare(
        "UPDATE resource_operations SET state = 'queued', next_attempt_at = ?, updated_at = ? WHERE state = 'running'",
      )
      .run(now, now);
    const active = new Set(
      (
        this.db
          .prepare(
            "SELECT resource_id FROM resource_operations WHERE state IN ('queued', 'running')",
          )
          .all() as Array<{ resource_id: string }>
      ).map((item) => item.resource_id),
    );
    const resources = this.db
      .prepare("SELECT id, desired FROM resources WHERE restore_pending = 0")
      .all() as Array<{ id: string; desired: "running" | "stopped" }>;
    for (const resource of resources) {
      if (active.has(resource.id)) continue;
      const operationId = randomUUID();
      this.db
        .prepare(
          "UPDATE resources SET state = ?, updated_at = ? WHERE id = ?",
        )
        .run(resource.desired === "running" ? "pending" : "stopped", now, resource.id);
      this.db
        .prepare(
          "INSERT INTO resource_operations(id, resource_id, state, error, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, 'queued', NULL, 0, ?, ?, ?)",
        )
        .run(operationId, resource.id, now, now, now);
    }
  }

  stopResource(resourceId: string): string {
    const resource = this.resourceRuntime(resourceId);
    if (!resource) throw new Error("Resource not found");
    const operationId = randomUUID();
    const now = Date.now();
    this.db.exec("SAVEPOINT knotplane_resource_mutation");
    try {
      this.db.prepare(
        "UPDATE resources SET desired = 'stopped', state = 'pending', last_error = NULL, updated_at = ? WHERE id = ?",
      ).run(now, resourceId);
      this.db.prepare(
        "INSERT INTO resource_operations(id, resource_id, state, error, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, 'queued', NULL, 0, ?, ?, ?)",
      ).run(operationId, resourceId, now, now, now);
      this.db.exec("RELEASE SAVEPOINT knotplane_resource_mutation");
      return operationId;
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT knotplane_resource_mutation; RELEASE SAVEPOINT knotplane_resource_mutation");
      throw error;
    }
  }

  hasInFlightOperation(resourceId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM resource_operations WHERE resource_id = ? AND state IN ('queued','running') LIMIT 1").get(resourceId));
  }

  /** Removes metadata only after the Agent has removed the exact owned resource. */
  removeClosedPreviewResource(resourceId: string): void {
    const resource = this.resourceRuntime(resourceId);
    const environment = resource ? this.db.prepare("SELECT source_environment_id, closed_at FROM environments WHERE id = ?").get(resource.environmentId) as { source_environment_id: string | null; closed_at: number | null } | undefined : undefined;
    if (!resource || !environment || !environment.source_environment_id || environment.closed_at === null)
      throw new Error("Only a closed preview resource can be removed");
    if (this.hasInFlightOperation(resourceId)) throw new Error("Preview resource cleanup is still in progress");
    this.db.exec("SAVEPOINT knotplane_preview_resource_remove");
    try {
      this.db.prepare("DELETE FROM resource_operations WHERE resource_id = ?").run(resourceId);
      this.db.prepare("DELETE FROM resource_credentials WHERE resource_id = ?").run(resourceId);
      this.db.prepare("DELETE FROM resources WHERE id = ?").run(resourceId);
      this.db.exec("RELEASE SAVEPOINT knotplane_preview_resource_remove");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT knotplane_preview_resource_remove; RELEASE SAVEPOINT knotplane_preview_resource_remove");
      throw error;
    }
  }

  retryResource(resourceId: string): string {
    const resource = this.resourceRuntime(resourceId);
    if (!resource) throw new Error("Resource not found");
    const operationId = randomUUID();
    const now = Date.now();
    this.db.exec("SAVEPOINT knotplane_resource_mutation");
    try {
      this.db.prepare(
        "UPDATE resources SET state = ?, last_error = NULL, updated_at = ? WHERE id = ?",
      ).run(resource.desired === "running" ? "pending" : "stopped", now, resourceId);
      this.db.prepare(
        "INSERT INTO resource_operations(id, resource_id, state, error, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, 'queued', NULL, 0, ?, ?, ?)",
      ).run(operationId, resourceId, now, now, now);
      this.db.exec("RELEASE SAVEPOINT knotplane_resource_mutation");
      return operationId;
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT knotplane_resource_mutation; RELEASE SAVEPOINT knotplane_resource_mutation");
      throw error;
    }
  }

  listResources(): ResourceSummary[] {
    const rows = this.db
      .prepare(
        "SELECT id, environment_id, name, type, state, last_error, restore_pending, pool_enabled FROM resources ORDER BY name",
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      environmentId: String(row.environment_id),
      name: String(row.name),
      type: row.type as ResourceType,
      ...(Number(row.pool_enabled) === 1 ? { pool: "pgbouncer" as const } : {}),
      state: Number(row.restore_pending) === 1 && row.state !== "failed" ? "pending" : row.state as ResourceState,
      lastError: row.last_error as string | null,
    }));
  }

  resourceRuntime(resourceId: string): ResourceRuntime | null {
    const row = this.db
      .prepare(
        `SELECT r.id, r.environment_id, r.name, r.type, r.desired, r.revision_id, r.pitr_enabled, r.pool_enabled, e.project_id, c.encrypted_value
      FROM resources r JOIN environments e ON e.id = r.environment_id
      JOIN resource_credentials c ON c.resource_id = r.id WHERE r.id = ?`,
      )
      .get(resourceId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      environmentId: String(row.environment_id),
      name: String(row.name),
      type: row.type as ResourceType,
      desired: row.desired as "running" | "stopped",
      revisionId: String(row.revision_id),
      pitrEnabled: Number(row.pitr_enabled) === 1,
      poolEnabled: Number(row.pool_enabled) === 1,
      credentials: this.vault.decrypt<ResourceCredentials>(
        String(row.encrypted_value),
      ),
    };
  }

  resourceInstance(resourceId: string): ResourceInstance | null {
    const row = this.db.prepare(
      `SELECT r.id, r.environment_id, r.name, r.type, r.desired, r.revision_id, r.container_id, r.state, r.restore_pending, r.pitr_enabled, r.pool_enabled, e.project_id, c.encrypted_value
       FROM resources r JOIN environments e ON e.id = r.environment_id
       JOIN resource_credentials c ON c.resource_id = r.id WHERE r.id = ?`,
    ).get(resourceId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id), projectId: String(row.project_id), environmentId: String(row.environment_id),
      name: String(row.name), type: row.type as ResourceType, desired: row.desired as "running" | "stopped",
      revisionId: String(row.revision_id), containerId: row.container_id as string | null,
      state: row.state as ResourceState, restorePending: Number(row.restore_pending) === 1,
      pitrEnabled: Number(row.pitr_enabled) === 1,
      poolEnabled: Number(row.pool_enabled) === 1,
      credentials: this.vault.decrypt<ResourceCredentials>(String(row.encrypted_value)),
    };
  }

  setRestorePending(resourceId: string, pending: boolean): void {
    const result = this.db.prepare("UPDATE resources SET restore_pending = ?, updated_at = ? WHERE id = ?")
      .run(pending ? 1 : 0, Date.now(), resourceId);
    if (result.changes !== 1) throw new Error("Resource not found");
  }

  failRestore(resourceId: string, message: string): void {
    const result = this.db.prepare("UPDATE resources SET state = 'failed', restore_pending = 1, last_error = ?, updated_at = ? WHERE id = ?")
      .run(message.slice(0, 800), Date.now(), resourceId);
    if (result.changes !== 1) throw new Error("Resource not found");
  }

  completeResource(
    resourceId: string,
    state: "running" | "stopped",
    containerId: string | null,
  ): void {
    this.db
      .prepare(
        "UPDATE resources SET state = ?, container_id = ?, last_error = NULL, updated_at = ? WHERE id = ?",
      )
      .run(state, containerId, Date.now(), resourceId);
  }

  failResource(resourceId: string, message: string): void {
    this.db
      .prepare(
        "UPDATE resources SET state = 'failed', last_error = ?, updated_at = ? WHERE id = ?",
      )
      .run(message.slice(0, 800), Date.now(), resourceId);
  }

  redactError(resourceId: string, message: string): string {
    const resource = this.resourceRuntime(resourceId);
    if (!resource) return message;
    const values = [
      resource.credentials.adminPassword,
      resource.credentials.applicationPassword,
      this.connectionUrl(resource),
    ];
    let redacted = message;
    for (const value of values)
      redacted = redacted.split(value).join("[REDACTED]");
    return redacted;
  }

  saveServiceRuntime(
    serviceId: string,
    environmentId: string,
    variables: unknown,
    bindings: unknown,
  ): void {
    const validatedVariables = parseSecretRecord(variables, "variables");
    const bindingEntries = parseSecretRecord(bindings, "bindings");
    validateRuntimeNames(validatedVariables, bindingEntries);
    validateReferences(validatedVariables, bindingEntries);
    for (const resourceId of Object.values(bindingEntries)) {
      const resource = this.db
        .prepare("SELECT 1 FROM resources WHERE id = ? AND environment_id = ? AND restore_pending = 0")
        .get(resourceId, environmentId);
      if (!resource)
        throw new Error(
          "Binding must reference a resource in the same environment",
        );
    }
    this.db
      .prepare(
        `INSERT INTO service_runtime_specs(service_id, encrypted_variables, bindings_json) VALUES (?, ?, ?)
      ON CONFLICT(service_id) DO UPDATE SET encrypted_variables = excluded.encrypted_variables, bindings_json = excluded.bindings_json`,
      )
      .run(
        serviceId,
        this.vault.encrypt(validatedVariables),
        JSON.stringify(bindingEntries),
      );
  }

  saveRevisionRuntime(
    revisionId: string,
    environmentId: string,
    variables: unknown,
    bindings: unknown,
    effectiveVariables: unknown = variables,
  ): void {
    const validatedVariables = parseSecretRecord(variables, "variables");
    const validatedEffectiveVariables = parseSecretRecord(effectiveVariables, "variables");
    const bindingEntries = this.validatedBindings(environmentId, bindings);
    validateRuntimeNames(validatedVariables, bindingEntries);
    validateReferences(validatedVariables, bindingEntries);
    validateRuntimeNames(validatedEffectiveVariables, bindingEntries);
    validateReferences(validatedEffectiveVariables, bindingEntries);
    this.db
      .prepare(
        `INSERT INTO revision_runtime_specs(revision_id, encrypted_variables, encrypted_effective_variables, bindings_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(revision_id) DO UPDATE SET encrypted_variables = excluded.encrypted_variables, encrypted_effective_variables = excluded.encrypted_effective_variables, bindings_json = excluded.bindings_json`,
      )
      .run(
        revisionId,
        this.vault.encrypt(validatedVariables),
        this.vault.encrypt(validatedEffectiveVariables),
        JSON.stringify(bindingEntries),
      );
  }

  runtimeMetadata(revisionId: string): {
    variableNames: string[];
    bindings: Record<string, string>;
  } {
    const spec = this.db
      .prepare(
        "SELECT encrypted_variables, encrypted_effective_variables, bindings_json FROM revision_runtime_specs WHERE revision_id = ?",
      )
      .get(revisionId) as
      | { encrypted_variables: string; encrypted_effective_variables: string | null; bindings_json: string }
      | undefined;
    if (!spec) return { variableNames: [], bindings: {} };
    return {
      variableNames: Object.keys(
        this.vault.decrypt<Record<string, string>>(spec.encrypted_variables),
      ).sort(),
      bindings: JSON.parse(spec.bindings_json) as Record<string, string>,
    };
  }

  revisionVariables(revisionId: string): Record<string, string> {
    const spec = this.db.prepare(
      "SELECT encrypted_variables FROM revision_runtime_specs WHERE revision_id = ?",
    ).get(revisionId) as { encrypted_variables: string } | undefined;
    return spec ? this.vault.decrypt<Record<string, string>>(spec.encrypted_variables) : {};
  }

  revisionEffectiveVariables(revisionId: string): Record<string, string> {
    const spec = this.db.prepare(
      "SELECT encrypted_variables, encrypted_effective_variables FROM revision_runtime_specs WHERE revision_id = ?",
    ).get(revisionId) as { encrypted_variables: string; encrypted_effective_variables: string | null } | undefined;
    return spec ? this.vault.decrypt<Record<string, string>>(spec.encrypted_effective_variables ?? spec.encrypted_variables) : {};
  }

  redactionValues(revisionId: string, environmentId: string): string[] {
    const spec = this.db
      .prepare(
      "SELECT encrypted_variables, encrypted_effective_variables, bindings_json FROM revision_runtime_specs WHERE revision_id = ?",
      )
      .get(revisionId) as
      | { encrypted_variables: string; encrypted_effective_variables: string | null; bindings_json: string }
      | undefined;
    if (!spec) return [];
    const variables = this.vault.decrypt<Record<string, string>>(spec.encrypted_effective_variables ?? spec.encrypted_variables);
    const values = Object.values(variables);
    const bindings = JSON.parse(spec.bindings_json) as Record<string, string>;
    for (const resourceId of Object.values(bindings)) {
      const resource = this.resourceRuntime(resourceId);
      if (!resource || resource.environmentId !== environmentId) continue;
      const url = this.connectionUrl(resource);
      values.push(
        url,
        resource.credentials.applicationPassword,
        resource.credentials.adminPassword,
      );
      try {
        const parsed = new URL(url);
        if (parsed.password) values.push(decodeURIComponent(parsed.password));
      } catch {
        // Keep the exact generated URL in the redaction set if URL parsing changes.
      }
    }
    try {
      const bindingUrls: Record<string, string> = {};
      for (const [alias, resourceId] of Object.entries(bindings)) {
        const resource = this.resourceRuntime(resourceId);
        if (resource && resource.environmentId === environmentId) bindingUrls[alias] = this.connectionUrl(resource);
      }
      values.push(...Object.values(resolveReferences(variables, bindingUrls)));
    } catch {
      // Invalid historical values are still redacted in their stored form.
    }
    return [...new Set(values.filter((value) => value.length > 0))];
  }

  resolveServiceRuntime(
    serviceId: string,
    environmentId: string,
  ): ResolvedServiceRuntime {
    const spec = this.db
      .prepare(
        "SELECT encrypted_variables, bindings_json FROM service_runtime_specs WHERE service_id = ?",
      )
      .get(serviceId) as
      | { encrypted_variables: string; bindings_json: string }
      | undefined;
    if (!spec) return { variables: {}, bindings: {}, environment: {} };
    const variables = this.vault.decrypt<Record<string, string>>(
      spec.encrypted_variables,
    );
    const requestedBindings = JSON.parse(spec.bindings_json) as Record<
      string,
      string
    >;
    const bindings: Record<string, ResourceType> = {};
    const bindingUrls: Record<string, string> = {};
    for (const [alias, resourceId] of Object.entries(requestedBindings)) {
      const resource = this.db
        .prepare(
          "SELECT type FROM resources WHERE id = ? AND environment_id = ? AND state = 'running' AND restore_pending = 0",
        )
        .get(resourceId, environmentId) as { type: ResourceType } | undefined;
      if (!resource) throw new Error(`Binding ${alias} is unavailable`);
      bindings[alias] = resource.type;
      const runtime = this.resourceRuntime(resourceId);
      if (!runtime) throw new Error(`Binding ${alias} is unavailable`);
      bindingUrls[alias] = this.connectionUrl(runtime);
    }
    validateReferences(variables, requestedBindings);
    const environment = { ...resolveReferences(variables, bindingUrls), ...bindingUrls };
    environment.KNOTPLANE_BINDINGS = JSON.stringify(bindings);
    return { variables, bindings, environment };
  }

  resolveRevisionRuntime(
    revisionId: string,
    environmentId: string,
  ): ResolvedServiceRuntime {
    const spec = this.db
      .prepare(
        "SELECT encrypted_variables, encrypted_effective_variables, bindings_json FROM revision_runtime_specs WHERE revision_id = ?",
      )
      .get(revisionId) as
      | { encrypted_variables: string; encrypted_effective_variables: string | null; bindings_json: string }
      | undefined;
    if (!spec) return { variables: {}, bindings: {}, environment: {} };
    return this.resolveRuntimeSpec({ ...spec, encrypted_variables: spec.encrypted_effective_variables ?? spec.encrypted_variables }, environmentId);
  }

  private validatedBindings(
    environmentId: string,
    bindings: unknown,
  ): Record<string, string> {
    const bindingEntries = parseSecretRecord(bindings, "bindings");
    for (const resourceId of Object.values(bindingEntries)) {
      const resource = this.db
        .prepare("SELECT 1 FROM resources WHERE id = ? AND environment_id = ?")
        .get(resourceId, environmentId);
      if (!resource)
        throw new Error(
          "Binding must reference a resource in the same environment",
        );
    }
    return bindingEntries;
  }

  private resolveRuntimeSpec(
    spec: { encrypted_variables: string; bindings_json: string },
    environmentId: string,
  ): ResolvedServiceRuntime {
    const variables = this.vault.decrypt<Record<string, string>>(
      spec.encrypted_variables,
    );
    const requestedBindings = JSON.parse(spec.bindings_json) as Record<
      string,
      string
    >;
    const bindings: Record<string, ResourceType> = {};
    const bindingUrls: Record<string, string> = {};
    for (const [alias, resourceId] of Object.entries(requestedBindings)) {
      const resource = this.db
        .prepare(
          "SELECT type FROM resources WHERE id = ? AND environment_id = ? AND state = 'running' AND restore_pending = 0",
        )
        .get(resourceId, environmentId) as { type: ResourceType } | undefined;
      if (!resource) throw new Error(`Binding ${alias} is unavailable`);
      bindings[alias] = resource.type;
      const runtime = this.resourceRuntime(resourceId);
      if (!runtime) throw new Error(`Binding ${alias} is unavailable`);
      bindingUrls[alias] = this.connectionUrl(runtime);
    }
    validateReferences(variables, requestedBindings);
    const environment = { ...resolveReferences(variables, bindingUrls), ...bindingUrls };
    environment.KNOTPLANE_BINDINGS = JSON.stringify(bindings);
    return { variables, bindings, environment };
  }

  private credentialsFor(resourceId: string): ResourceCredentials {
    const suffix = resourceId.replaceAll("-", "").slice(0, 12);
    return {
      adminPassword: randomBytes(24).toString("base64url"),
      applicationUser: `app_${suffix}`,
      applicationPassword: randomBytes(24).toString("base64url"),
      database: `db_${suffix}`,
    };
  }

  private connectionUrl(resource: ResourceRuntime): string {
    const host = `knotplane-resource-${resource.id}`;
    if (resource.type === "postgresql") {
      const credentials = resource.credentials;
      return `postgresql://${encodeURIComponent(credentials.applicationUser)}:${encodeURIComponent(credentials.applicationPassword)}@${host}:5432/${credentials.database}`;
    }
    if (resource.type === "mysql" || resource.type === "mariadb") {
      const credentials = resource.credentials;
      return `mysql://${encodeURIComponent(credentials.applicationUser)}:${encodeURIComponent(credentials.applicationPassword)}@${host}:3306/${credentials.database}`;
    }
    return `redis://:${encodeURIComponent(resource.credentials.applicationPassword)}@${host}:6379`;
  }

  private mapOperation(row: Record<string, unknown>): ResourceOperationRow {
    return {
      id: String(row.id),
      resourceId: String(row.resource_id),
      state: row.state as ResourceOperationRow["state"],
      attempts: Number(row.attempts),
      error: row.error as string | null,
      nextAttemptAt: Number(row.next_attempt_at),
    };
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((item) => item.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  /** SQLite cannot alter a CHECK constraint.  Keep existing installations
   * usable when new managed database engines are introduced. */
  private migrateResourceTypeCheck(): void {
    const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'resources'")
      .get() as { sql?: string } | undefined;
    if (row?.sql?.includes("'mysql'") && row.sql.includes("'mariadb'")) return;
    this.db.exec("PRAGMA foreign_keys = OFF");
    try {
      this.db.exec(`
        BEGIN IMMEDIATE;
        ALTER TABLE resource_credentials RENAME TO resource_credentials_legacy;
        ALTER TABLE resource_operations RENAME TO resource_operations_legacy;
        ALTER TABLE resources RENAME TO resources_legacy;
        CREATE TABLE resources (
          id TEXT PRIMARY KEY,
          environment_id TEXT NOT NULL REFERENCES environments(id),
          name TEXT NOT NULL,
          type TEXT NOT NULL CHECK(type IN ('postgresql', 'mysql', 'mariadb', 'valkey')),
          desired TEXT NOT NULL CHECK(desired IN ('running', 'stopped')),
          state TEXT NOT NULL,
          container_id TEXT,
          revision_id TEXT NOT NULL,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          restore_pending INTEGER NOT NULL DEFAULT 0,
          pitr_enabled INTEGER NOT NULL DEFAULT 0,
          pool_enabled INTEGER NOT NULL DEFAULT 0,
          UNIQUE(environment_id, name)
        );
        INSERT INTO resources(id, environment_id, name, type, desired, state, container_id, revision_id, last_error, created_at, updated_at, restore_pending, pitr_enabled, pool_enabled)
          SELECT id, environment_id, name, type, desired, state, container_id, revision_id, last_error, created_at, updated_at,
            COALESCE(restore_pending, 0), COALESCE(pitr_enabled, 0), COALESCE(pool_enabled, 0) FROM resources_legacy;
        CREATE TABLE resource_credentials (
          resource_id TEXT PRIMARY KEY REFERENCES resources(id) ON DELETE CASCADE,
          encrypted_value TEXT NOT NULL
        );
        INSERT INTO resource_credentials(resource_id, encrypted_value)
          SELECT resource_id, encrypted_value FROM resource_credentials_legacy;
        CREATE TABLE resource_operations (
          id TEXT PRIMARY KEY,
          resource_id TEXT NOT NULL REFERENCES resources(id),
          state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'succeeded', 'failed')),
          error TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO resource_operations(id, resource_id, state, error, attempts, next_attempt_at, created_at, updated_at)
          SELECT id, resource_id, state, error, attempts, next_attempt_at, created_at, updated_at FROM resource_operations_legacy;
        DROP TABLE resource_credentials_legacy;
        DROP TABLE resource_operations_legacy;
        DROP TABLE resources_legacy;
        CREATE INDEX IF NOT EXISTS resources_environment ON resources(environment_id);
        COMMIT;
      `);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.db.exec("PRAGMA foreign_keys = ON");
    }
  }
}

function validateRuntimeNames(
  variables: Record<string, string>,
  bindings: Record<string, string>,
): void {
  if ("KNOTPLANE_BINDINGS" in variables || "KNOTPLANE_BINDINGS" in bindings) {
    throw new Error(
      "KNOTPLANE_BINDINGS is reserved for Knotplane runtime metadata",
    );
  }
  for (const name of Object.keys(variables)) {
    if (name in bindings) {
      throw new Error(`Variable and binding aliases must be distinct: ${name}`);
    }
  }
}
