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
  OperationKind,
  OperationState,
  ServiceSpec,
  ServiceState,
  ServiceSummary,
  EnvironmentSummary,
} from "./types.ts";
import { ResourceStore, type SecretVault } from "./resources.ts";
import { SharedVariables } from "./shared-variables.ts";
import { preDeployCommand } from "./service-spec.ts";
import { rpcBindings, rpcContract, validateRpcEnvironment, type RpcServiceDeclaration } from "./rpc-contract.ts";
import { rpcEnvironment, rpcSecrets } from "./rpc-runtime.ts";

const internalServiceNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const runtimeAliasPattern = /^[A-Z][A-Z0-9_]{0,62}$/;

export interface ServiceRow extends ServiceSummary {
  projectId: string;
  spec: ServiceSpec;
}

export interface OperationRow {
  id: string;
  serviceId: string;
  revisionId: string;
  desired: DesiredState;
  kind: OperationKind;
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
  readonly sharedVariables: SharedVariables;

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
      CREATE TABLE IF NOT EXISTS operation_dependencies (
        operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE CASCADE,
        depends_on_operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE CASCADE,
        PRIMARY KEY(operation_id, depends_on_operation_id),
        CHECK(operation_id <> depends_on_operation_id)
      );
      CREATE INDEX IF NOT EXISTS operation_dependencies_target ON operation_dependencies(depends_on_operation_id);
      CREATE TABLE IF NOT EXISTS audit_events (id TEXT PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, target_id TEXT, detail TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS github_app_sources (
        service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
        repository TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS operations_ready ON operations(state, next_attempt_at);
    `);
    this.ensureColumn("services", "applied_revision_id", "TEXT");
    this.ensureColumn("services", "private_alias_revision_id", "TEXT");
    this.ensureColumn("operations", "revision_id", "TEXT");
    this.ensureColumn("operations", "desired", "TEXT");
    this.ensureColumn("operations", "kind", "TEXT NOT NULL DEFAULT 'reconcile'");
    this.ensureColumn("environments", "protected", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("environments", "source_environment_id", "TEXT");
    this.ensureColumn("environments", "expires_at", "INTEGER");
    this.ensureColumn("environments", "closed_at", "INTEGER");
    this.db.prepare("UPDATE environments SET protected = 1 WHERE lower(name) IN ('production', 'prod')").run();
    this.resources = new ResourceStore(this.db, dataDir);
    this.sharedVariables = new SharedVariables(this.db, this.resources.vault);
  }

  get vault(): SecretVault { return this.resources.vault; }

  /**
   * A GitHub App source stays marked after its connection is removed. This
   * prevents a private-App deployment from silently falling back to Docker's
   * unauthenticated remote-Git build path.
   */
  markGitHubAppSource(serviceId: string, repository: string): void {
    if (!/^[0-9a-f-]{36}$/i.test(serviceId) || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
      throw new Error("GitHub App source is invalid");
    const service = this.db.prepare("SELECT 1 FROM services WHERE id = ?").get(serviceId);
    if (!service) throw new Error("Service not found");
    this.db.prepare(`INSERT INTO github_app_sources(service_id, repository) VALUES (?, ?)
      ON CONFLICT(service_id) DO UPDATE SET repository = excluded.repository`).run(serviceId, repository);
  }

  requiresGitHubAppSource(serviceId: string): boolean {
    if (!/^[0-9a-f-]{36}$/i.test(serviceId)) return false;
    return Boolean(this.db.prepare("SELECT 1 FROM github_app_sources WHERE service_id = ?").get(serviceId));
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
    this.db.exec("SAVEPOINT knotplane_store_mutation");
    try {
      this.db
        .prepare(
          "INSERT INTO users(id, password_hash, created_at) VALUES (?, ?, ?)",
        )
        .run(id, passwordHash, now);
      this.setting("initialized", "true");
      this.audit("owner", "setup.completed", id, null);
      this.db.exec("RELEASE SAVEPOINT knotplane_store_mutation");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation");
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
    options: { protected?: boolean; sourceEnvironmentId?: string; expiresAt?: number } = {},
  ): EnvironmentSummary {
    const exists = this.db
      .prepare("SELECT 1 FROM projects WHERE id = ?")
      .get(projectId);
    if (!exists) throw new Error("Project not found");
    if (options.sourceEnvironmentId) {
      const source = this.environment(options.sourceEnvironmentId);
      if (!source || source.projectId !== projectId || source.closedAt)
        throw new Error("Preview source environment was not found");
    }
    const item: EnvironmentSummary = {
      id: randomUUID(), projectId, name,
      protected: options.protected === true || /^(production|prod)$/i.test(name.trim()),
      preview: Boolean(options.sourceEnvironmentId),
      sourceEnvironmentId: options.sourceEnvironmentId ?? null,
      expiresAt: options.expiresAt ?? null,
      closedAt: null,
    };
    this.db
      .prepare(
        "INSERT INTO environments(id, project_id, name, protected, source_environment_id, expires_at, closed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)",
      )
      .run(item.id, item.projectId, item.name, item.protected ? 1 : 0, item.sourceEnvironmentId, item.expiresAt, Date.now());
    this.audit("owner", "environment.created", item.id, name);
    return item;
  }
  environment(id: string): EnvironmentSummary | null {
    const row = this.db.prepare(
      "SELECT id, project_id, name, protected, source_environment_id, expires_at, closed_at FROM environments WHERE id = ?",
    ).get(id) as Record<string, unknown> | undefined;
    return row ? this.mapEnvironment(row) : null;
  }
  markClosed(id: string): void {
    const environment = this.environment(id);
    if (!environment) throw new Error("Environment not found");
    if (!environment.preview) throw new Error("Only preview environments can be closed");
    if (environment.closedAt) return;
    this.db.prepare("UPDATE environments SET closed_at = ? WHERE id = ?").run(Date.now(), id);
    this.audit("owner", "environment.closed", id, null);
  }
  createService(
    environmentId: string,
    name: string,
    spec: ServiceSpec,
    idempotencyKey: string | null,
    plannedLinkTargets: ReadonlySet<string> = new Set(),
    plannedRpcDeclarations: RpcServiceDeclaration[] = [],
    initiallyBlocked = false,
    beforeCommit?: (serviceId: string) => void,
  ): { serviceId: string; operationId: string } {
    const normalizedSpec = normalizePreDeploy(spec);
    const replay = this.operationForAnyKey(idempotencyKey);
    if (replay) return replay;
    const environment = this.db
      .prepare("SELECT 1 FROM environments WHERE id = ?")
      .get(environmentId);
    if (!environment) throw new Error("Environment not found");
    this.validateLinks(environmentId, name, normalizedSpec, plannedLinkTargets);
    this.validateRpcConfiguration(environmentId, name, normalizedSpec, plannedRpcDeclarations);
    this.ensureDomainsAvailable(normalizedSpec.domains, null);
    const serviceId = randomUUID();
    const revisionId = randomUUID();
    const operationId = randomUUID();
    const now = Date.now();
    this.db.exec("SAVEPOINT knotplane_store_mutation");
    try {
      this.db
        .prepare(
          "INSERT INTO services(id, environment_id, name, image, desired, state, container_id, revision_id, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, 'running', 'pending', NULL, ?, NULL, ?, ?)",
        )
        .run(
          serviceId,
          environmentId,
          name,
          sourceImage(normalizedSpec),
          revisionId,
          now,
          now,
        );
      this.db
        .prepare(
          "INSERT INTO revisions(id, service_id, spec_json, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(revisionId, serviceId, JSON.stringify(publicSpec(normalizedSpec)), now);
      const effectiveVariables = this.sharedVariables.resolve(environmentId, normalizedSpec.variables);
      this.validateEffectiveRuntimeAliases(effectiveVariables, normalizedSpec);
      this.resources.saveRevisionRuntime(
        revisionId,
        environmentId,
        normalizedSpec.variables,
        normalizedSpec.bindings,
        effectiveVariables,
      );
      this.insertOperation(
        operationId,
        serviceId,
        revisionId,
        "running",
        now,
        idempotencyKey,
        "reconcile",
        initiallyBlocked ? "blocked" : "queued",
      );
      // GitHub App imports attach their signed connection here.  A failure
      // rolls back the service, revision and first operation together.
      beforeCommit?.(serviceId);
      this.audit("owner", "service.created", serviceId, normalizedSpec.source.kind);
      this.db.exec("RELEASE SAVEPOINT knotplane_store_mutation");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation");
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
    this.db.exec("SAVEPOINT knotplane_store_mutation");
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
      this.db.exec("RELEASE SAVEPOINT knotplane_store_mutation");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation");
      throw error;
    }
    return { serviceId, operationId };
  }
  restart(
    serviceId: string,
    idempotencyKey: string | null,
  ): { serviceId: string; operationId: string } {
    const existing = this.operationForKey(serviceId, idempotencyKey);
    if (existing) return { serviceId, operationId: existing };
    const service = this.serviceWithSpec(serviceId);
    if (!service) throw new Error("Service not found");
    if (service.desired !== "running" || service.state !== "running" || !service.containerId)
      throw new Error("Only a running service with an active container can be restarted");
    const busy = this.db.prepare(
      "SELECT 1 FROM operations WHERE service_id = ? AND state IN ('queued', 'running') LIMIT 1",
    ).get(serviceId);
    if (busy) throw new Error("Service already has an active operation");
    const operationId = randomUUID();
    const now = Date.now();
    this.db.exec("SAVEPOINT knotplane_store_mutation");
    try {
      this.insertOperation(
        operationId,
        serviceId,
        service.revisionId,
        "running",
        now,
        idempotencyKey,
        "restart",
      );
      this.audit("owner", "service.restart_requested", serviceId, operationId);
      this.db.exec("RELEASE SAVEPOINT knotplane_store_mutation");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation");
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
    preserveLinks = false,
    preservePreDeploy = false,
    preserveRpc = false,
    preserveRpcBindings = false,
    plannedLinkTargets: ReadonlySet<string> = new Set(),
    plannedRpcDeclarations: RpcServiceDeclaration[] = [],
    initiallyBlocked = false,
  ): { serviceId: string; operationId: string } {
    const normalizedSpec = normalizePreDeploy(spec);
    const existing = this.operationForKey(serviceId, idempotencyKey);
    if (existing) return { serviceId, operationId: existing };
    const current = this.serviceWithSpec(serviceId);
    if (!current) throw new Error("Service not found");
    const deploymentSpec = {
      ...normalizedSpec,
      ...(preserveLinks ? { links: current.spec.links } : {}),
      ...(preservePreDeploy ? { preDeploy: current.spec.preDeploy } : {}),
      ...(preserveRpc ? { rpc: current.spec.rpc } : {}),
      ...(preserveRpcBindings ? { rpcBindings: current.spec.rpcBindings } : {}),
    };
    this.validateLinks(current.environmentId, current.name, deploymentSpec, plannedLinkTargets);
    this.validateRpcConfiguration(current.environmentId, current.name, deploymentSpec, plannedRpcDeclarations, current.id);
    this.validateLinkedDependants(current, deploymentSpec);
    this.ensureDomainsAvailable(deploymentSpec.domains, serviceId);
    const revisionId = randomUUID();
    const operationId = randomUUID();
    const now = Date.now();
    this.db.exec("SAVEPOINT knotplane_store_mutation");
    try {
      this.db
        .prepare(
          "INSERT INTO revisions(id, service_id, spec_json, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(revisionId, serviceId, JSON.stringify(publicSpec(deploymentSpec)), now);
      // Revision configuration is immutable and encrypted. Reading it directly
      // preserves declared interpolation expressions without requiring a bound
      // resource to be running during a plan or redeploy.
      const previousVariables = preserveVariables
        ? this.resources.revisionVariables(current.revisionId)
        : null;
      const previousMetadata = preserveBindings
        ? this.resources.runtimeMetadata(current.revisionId)
        : null;
      const declaredVariables = preserveVariables ? (previousVariables ?? {}) : deploymentSpec.variables;
      const effectiveVariables = this.sharedVariables.resolve(current.environmentId, declaredVariables);
      this.validateEffectiveRuntimeAliases(effectiveVariables, deploymentSpec);
      this.resources.saveRevisionRuntime(
        revisionId,
        current.environmentId,
        declaredVariables,
        preserveBindings ? (previousMetadata?.bindings ?? {}) : deploymentSpec.bindings,
        effectiveVariables,
      );
      this.db
        .prepare(
          "UPDATE services SET image = ?, desired = 'running', state = 'pending', revision_id = ?, last_error = NULL, updated_at = ? WHERE id = ?",
        )
        .run(sourceImage(deploymentSpec), revisionId, now, serviceId);
      this.insertOperation(
        operationId,
        serviceId,
        revisionId,
        "running",
        now,
        idempotencyKey,
        "reconcile",
        initiallyBlocked ? "blocked" : "queued",
      );
      this.audit("owner", "service.deployed", serviceId, revisionId);
      this.db.exec("RELEASE SAVEPOINT knotplane_store_mutation");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation");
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
    this.validateRpcConfiguration(current.environmentId, current.name, spec, [], current.id);
    const operationId = randomUUID();
    const now = Date.now();
    this.db.exec("SAVEPOINT knotplane_store_mutation");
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
        "rollback",
      );
      this.audit("owner", "service.rolled_back", serviceId, revision.id);
      this.db.exec("RELEASE SAVEPOINT knotplane_store_mutation");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation");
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
        "SELECT id, service_id, revision_id, desired, kind, state, error, attempts, next_attempt_at, created_at, updated_at FROM operations WHERE id = ?",
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapOperation(row) : null;
  }
  setOperationDependencies(operationId: string, dependencies: readonly string[]): void {
    const unique = [...new Set(dependencies)].filter((id) => id !== operationId);
    if (unique.length !== dependencies.length) throw new Error("Operation dependency is invalid");
    if (!this.getOperation(operationId) || unique.some((id) => !this.getOperation(id))) throw new Error("Operation dependency is unavailable");
    for (const dependency of unique)
      this.db.prepare("INSERT OR IGNORE INTO operation_dependencies(operation_id, depends_on_operation_id) VALUES (?, ?)").run(operationId, dependency);
  }
  activateOperations(operationIds: readonly string[]): void {
    const now = Date.now();
    for (const id of new Set(operationIds))
      this.db.prepare("UPDATE operations SET state = 'queued', updated_at = ? WHERE id = ? AND state = 'blocked'").run(now, id);
  }
  operationDependencyFailed(operationId: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM operation_dependencies d JOIN operations prerequisite ON prerequisite.id = d.depends_on_operation_id
      WHERE d.operation_id = ? AND prerequisite.state IN ('failed', 'cancelled') LIMIT 1
    `).get(operationId));
  }
  failBlockedOperation(operationId: string): boolean {
    const result = this.db.prepare(
      "UPDATE operations SET state = 'failed', error = 'A required RPC provider update failed', updated_at = ? WHERE id = ? AND state IN ('blocked', 'queued')",
    ).run(Date.now(), operationId);
    return Number(result.changes) === 1;
  }
  nextOperation(): OperationRow | null {
    const row = this.db
      .prepare(
        `SELECT o.id, o.service_id, o.revision_id, o.desired, o.kind, o.state, o.error, o.attempts, o.next_attempt_at, o.created_at, o.updated_at
         FROM operations o WHERE o.state = 'queued' AND o.next_attempt_at <= ?
         AND NOT EXISTS (
           SELECT 1 FROM operation_dependencies d JOIN operations prerequisite ON prerequisite.id = d.depends_on_operation_id
           WHERE d.operation_id = o.id AND prerequisite.state <> 'succeeded'
         ) ORDER BY o.next_attempt_at, o.created_at, o.id LIMIT 1`,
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
    outcome: { containerId: string | null; state: "running" | "stopped"; privateAlias?: boolean },
  ): void {
    const now = Date.now();
    const service = this.serviceForOperation(operation);
    const hasPrivateAlias = outcome.privateAlias === true && outcome.state === "running" &&
      service?.spec.kind === "web" && isPrivateServiceName(service.name);
    this.db.exec("SAVEPOINT knotplane_store_mutation");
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
      if (hasPrivateAlias) {
        this.db.prepare(
          "UPDATE services SET private_alias_revision_id = ? WHERE id = ? AND revision_id = ?",
        ).run(operation.revisionId, operation.serviceId, operation.revisionId);
      }
      this.audit(
        "agent",
        "operation.succeeded",
        operation.serviceId,
        operation.id,
      );
      this.db.exec("RELEASE SAVEPOINT knotplane_store_mutation");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation");
      throw error;
    }
  }
  failOperation(operation: OperationRow, error: string): void {
    const now = Date.now();
    const attempts = operation.attempts + 1;
    // A pre-deploy command can have externally visible effects. The agent
    // records its terminal outcome for this revision, so an automatic retry
    // would only repeat an ambiguous failure. A new explicit revision is the
    // recovery path.
    const preDeployFailed = error === "Pre-deploy did not complete safely";
    const retry = operation.kind !== "restart" && !preDeployFailed && attempts < 3;
    const nextAttempt =
      now + Math.min(30_000, 1_000 * 2 ** Math.max(0, attempts - 1));
    this.db.exec("SAVEPOINT knotplane_store_mutation");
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
      const prior = preDeployFailed
        ? this.db.prepare(
          "SELECT s.applied_revision_id, s.container_id, r.spec_json FROM services s LEFT JOIN revisions r ON r.id = s.applied_revision_id WHERE s.id = ?",
        ).get(operation.serviceId) as { applied_revision_id: string | null; container_id: string | null; spec_json: string | null } | undefined
        : undefined;
      if (prior?.applied_revision_id && prior.container_id && prior.applied_revision_id !== operation.revisionId && prior.spec_json) {
        const applied = parseSpec(prior.spec_json);
        // The pre-deploy agent has not created or switched the candidate
        // container yet. Return the record to the last known serving revision
        // without scheduling a rollback or touching its route.
        this.db.prepare(
          "UPDATE services SET image = ?, desired = 'running', state = 'running', revision_id = ?, last_error = ?, updated_at = ? WHERE id = ? AND revision_id = ?",
        ).run(sourceImage(applied), prior.applied_revision_id, error, now, operation.serviceId, operation.revisionId);
      } else {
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
      }
      this.audit(
        "agent",
        retry ? "operation.retrying" : "operation.failed",
        operation.serviceId,
        error,
      );
      this.db.exec("RELEASE SAVEPOINT knotplane_store_mutation");
    } catch (failure) {
      this.db.exec("ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation");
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
    const environment = this.resources.resolveRevisionRuntime(
      service.revisionId,
      service.environmentId,
    ).environment;
    return { ...environment, ...this.linkRuntime(service), ...rpcEnvironment(this, service) };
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
      .concat(rpcSecrets(this, serviceId))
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
    const interruptedRestarts = this.db.prepare(
      "SELECT id, service_id FROM operations WHERE kind = 'restart' AND state IN ('queued', 'running')",
    ).all() as Array<{ id: string; service_id: string }>;
    for (const operation of interruptedRestarts) {
      this.db.prepare(
        "UPDATE operations SET state = 'failed', error = ?, updated_at = ? WHERE id = ? AND state IN ('queued', 'running')",
      ).run("Manual restart was interrupted and was not retried", Date.now(), operation.id);
      this.audit("system", "service.restart_interrupted", operation.service_id, operation.id);
    }
    const active = this.db
      .prepare(
      // Blocked RPC operations are intentionally durable work. Treat them as
      // active during recovery so a generic reconciliation operation cannot
      // bypass their provider prerequisite.
      "SELECT DISTINCT service_id FROM operations WHERE state IN ('queued', 'running', 'blocked')",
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
    environments: EnvironmentSummary[];
    services: ServiceSummary[];
    activityEvents: Array<{
      id: string;
      environmentId: string;
      serviceId: string;
      name: string;
      kind: "reconcile" | "restart" | "rollback";
      desired: "running" | "stopped";
      state: "succeeded" | "failed" | "cancelled" | "queued" | "running";
      createdAt: number;
      updatedAt: number;
    }>;
  } {
    const projects = this.db
      .prepare("SELECT id, name FROM projects ORDER BY name")
      .all() as Array<{ id: string; name: string }>;
    const environments = (this.db
      .prepare("SELECT id, project_id, name, protected, source_environment_id, expires_at, closed_at FROM environments ORDER BY name")
      .all() as Array<Record<string, unknown>>).map((item) => this.mapEnvironment(item));
    const rows = this.db
      .prepare(
        `SELECT s.id, s.environment_id, s.name, s.image, s.desired, s.state, s.container_id, s.revision_id, s.last_error, e.project_id, r.spec_json,
      (SELECT id FROM operations o WHERE o.service_id = s.id AND o.state IN ('queued','running') ORDER BY o.created_at DESC LIMIT 1) AS operation_id FROM services s JOIN environments e ON e.id = s.environment_id JOIN revisions r ON r.id = s.revision_id ORDER BY s.name`,
      )
      .all() as Record<string, unknown>[];
    // Activity is intentionally metadata-only: no operation error, service
    // variables, request payload, container ID, or log line is selected. The
    // window keeps a bounded history for every Environment independently.
    const activityRows = this.db.prepare(`
      SELECT id, environment_id, service_id, name, kind, desired, state, created_at, updated_at FROM (
        SELECT o.id, s.environment_id, o.service_id, s.name, o.kind, o.desired, o.state, o.created_at, o.updated_at,
          ROW_NUMBER() OVER (PARTITION BY s.environment_id ORDER BY o.updated_at DESC, o.created_at DESC, o.id DESC) AS activity_rank
        FROM operations o JOIN services s ON s.id = o.service_id
        WHERE o.kind IN ('reconcile', 'restart', 'rollback')
          AND o.desired IN ('running', 'stopped')
          AND o.state IN ('succeeded', 'failed', 'cancelled', 'queued', 'running')
      ) WHERE activity_rank <= 50
      ORDER BY environment_id, updated_at DESC, created_at DESC, id DESC
    `).all() as Array<Record<string, unknown>>;
    return {
      projects,
      environments,
      services: rows.map((row) =>
        this.mapService(row, (row.operation_id as string | null) ?? null),
      ),
      activityEvents: activityRows.map((row) => ({
        id: String(row.id), environmentId: String(row.environment_id), serviceId: String(row.service_id), name: String(row.name),
        kind: row.kind as "reconcile" | "restart" | "rollback",
        desired: row.desired as "running" | "stopped",
        state: row.state as "succeeded" | "failed" | "cancelled" | "queued" | "running",
        createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
      })),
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
      links: spec.links ?? {},
      ...(spec.preDeploy ? { preDeploy: [...spec.preDeploy] } : {}),
      ...(spec.rpc ? { rpc: spec.rpc } : {}),
      rpcBindings: spec.rpcBindings ?? {},
      limits: spec.limits,
      variableNames: runtime.variableNames,
    };
  }
  private mapEnvironment(row: Record<string, unknown>): EnvironmentSummary {
    const sourceEnvironmentId = row.source_environment_id as string | null;
    return {
      id: String(row.id), projectId: String(row.project_id), name: String(row.name),
      protected: Number(row.protected) === 1 || /^(production|prod)$/i.test(String(row.name).trim()),
      preview: Boolean(sourceEnvironmentId), sourceEnvironmentId,
      expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
      closedAt: row.closed_at === null || row.closed_at === undefined ? null : Number(row.closed_at),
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
  private validateLinks(
    environmentId: string,
    serviceName: string,
    spec: ServiceSpec,
    plannedTargets: ReadonlySet<string> = new Set(),
  ): void {
    const links = spec.links ?? {};
    if (Object.keys(links).length > 100) throw new Error("Too many service links");
    for (const [alias, targetName] of Object.entries(links)) {
      if (!runtimeAliasPattern.test(alias) || !internalServiceNamePattern.test(targetName))
        throw new Error("A service link is invalid");
      if (alias === "KNOTPLANE_BINDINGS" || alias in spec.variables || alias in spec.bindings)
        throw new Error("A service link alias conflicts with runtime configuration");
      if (targetName === serviceName)
        throw new Error("A service cannot link to itself");
      const target = this.db.prepare(
        `SELECT s.name, r.spec_json FROM services s JOIN revisions r ON r.id = s.revision_id
         WHERE s.environment_id = ? AND s.name = ?`,
      ).get(environmentId, targetName) as { name: string; spec_json: string } | undefined;
      if (!target) {
        if (plannedTargets.has(targetName)) continue;
        throw new Error("A service link target is unavailable in this environment");
      }
      const targetSpec = parseSpec(target.spec_json);
      if (targetSpec.kind !== "web" || targetSpec.port === undefined)
        throw new Error("A service link target must be a web service");
      if (!internalServiceNamePattern.test(target.name))
        throw new Error("A service link target name cannot be exposed privately");
    }
  }
  private validateRpcConfiguration(
    environmentId: string,
    serviceName: string,
    candidate: ServiceSpec,
    planned: RpcServiceDeclaration[] = [],
    existingServiceId?: string,
  ): void {
    if (candidate.rpc && existingServiceId && this.hasScalePolicy(existingServiceId))
      throw new Error("An RPC provider cannot be added to a service with a scale policy");
    const prior = this.rpcDeclarations(environmentId);
    const desired = new Map(prior.map((service) => [service.name, service]));
    for (const declaration of planned) desired.set(declaration.name, declaration);
    desired.set(serviceName, { name: serviceName, kind: candidate.kind, port: candidate.port, rpc: candidate.rpc, rpcBindings: candidate.rpcBindings });
    validateRpcEnvironment([...desired.values()], prior);
    const beforeBindings = prior.find((service) => service.name === serviceName)?.rpcBindings ?? {};
    const afterBindings = candidate.rpcBindings ?? {};
    if (planned.length === 0 && JSON.stringify(beforeBindings) !== JSON.stringify(afterBindings)) {
      const providers = new Set([...Object.values(beforeBindings), ...Object.values(afterBindings)].map((binding) => binding.service));
      for (const provider of providers) {
        const row = this.db.prepare("SELECT state FROM services WHERE environment_id = ? AND name = ?").get(environmentId, provider) as { state: ServiceState } | undefined;
        if (row?.state === "running") throw new Error("RPC binding changes require a Change plan while the provider is running");
      }
    }
  }
  private rpcDeclarations(environmentId: string): RpcServiceDeclaration[] {
    const rows = this.db.prepare(
      "SELECT s.name, r.spec_json FROM services s JOIN revisions r ON r.id = s.revision_id WHERE s.environment_id = ?",
    ).all(environmentId) as Array<{ name: string; spec_json: string }>;
    return rows.map((row) => {
      const spec = parseSpec(row.spec_json);
      return { name: row.name, kind: spec.kind, port: spec.port, rpc: spec.rpc, rpcBindings: spec.rpcBindings };
    });
  }
  private hasScalePolicy(serviceId: string): boolean {
    try {
      return Boolean(this.db.prepare("SELECT 1 FROM scale_policies WHERE service_id = ? LIMIT 1").get(serviceId));
    } catch {
      // Scaling is installed lazily; absence means no policy exists yet.
      return false;
    }
  }
  private linkRuntime(service: ServiceRow): Record<string, string> {
    const links = service.spec.links ?? {};
    const values: Record<string, string> = {};
    for (const [alias, targetName] of Object.entries(links)) {
      const target = this.db.prepare(
        `SELECT s.name, s.state, s.desired, s.revision_id, s.private_alias_revision_id, r.spec_json FROM services s JOIN revisions r ON r.id = s.revision_id
         WHERE s.environment_id = ? AND s.name = ?`,
      ).get(service.environmentId, targetName) as
        | { name: string; state: ServiceState; desired: DesiredState; revision_id: string; private_alias_revision_id: string | null; spec_json: string }
        | undefined;
      if (!target)
        throw new Error(`Service link ${alias} is unavailable`);
      const targetSpec = parseSpec(target.spec_json);
      if (targetSpec.kind !== "web" || targetSpec.port === undefined || !internalServiceNamePattern.test(target.name))
        throw new Error(`Service link ${alias} is unavailable`);
      values[alias] = `http://${target.name}.knotplane.internal:${targetSpec.port}`;
    }
    return values;
  }
  private validateLinkedDependants(current: ServiceRow, replacement: ServiceSpec): void {
    if (current.spec.kind === replacement.kind && current.spec.port === replacement.port) return;
    const rows = this.db.prepare(
      `SELECT r.spec_json FROM services s JOIN revisions r ON r.id = s.revision_id
       WHERE s.environment_id = ? AND s.id <> ?`,
    ).all(current.environmentId, current.id) as Array<{ spec_json: string }>;
    if (rows.some((row) => Object.values(parseSpec(row.spec_json).links ?? {}).includes(current.name)))
      throw new Error("A linked service endpoint cannot change until dependant links are removed");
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
      kind: row.kind === "restart" || row.kind === "rollback"
        ? row.kind
        : "reconcile",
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
    kind: OperationKind = "reconcile",
    state: "queued" | "blocked" = "queued",
  ): void {
    this.db
      .prepare(
        "INSERT INTO operations(id, service_id, revision_id, desired, kind, state, error, attempts, next_attempt_at, idempotency_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?)",
      )
      .run(id, serviceId, revisionId, desired, kind, state, now, idempotencyKey, now, now);
  }
  private validateEffectiveRuntimeAliases(variables: Record<string, string>, spec: ServiceSpec): void {
    const aliases = new Set([...Object.keys(spec.links ?? {}), ...Object.keys(spec.rpcBindings ?? {})]);
    for (const name of Object.keys(variables)) {
      if (aliases.has(name)) throw new Error(`Shared variable collides with a runtime alias: ${name}`);
    }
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
function isPrivateServiceName(value: string): boolean {
  return internalServiceNamePattern.test(value);
}
function publicSpec(spec: ServiceSpec): ServiceSpec {
  return { ...normalizePreDeploy(spec), variables: {} };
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
  const preDeploy = value.preDeploy === undefined
    ? undefined
    : preDeployCommand(value.preDeploy);
  if (preDeploy === null)
    throw new Error("Stored pre-deploy command is invalid");
  const kind = value.kind === "web" ? "web" : "bot";
  const port = typeof value.port === "number" ? value.port : undefined;
  const rpc = value.rpc === undefined ? undefined : rpcContract(value.rpc, kind, port);
  const configuredRpcBindings = value.rpcBindings === undefined ? undefined : rpcBindings(value.rpcBindings);
  if ((value.rpc !== undefined && !rpc) || (value.rpcBindings !== undefined && !configuredRpcBindings))
    throw new Error("Stored RPC service configuration is invalid");
  return {
    source: value.source,
    kind,
    ...(port === undefined ? {} : { port }),
    domains: value.domains ?? [],
    variables: value.variables ?? {},
    bindings: value.bindings ?? {},
    links: value.links ?? {},
    ...(preDeploy?.length ? { preDeploy } : {}),
    ...(rpc ? { rpc } : {}),
    ...(configuredRpcBindings && Object.keys(configuredRpcBindings).length ? { rpcBindings: configuredRpcBindings } : {}),
    limits: value.limits ?? {},
  };
}

function normalizePreDeploy(spec: ServiceSpec): ServiceSpec {
  const preDeploy = preDeployCommand(spec.preDeploy);
  if (preDeploy === null)
    throw new Error("A valid pre-deploy command is required");
  const { preDeploy: _discarded, ...withoutPreDeploy } = spec;
  return {
    ...withoutPreDeploy,
    ...(preDeploy?.length ? { preDeploy } : {}),
  };
}
