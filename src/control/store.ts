import { DatabaseSync } from "node:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import type {
  DesiredState,
  OperationState,
  ServiceSpec,
  ServiceState,
  ServiceSummary,
} from "./types.ts";
import { ResourceStore } from "./resources.ts";

export interface ServiceRow extends ServiceSummary {
  projectId: string;
  spec: ServiceSpec;
}

export interface OperationRow {
  id: string;
  serviceId: string;
  revisionId: string;
  desired: DesiredState;
  state: OperationState;
  error: string | null;
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
  updatedAt: number;
}

export class Store {
  readonly db: DatabaseSync;
  readonly setupTokenPath: string;
  readonly dataDir: string;
  readonly resources: ResourceStore;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.setupTokenPath = join(dataDir, "setup-token");
    this.db = new DatabaseSync(join(dataDir, "control.sqlite"));
    this.db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
    );
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, password_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS environments (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(project_id, name));
      CREATE TABLE IF NOT EXISTS services (id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), name TEXT NOT NULL, image TEXT NOT NULL, desired TEXT NOT NULL CHECK(desired IN ('running','stopped')), state TEXT NOT NULL, container_id TEXT, revision_id TEXT NOT NULL, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(environment_id, name));
      CREATE TABLE IF NOT EXISTS revisions (id TEXT PRIMARY KEY, service_id TEXT NOT NULL REFERENCES services(id), spec_json TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, service_id TEXT NOT NULL REFERENCES services(id), revision_id TEXT, desired TEXT, state TEXT NOT NULL, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, idempotency_key TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(service_id, idempotency_key));
      CREATE TABLE IF NOT EXISTS audit_events (id TEXT PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, target_id TEXT, detail TEXT, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS operations_ready ON operations(state, next_attempt_at);
    `);
    this.ensureColumn("services", "applied_revision_id", "TEXT");
    this.ensureColumn("operations", "revision_id", "TEXT");
    this.ensureColumn("operations", "desired", "TEXT");
    this.resources = new ResourceStore(this.db, dataDir);
  }

  close(): void {
    this.db.close();
  }

  initialized(): boolean {
    return this.getSetting("initialized") === "true";
  }
  instanceId(): string {
    const existing = this.getSetting("instance_id");
    if (existing) return existing;
    const id = randomUUID();
    this.setting("instance_id", id);
    return id;
  }
  private getSetting(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }
  private setting(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  setupToken(): string | null {
    if (this.initialized()) return null;
    if (!existsSync(this.setupTokenPath)) {
      writeFileSync(
        this.setupTokenPath,
        randomBytes(24).toString("base64url"),
        { encoding: "utf8", mode: 0o600 },
      );
      chmodSync(this.setupTokenPath, 0o600);
    }
    return readFileSync(this.setupTokenPath, "utf8").trim();
  }

  completeSetup(passwordHash: string): string {
    if (this.initialized()) throw new Error("Knotplane is already initialized");
    const id = randomUUID();
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT INTO users(id, password_hash, created_at) VALUES (?, ?, ?)",
        )
        .run(id, passwordHash, now);
      this.setting("initialized", "true");
      this.audit("owner", "setup.completed", id, null);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (existsSync(this.setupTokenPath)) unlinkSync(this.setupTokenPath);
    return id;
  }

  owner(): { id: string; passwordHash: string } | null {
    const row = this.db
      .prepare(
        "SELECT id, password_hash FROM users ORDER BY created_at LIMIT 1",
      )
      .get() as { id: string; password_hash: string } | undefined;
    return row ? { id: row.id, passwordHash: row.password_hash } : null;
  }
  createSession(userId: string, ttlMs: number): string {
    const id = randomBytes(32).toString("base64url");
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO sessions(id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(id, userId, now + ttlMs, now);
    return id;
  }
  validSession(id: string | undefined): boolean {
    if (!id) return false;
    const now = Date.now();
    this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM sessions WHERE id = ? AND expires_at > ?")
        .get(id, now),
    );
  }
  removeSession(id: string | undefined): void {
    if (id) this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  createProject(name: string): { id: string; name: string } {
    const item = { id: randomUUID(), name };
    this.db
      .prepare("INSERT INTO projects(id, name, created_at) VALUES (?, ?, ?)")
      .run(item.id, item.name, Date.now());
    this.audit("owner", "project.created", item.id, item.name);
    return item;
  }
  createEnvironment(
    projectId: string,
    name: string,
  ): { id: string; projectId: string; name: string } {
    const exists = this.db
      .prepare("SELECT 1 FROM projects WHERE id = ?")
      .get(projectId);
    if (!exists) throw new Error("Project not found");
    const item = { id: randomUUID(), projectId, name };
    this.db
      .prepare(
        "INSERT INTO environments(id, project_id, name, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(item.id, item.projectId, item.name, Date.now());
    this.audit("owner", "environment.created", item.id, name);
    return item;
  }
  createService(
    environmentId: string,
    name: string,
    spec: ServiceSpec,
    idempotencyKey: string | null,
  ): { serviceId: string; operationId: string } {
    const replay = this.operationForAnyKey(idempotencyKey);
    if (replay) return replay;
    const environment = this.db
      .prepare("SELECT 1 FROM environments WHERE id = ?")
      .get(environmentId);
    if (!environment) throw new Error("Environment not found");
    this.ensureDomainsAvailable(spec.domains, null);
    const serviceId = randomUUID();
    const revisionId = randomUUID();
    const operationId = randomUUID();
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT INTO services(id, environment_id, name, image, desired, state, container_id, revision_id, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, 'running', 'pending', NULL, ?, NULL, ?, ?)",
        )
        .run(
          serviceId,
          environmentId,
          name,
          sourceImage(spec),
          revisionId,
          now,
          now,
        );
      this.db
        .prepare(
          "INSERT INTO revisions(id, service_id, spec_json, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(revisionId, serviceId, JSON.stringify(publicSpec(spec)), now);
      this.resources.saveRevisionRuntime(
        revisionId,
        environmentId,
        spec.variables,
        spec.bindings,
      );
      this.insertOperation(
        operationId,
        serviceId,
        revisionId,
        "running",
        now,
        idempotencyKey,
      );
      this.audit("owner", "service.created", serviceId, spec.source.kind);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { serviceId, operationId };
  }
  setDesired(
    serviceId: string,
    desired: DesiredState,
    idempotencyKey: string | null,
  ): { serviceId: string; operationId: string } {
    const existing = this.operationForKey(serviceId, idempotencyKey);
    if (existing) return { serviceId, operationId: existing };
    const service = this.serviceWithSpec(serviceId);
    if (!service) throw new Error("Service not found");
    const now = Date.now();
    const operationId = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "UPDATE services SET desired = ?, state = 'pending', last_error = NULL, updated_at = ? WHERE id = ?",
        )
        .run(desired, now, serviceId);
      this.insertOperation(
        operationId,
        serviceId,
        service.revisionId,
        desired,
        now,
        idempotencyKey,
      );
      this.audit("owner", "service.desired_changed", serviceId, desired);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { serviceId, operationId };
  }
  deploy(
    serviceId: string,
    spec: ServiceSpec,
    idempotencyKey: string | null,
    preserveVariables = false,
    preserveBindings = false,
  ): { serviceId: string; operationId: string } {
    const existing = this.operationForKey(serviceId, idempotencyKey);
    if (existing) return { serviceId, operationId: existing };
    const current = this.serviceWithSpec(serviceId);
    if (!current) throw new Error("Service not found");
    this.ensureDomainsAvailable(spec.domains, serviceId);
    const revisionId = randomUUID();
    const operationId = randomUUID();
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT INTO revisions(id, service_id, spec_json, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(revisionId, serviceId, JSON.stringify(publicSpec(spec)), now);
      const previousRuntime =
        preserveVariables || preserveBindings
          ? this.resources.resolveRevisionRuntime(
              current.revisionId,
              current.environmentId,
            )
          : null;
      const previousMetadata = preserveBindings
        ? this.resources.runtimeMetadata(current.revisionId)
        : null;
      this.resources.saveRevisionRuntime(
        revisionId,
        current.environmentId,
        preserveVariables ? (previousRuntime?.variables ?? {}) : spec.variables,
        preserveBindings ? (previousMetadata?.bindings ?? {}) : spec.bindings,
      );
      this.db
        .prepare(
          "UPDATE services SET image = ?, desired = 'running', state = 'pending', revision_id = ?, last_error = NULL, updated_at = ? WHERE id = ?",
        )
        .run(sourceImage(spec), revisionId, now, serviceId);
      this.insertOperation(
        operationId,
        serviceId,
        revisionId,
        "running",
        now,
        idempotencyKey,
      );
      this.audit("owner", "service.deployed", serviceId, revisionId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { serviceId, operationId };
  }
  rollback(
    serviceId: string,
    idempotencyKey: string | null,
  ): { serviceId: string; operationId: string } {
    const existing = this.operationForKey(serviceId, idempotencyKey);
    if (existing) return { serviceId, operationId: existing };
    const current = this.serviceWithSpec(serviceId);
    if (!current) throw new Error("Service not found");
    const revision = this.db
      .prepare(
        "SELECT r.id, r.spec_json FROM operations o JOIN revisions r ON r.id = o.revision_id WHERE o.service_id = ? AND o.state = 'succeeded' AND o.desired = 'running' AND o.revision_id <> ? ORDER BY o.rowid DESC LIMIT 1",
      )
      .get(serviceId, current.revisionId) as
      | { id: string; spec_json: string }
      | undefined;
    if (!revision) throw new Error("No earlier revision is available");
    const spec = parseSpec(revision.spec_json);
    this.ensureDomainsAvailable(spec.domains, serviceId);
    const operationId = randomUUID();
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "UPDATE services SET image = ?, desired = 'running', state = 'pending', revision_id = ?, last_error = NULL, updated_at = ? WHERE id = ?",
        )
        .run(sourceImage(spec), revision.id, now, serviceId);
      this.insertOperation(
        operationId,
        serviceId,
        revision.id,
        "running",
        now,
        idempotencyKey,
      );
      this.audit("owner", "service.rolled_back", serviceId, revision.id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { serviceId, operationId };
  }
  private operationForKey(
    serviceId: string,
    key: string | null,
  ): string | null {
    if (!key) return null;
    const row = this.db
      .prepare(
        "SELECT id FROM operations WHERE service_id = ? AND idempotency_key = ?",
      )
      .get(serviceId, key) as { id: string } | undefined;
    return row?.id ?? null;
  }
  private operationForAnyKey(
    key: string | null,
  ): { serviceId: string; operationId: string } | null {
    if (!key) return null;
    const row = this.db
      .prepare(
        "SELECT id, service_id FROM operations WHERE idempotency_key = ?",
      )
      .get(key) as { id: string; service_id: string } | undefined;
    return row ? { serviceId: row.service_id, operationId: row.id } : null;
  }
  getOperation(id: string): OperationRow | null {
    const row = this.db
      .prepare(
        "SELECT id, service_id, revision_id, desired, state, error, attempts, next_attempt_at, created_at, updated_at FROM operations WHERE id = ?",
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapOperation(row) : null;
  }
  nextOperation(): OperationRow | null {
    const row = this.db
      .prepare(
        "SELECT id, service_id, revision_id, desired, state, error, attempts, next_attempt_at, created_at, updated_at FROM operations WHERE state = 'queued' AND next_attempt_at <= ? ORDER BY created_at LIMIT 1",
      )
      .get(Date.now()) as Record<string, unknown> | undefined;
    return row ? this.mapOperation(row) : null;
  }
  startOperation(id: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE operations SET state = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ? AND state = 'queued'",
      )
      .run(Date.now(), id);
    return result.changes === 1;
  }
  completeOperation(
    operation: OperationRow,
    outcome: { containerId: string | null; state: "running" | "stopped" },
  ): void {
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "UPDATE operations SET state = 'succeeded', error = NULL, updated_at = ? WHERE id = ?",
        )
        .run(now, operation.id);
      this.db
        .prepare(
          "UPDATE services SET state = ?, container_id = ?, applied_revision_id = CASE WHEN ? = 'running' THEN ? ELSE applied_revision_id END, last_error = NULL, updated_at = ? WHERE id = ? AND revision_id = ? AND desired = ?",
        )
        .run(
          outcome.state,
          outcome.containerId,
          outcome.state,
          operation.revisionId,
          now,
          operation.serviceId,
          operation.revisionId,
          operation.desired,
        );
      this.audit(
        "agent",
        "operation.succeeded",
        operation.serviceId,
        operation.id,
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  failOperation(operation: OperationRow, error: string): void {
    const now = Date.now();
    const attempts = operation.attempts + 1;
    const retry = attempts < 3;
    const nextAttempt =
      now + Math.min(30_000, 1_000 * 2 ** Math.max(0, attempts - 1));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "UPDATE operations SET state = ?, error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?",
        )
        .run(
          retry ? "queued" : "failed",
          error,
          nextAttempt,
          now,
          operation.id,
        );
      this.db
        .prepare(
          "UPDATE services SET state = ?, last_error = ?, updated_at = ? WHERE id = ? AND revision_id = ? AND desired = ?",
        )
        .run(
          retry ? "pending" : "failed",
          error,
          now,
          operation.serviceId,
          operation.revisionId,
          operation.desired,
        );
      this.audit(
        "agent",
        retry ? "operation.retrying" : "operation.failed",
        operation.serviceId,
        error,
      );
      this.db.exec("COMMIT");
    } catch (failure) {
      this.db.exec("ROLLBACK");
      throw failure;
    }
  }
  serviceForOperation(operation: OperationRow): ServiceRow | null {
    const row = this.db
      .prepare(
        `SELECT s.id, s.environment_id, s.name, s.image, s.desired, s.state, s.container_id, s.revision_id, s.last_error, e.project_id, r.spec_json
      FROM services s JOIN environments e ON e.id = s.environment_id JOIN revisions r ON r.id = s.revision_id WHERE s.id = ? AND s.revision_id = ? AND s.desired = ?`,
      )
      .get(operation.serviceId, operation.revisionId, operation.desired) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapService(row, operation.id) : null;
  }
  runtimeFor(service: ServiceRow): Record<string, string> {
    return this.resources.resolveRevisionRuntime(
      service.revisionId,
      service.environmentId,
    ).environment;
  }
  sensitiveValuesFor(serviceId: string): string[] {
    const row = this.db
      .prepare(
        "SELECT environment_id, revision_id, applied_revision_id FROM services WHERE id = ?",
      )
      .get(serviceId) as
      | {
          environment_id: string;
          revision_id: string;
          applied_revision_id: string | null;
        }
      | undefined;
    if (!row) return [];
    const revisions = new Set(
      [row.revision_id, row.applied_revision_id].filter(
        (value): value is string => Boolean(value),
      ),
    );
    return [...revisions]
      .flatMap((revisionId) =>
        this.resources.redactionValues(revisionId, row.environment_id),
      )
      .sort((left, right) => right.length - left.length);
  }
  redactSecretsForService(serviceId: string, value: string): string {
    let redacted = value;
    for (const secret of this.sensitiveValuesFor(serviceId))
      redacted = redacted.split(secret).join("[REDACTED]");
    return redacted;
  }
  deferOperation(operation: OperationRow, message: string): void {
    const now = Date.now();
    const error = this.redactSecretsForService(
      operation.serviceId,
      message,
    ).slice(0, 800);
    this.db
      .prepare(
        "UPDATE operations SET state = 'queued', error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ? AND state = 'queued'",
      )
      .run(error, now + 1_000, now, operation.id);
    this.db
      .prepare(
        "UPDATE services SET state = 'pending', last_error = ?, updated_at = ? WHERE id = ? AND revision_id = ? AND desired = ?",
      )
      .run(
        error,
        now,
        operation.serviceId,
        operation.revisionId,
        operation.desired,
      );
  }
  logScopeFor(serviceId: string): {
    instanceId: string;
    projectId: string;
    environmentId: string;
    serviceId: string;
  } | null {
    const service = this.serviceWithSpec(serviceId);
    return service
      ? {
          instanceId: this.instanceId(),
          projectId: service.projectId,
          environmentId: service.environmentId,
          serviceId,
        }
      : null;
  }
  ensureRecoveryOperations(): void {
    const active = this.db
      .prepare(
        "SELECT DISTINCT service_id FROM operations WHERE state IN ('queued', 'running')",
      )
      .all() as Array<{ service_id: string }>;
    const activeIds = new Set(active.map((item) => item.service_id));
    this.db
      .prepare(
        "UPDATE operations SET state = 'queued', next_attempt_at = ?, updated_at = ? WHERE state = 'running'",
      )
      .run(Date.now(), Date.now());
    const services = this.db.prepare("SELECT id FROM services").all() as Array<{
      id: string;
    }>;
    for (const service of services)
      if (!activeIds.has(service.id)) this.setDesiredRecovered(service.id);
  }
  private setDesiredRecovered(serviceId: string): void {
    const now = Date.now();
    this.db
      .prepare(
        "UPDATE services SET state = 'pending', updated_at = ? WHERE id = ?",
      )
      .run(now, serviceId);
    const service = this.serviceWithSpec(serviceId);
    if (!service) return;
    this.insertOperation(
      randomUUID(),
      serviceId,
      service.revisionId,
      service.desired,
      now,
      null,
    );
  }
  state(): {
    projects: Array<{ id: string; name: string }>;
    environments: Array<{ id: string; projectId: string; name: string }>;
    services: ServiceSummary[];
  } {
    const projects = this.db
      .prepare("SELECT id, name FROM projects ORDER BY name")
      .all() as Array<{ id: string; name: string }>;
    const environments = (
      this.db
        .prepare("SELECT id, project_id, name FROM environments ORDER BY name")
        .all() as Array<{ id: string; project_id: string; name: string }>
    ).map((item) => ({
      id: item.id,
      projectId: item.project_id,
      name: item.name,
    }));
    const rows = this.db
      .prepare(
        `SELECT s.id, s.environment_id, s.name, s.image, s.desired, s.state, s.container_id, s.revision_id, s.last_error, e.project_id, r.spec_json,
      (SELECT id FROM operations o WHERE o.service_id = s.id AND o.state IN ('queued','running') ORDER BY o.created_at DESC LIMIT 1) AS operation_id FROM services s JOIN environments e ON e.id = s.environment_id JOIN revisions r ON r.id = s.revision_id ORDER BY s.name`,
      )
      .all() as Record<string, unknown>[];
    return {
      projects,
      environments,
      services: rows.map((row) =>
        this.mapService(row, (row.operation_id as string | null) ?? null),
      ),
    };
  }
  private mapService(
    row: Record<string, unknown>,
    operationId: string | null,
  ): ServiceRow {
    const spec = parseSpec(String(row.spec_json));
    const runtime = this.resources.runtimeMetadata(String(row.revision_id));
    return {
      id: String(row.id),
      environmentId: String(row.environment_id),
      projectId: String(row.project_id),
      name: String(row.name),
      image: String(row.image),
      desired: row.desired as DesiredState,
      state: row.state as ServiceState,
      containerId: row.container_id as string | null,
      revisionId: String(row.revision_id),
      lastError: row.last_error as string | null,
      operationId,
      spec,
      kind: spec.kind,
      port: spec.port,
      domains: spec.domains,
      git:
        spec.source.kind === "git"
          ? {
              url: spec.source.url,
              ...(spec.source.ref ? { ref: spec.source.ref } : {}),
              ...(spec.source.subdirectory
                ? { subdirectory: spec.source.subdirectory }
                : {}),
            }
          : null,
      bindings: runtime.bindings,
      limits: spec.limits,
      variableNames: runtime.variableNames,
    };
  }
  private serviceWithSpec(serviceId: string): ServiceRow | null {
    const row = this.db
      .prepare(
        `SELECT s.id, s.environment_id, s.name, s.image, s.desired, s.state, s.container_id, s.revision_id, s.last_error, e.project_id, r.spec_json FROM services s JOIN environments e ON e.id = s.environment_id JOIN revisions r ON r.id = s.revision_id WHERE s.id = ?`,
      )
      .get(serviceId) as Record<string, unknown> | undefined;
    return row ? this.mapService(row, null) : null;
  }
  private ensureDomainsAvailable(
    domains: string[],
    excludingServiceId: string | null,
  ): void {
    if (domains.length === 0) return;
    const rows = this.db
      .prepare(
        "SELECT s.id, r.spec_json AS current_spec_json, ar.spec_json AS applied_spec_json FROM services s JOIN revisions r ON r.id = s.revision_id LEFT JOIN revisions ar ON ar.id = s.applied_revision_id",
      )
      .all() as Array<{
      id: string;
      current_spec_json: string;
      applied_spec_json: string | null;
    }>;
    const requested = new Set(domains);
    for (const row of rows) {
      if (row.id === excludingServiceId) continue;
      const occupied = [row.current_spec_json, row.applied_spec_json]
        .filter((spec): spec is string => Boolean(spec))
        .flatMap((spec) => parseSpec(spec).domains)
        .find((domain) => requested.has(domain));
      if (occupied)
        throw new Error(
          `Domain ${occupied} is already assigned to another service`,
        );
    }
  }
  private mapOperation(row: Record<string, unknown>): OperationRow {
    return {
      id: String(row.id),
      serviceId: String(row.service_id),
      revisionId: String(row.revision_id),
      desired: row.desired as DesiredState,
      state: row.state as OperationState,
      error: row.error as string | null,
      attempts: Number(row.attempts),
      nextAttemptAt: Number(row.next_attempt_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }
  cancelOperation(operation: OperationRow): void {
    this.db
      .prepare(
        "UPDATE operations SET state = 'cancelled', updated_at = ? WHERE id = ?",
      )
      .run(Date.now(), operation.id);
  }
  private insertOperation(
    id: string,
    serviceId: string,
    revisionId: string,
    desired: DesiredState,
    now: number,
    idempotencyKey: string | null,
  ): void {
    this.db
      .prepare(
        "INSERT INTO operations(id, service_id, revision_id, desired, state, error, attempts, next_attempt_at, idempotency_key, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', NULL, 0, ?, ?, ?, ?)",
      )
      .run(id, serviceId, revisionId, desired, now, idempotencyKey, now, now);
  }
  private ensureColumn(
    table: string,
    column: string,
    definition: string,
  ): void {
    const columns = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as Array<{ name: string }>;
    if (!columns.some((item) => item.name === column))
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
  private audit(
    actor: string,
    action: string,
    targetId: string | null,
    detail: string | null,
  ): void {
    this.db
      .prepare(
        "INSERT INTO audit_events(id, actor, action, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(randomUUID(), actor, action, targetId, detail, Date.now());
  }
}

function sourceImage(spec: ServiceSpec): string {
  return spec.source.kind === "image"
    ? spec.source.image
    : `git:${spec.source.url}`;
}
function publicSpec(spec: ServiceSpec): ServiceSpec {
  return { ...spec, variables: {} };
}
function parseSpec(serialized: string): ServiceSpec {
  const value = JSON.parse(serialized) as Partial<ServiceSpec> & {
    image?: string;
    desired?: string;
  };
  if (!value.source && value.image)
    return {
      source: { kind: "image", image: value.image },
      kind: "bot",
      domains: [],
      variables: {},
      bindings: {},
      limits: {},
    };
  if (
    !value.source ||
    (value.source.kind !== "image" && value.source.kind !== "git")
  )
    throw new Error("Stored service revision is invalid");
  return {
    source: value.source,
    kind: value.kind === "web" ? "web" : "bot",
    ...(value.port ? { port: value.port } : {}),
    domains: value.domains ?? [],
    variables: value.variables ?? {},
    bindings: value.bindings ?? {},
    limits: value.limits ?? {},
  };
}
