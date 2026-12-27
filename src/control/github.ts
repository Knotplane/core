import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Store } from "./store.ts";
import type { ServiceSummary } from "./types.ts";
import { canSkipPush, parseWatchPaths } from "./github-watch.ts";
import type { PreviewCheckInput } from "./github-checks.ts";

const maxWebhookBytes = 1_000_000;
const branchPattern = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const shaPattern = /^[0-9a-f]{40,64}$/;

type ChangeStatus = { id: string; specHash: string; status: string };
/** The narrow Change API used by the GitHub adapter. Kept structural to avoid a
 * runtime cycle between the transport adapter and the deployment engine. */
export interface ChangeCoordinator {
  plan(input: unknown): ChangeStatus;
  act(id: string, action: "approve" | "apply", specHash: string): ChangeStatus;
  gitPreview(
    sourceEnvironmentId: string,
    name: string,
    serviceId: string,
    sha: string,
    existingPreviewId?: string,
  ): { environment: unknown; change: ChangeStatus };
  close(id: string): unknown;
}

export interface PreviewCheckScheduler {
  queue(input: PreviewCheckInput): void;
  close(connectionId: string, pullNumber: number): void;
}

/** Receives an already verified GitHub App webhook once per repository event.
 * Listeners cannot alter deployment dispatch or its response. */
export interface GitHubAppWebhookListener {
  receive(input: { event: string; installationId: number; repositoryId: number; repository: string; payload: Record<string, unknown> }): void;
}

export interface GitConnection {
  id: string;
  serviceId: string;
  repositoryId: number;
  repository: string;
  branch: string;
  autoDeploy: boolean;
  previews: boolean;
  /** Directories whose complete, unrelated pushes may be skipped. Empty means all pushes deploy. */
  watchPaths: string[];
  /** Present only for a connection created through the configured GitHub App. */
  installationId?: number;
  webhookPath: string;
  lastEvent: string | null;
  lastStatus: string | null;
  lastSha: string | null;
  lastChangeId: string | null;
  lastError: string | null;
}

interface StoredConnection extends GitConnection {
  secret: string;
}

interface Vault {
  encrypt(value: unknown): string;
  decrypt<T>(value: string): T;
}

interface GitConnectionInput {
  serviceId: string;
  repositoryId: number;
  branch: string;
  secret?: string;
  autoDeploy: boolean;
  previews: boolean;
  installationId?: number;
  repository?: string;
}

export interface GitHubAppImport {
  changeId: string;
  environmentId: string;
  serviceName: string;
  appId: number;
  installationId: number;
  repositoryId: number;
  repository: string;
  branch: string;
  autoDeploy: boolean;
  previews: boolean;
  settingsFingerprint: string;
}

export class GitHub {
  private readonly store: Store;
  private readonly changes: ChangeCoordinator;
  private readonly checks: PreviewCheckScheduler | undefined;
  private readonly appWebhookListeners = new Set<GitHubAppWebhookListener>();

  constructor(
    store: Store,
    changes: ChangeCoordinator,
    checks?: PreviewCheckScheduler,
  ) {
    this.store = store;
    this.changes = changes;
    this.checks = checks;
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS github_connections (
        id TEXT PRIMARY KEY,
        service_id TEXT NOT NULL UNIQUE REFERENCES services(id) ON DELETE CASCADE,
        repository_id INTEGER NOT NULL,
        repository TEXT NOT NULL,
        branch TEXT NOT NULL,
        secret_encrypted TEXT NOT NULL,
        auto_deploy INTEGER NOT NULL,
        previews INTEGER NOT NULL,
        installation_id INTEGER,
        last_event TEXT,
        last_status TEXT,
        last_sha TEXT,
        last_change_id TEXT,
        last_error TEXT,
        last_push_at INTEGER,
        last_push_sha TEXT,
        last_push_before TEXT,
        last_push_chain_invalid INTEGER NOT NULL DEFAULT 0,
        watch_paths TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS github_deliveries (
        connection_id TEXT NOT NULL REFERENCES github_connections(id) ON DELETE CASCADE,
        delivery_id TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        PRIMARY KEY(connection_id, delivery_id)
      );
      CREATE TABLE IF NOT EXISTS github_previews (
        connection_id TEXT NOT NULL REFERENCES github_connections(id) ON DELETE CASCADE,
        pull_number INTEGER NOT NULL,
        environment_id TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        preview_change_id TEXT,
        head_updated_at INTEGER,
        closed_at INTEGER,
        PRIMARY KEY(connection_id, pull_number)
      );
      CREATE TABLE IF NOT EXISTS github_preview_closures (
        connection_id TEXT NOT NULL REFERENCES github_connections(id) ON DELETE CASCADE,
        pull_number INTEGER NOT NULL,
        closed_at INTEGER NOT NULL,
        closed_updated_at INTEGER,
        reopened_at INTEGER,
        reopened_updated_at INTEGER,
        PRIMARY KEY(connection_id, pull_number)
      );
      CREATE INDEX IF NOT EXISTS github_deliveries_received ON github_deliveries(received_at);
      CREATE TABLE IF NOT EXISTS github_app_imports (
        change_id TEXT PRIMARY KEY REFERENCES changes(id) ON DELETE CASCADE,
        environment_id TEXT NOT NULL REFERENCES environments(id),
        service_name TEXT NOT NULL,
        app_id INTEGER NOT NULL,
        installation_id INTEGER NOT NULL,
        repository_id INTEGER NOT NULL,
        repository TEXT NOT NULL,
        branch TEXT NOT NULL,
        auto_deploy INTEGER NOT NULL,
        previews INTEGER NOT NULL,
        settings_fingerprint TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS github_app_import_requests (
        idempotency_key TEXT PRIMARY KEY,
        change_id TEXT NOT NULL UNIQUE REFERENCES changes(id) ON DELETE CASCADE,
        repository TEXT NOT NULL,
        branch TEXT NOT NULL,
        sha TEXT NOT NULL,
        input_fingerprint TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    this.ensureColumn("github_connections", "last_push_at", "INTEGER");
    this.ensureColumn("github_connections", "last_push_sha", "TEXT");
    this.ensureColumn("github_connections", "last_push_before", "TEXT");
    this.ensureColumn("github_connections", "last_push_chain_invalid", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("github_connections", "watch_paths", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("github_previews", "head_updated_at", "INTEGER");
    this.ensureColumn("github_previews", "preview_change_id", "TEXT");
    this.ensureColumn("github_preview_closures", "reopened_at", "INTEGER");
    this.ensureColumn("github_connections", "installation_id", "INTEGER");
    this.ensureColumn("github_app_imports", "settings_fingerprint", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("github_app_import_requests", "input_fingerprint", "TEXT NOT NULL DEFAULT ''");
    // Connections created before source provenance was introduced must retain
    // the same private-build requirement. This marker deliberately survives a
    // later App disconnect, unlike the connection row itself.
    const existingAppConnections = this.store.db.prepare(
      "SELECT service_id, repository FROM github_connections WHERE installation_id IS NOT NULL",
    ).all() as Array<{ service_id: string; repository: string }>;
    for (const connection of existingAppConnections)
      this.store.markGitHubAppSource(connection.service_id, connection.repository);
  }

  addAppWebhookListener(listener: GitHubAppWebhookListener): () => void {
    this.appWebhookListeners.add(listener);
    return () => this.appWebhookListeners.delete(listener);
  }

  list(): GitConnection[] {
    return (this.store.db.prepare(`SELECT * FROM github_connections ORDER BY created_at`).all() as Record<string, unknown>[])
      .map((row) => this.publicConnection(this.row(row)));
  }

  connect(value: unknown): GitConnection {
    const input = connectionInput(value);
    if (input.installationId !== undefined) {
      throw new Error("GitHub App connections must use the GitHub App endpoint");
    }
    return this.saveConnection(input);
  }

  /** Creates a connection which can only receive deliveries through the shared App hook. */
  connectApp(value: unknown): GitConnection {
    const input = connectionInput(value, true);
    if (input.installationId === undefined || input.repository === undefined) {
      throw new Error("GitHub App connection fields are invalid");
    }
    this.store.db.exec("SAVEPOINT github_app_connection");
    try {
      const connection = this.saveConnection(input);
      this.store.markGitHubAppSource(connection.serviceId, connection.repository);
      this.store.db.exec("RELEASE SAVEPOINT github_app_connection");
      return connection;
    } catch (error) {
      this.store.db.exec("ROLLBACK TO SAVEPOINT github_app_connection; RELEASE SAVEPOINT github_app_connection");
      throw error;
    }
  }

  private saveConnection(input: GitConnectionInput): GitConnection {
    const service = this.service(input.serviceId);
    if (!service || !service.git) throw new Error("A Git-backed service is required");
    const serviceRepository = githubRepository(service.git.url);
    if (!serviceRepository) throw new Error("Only an HTTPS github.com repository can be connected");
    if (input.repository !== undefined && !sameGithubRepository(input.repository, serviceRepository))
      throw new Error("The selected repository does not match the service source");
    // GitHub App discovery provides GitHub's canonical casing. Retain it for
    // display while every trust decision below remains ASCII case-insensitive.
    const repository = input.installationId === undefined ? serviceRepository : input.repository!;
    const id = randomUUID();
    const now = Date.now();
    try {
      this.store.db.prepare(`
        INSERT INTO github_connections(id, service_id, repository_id, repository, branch, secret_encrypted, auto_deploy, previews, installation_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.serviceId,
        input.repositoryId,
        repository,
        input.branch,
        // App connections never receive the shared App webhook secret. Their
        // unused per-connection value prevents the legacy endpoint from being
        // a second transport for an App-owned connection.
        this.vault().encrypt(input.secret ?? randomUUID()),
        input.autoDeploy ? 1 : 0,
        input.previews ? 1 : 0,
        input.installationId ?? null,
        now,
        now,
      );
    } catch (error) {
      if (String(error).includes("UNIQUE"))
        throw new Error("This service already has a GitHub connection");
      throw error;
    }
    return this.connection(id)!;
  }

  disconnect(id: string): void {
    const result = this.store.db.prepare("DELETE FROM github_connections WHERE id = ?").run(id);
    if (Number(result.changes) === 0) throw new Error("GitHub connection not found");
  }

  /** Updates the deliberately small path filter and invalidates the prior
   * diff chain. A rule change must never make the next push skippable based
   * on an earlier policy decision. */
  setWatchPaths(id: string, value: unknown): GitConnection {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("GitHub connection not found");
    const watchPaths = parseWatchPaths(value);
    if (!watchPaths) throw new Error("GitHub watch paths are invalid");
    // Retain the prior ref head as an anti-rollback guard. The invalid flag
    // alone forces the next coherent push to deploy before skip eligibility
    // is restored under the new policy.
    const result = this.store.db.prepare("UPDATE github_connections SET watch_paths = ?, last_push_chain_invalid = 1, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(watchPaths), Date.now(), id);
    if (Number(result.changes) !== 1) throw new Error("GitHub connection not found");
    return this.connection(id)!;
  }

  async webhook(id: string, request: Request): Promise<Response> {
    const connection = this.storedConnection(id);
    if (!connection) return json({ error: "GitHub connection not found" }, 404);
    if (connection.installationId !== undefined)
      return json({ error: "GitHub App connections use the shared webhook" }, 404);
    return this.processWebhook(connection, request, this.vault().decrypt<string>(connection.secret));
  }

  /** Receives the one GitHub App webhook and dispatches only to App-owned connections. */
  async appWebhook(request: Request, secret: string): Promise<Response> {
    const envelope = await this.webhookEnvelope(request, secret);
    if (envelope instanceof Response) return envelope;
    const installationId = numberValue(object(envelope.payload.installation)?.id);
    const repository = object(envelope.payload.repository);
    const repositoryId = numberValue(repository?.id);
    const repositoryName = string(repository?.full_name);
    if (installationId === null || repositoryId === null || !repositoryName)
      return json({ accepted: true, status: "ignored" }, 202);
    for (const listener of this.appWebhookListeners) {
      try { listener.receive({ event: envelope.event, installationId, repositoryId, repository: repositoryName, payload: envelope.payload }); }
      catch { /* An integration can never prevent deployments from processing. */ }
    }
    const rows = this.store.db.prepare(
      "SELECT * FROM github_connections WHERE installation_id = ? AND repository_id = ? AND repository = ? COLLATE NOCASE",
    ).all(installationId, repositoryId, repositoryName) as Record<string, unknown>[];
    const connections = rows.map((row) => this.row(row));
    if (!connections.length) return json({ accepted: true, status: "ignored" }, 202);
    const outcomes: Array<{ status: string; duplicate?: true }> = [];
    let failed = false;
    for (const connection of connections) {
      const result = this.processVerified(connection, envelope);
      // A change-set failure for one service must not swallow the same
      // delivery for another service attached to this repository.
      if (result instanceof Response) {
        failed = true;
        outcomes.push({ status: "failed" });
      } else if (result.duplicate) {
        outcomes.push({ status: "duplicate", duplicate: true });
      } else {
        outcomes.push({ status: result.status ?? "accepted" });
      }
    }
    return json({ accepted: !failed, outcomes }, failed ? 422 : 202);
  }

  disconnectAppConnections(): void {
    this.store.db.prepare("DELETE FROM github_connections WHERE installation_id IS NOT NULL").run();
  }

  /** Stores an App-only import declaration. It is consumed atomically by the
   * Change service-creation hook, never by an arbitrary Change payload. */
  importRequest(idempotencyKey: string): { changeId: string; repository: string; branch: string; sha: string; inputFingerprint: string } | null {
    const row = this.store.db.prepare("SELECT change_id, repository, branch, sha, input_fingerprint FROM github_app_import_requests WHERE idempotency_key = ?")
      .get(idempotencyKey) as { change_id: string; repository: string; branch: string; sha: string; input_fingerprint: string } | undefined;
    return row ? { changeId: row.change_id, repository: row.repository, branch: row.branch, sha: row.sha, inputFingerprint: row.input_fingerprint } : null;
  }

  scheduleImport(input: GitHubAppImport, idempotencyKey: string, sha: string, inputFingerprint: string): void {
    if (!/^[0-9a-f-]{36}$/.test(input.changeId) || !/^[0-9a-f-]{36}$/.test(input.environmentId))
      throw new Error("GitHub App import is invalid");
    if (!idempotencyKey || idempotencyKey.length > 128 || !/^[0-9a-f]{40}$/.test(sha) || !/^[0-9a-f]{64}$/.test(input.settingsFingerprint) || !/^[0-9a-f]{64}$/.test(inputFingerprint)) throw new Error("GitHub App import is invalid");
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(input.serviceName) ||
      !Number.isSafeInteger(input.appId) || input.appId < 1 ||
      !Number.isSafeInteger(input.installationId) || input.installationId < 1 ||
      !Number.isSafeInteger(input.repositoryId) || input.repositoryId < 1 ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repository) ||
      !branchPattern.test(input.branch) || typeof input.autoDeploy !== "boolean" || typeof input.previews !== "boolean")
      throw new Error("GitHub App import is invalid");
    const configured = this.store.db.prepare("SELECT app_id FROM github_app_settings WHERE singleton = 1").get() as { app_id: number } | undefined;
    if (!configured || configured.app_id !== input.appId || this.appSettingsFingerprint() !== input.settingsFingerprint) throw new Error("GitHub App is no longer configured");
    this.store.db.exec("SAVEPOINT github_app_import");
    try {
      this.store.db.prepare(`INSERT INTO github_app_imports(change_id, environment_id, service_name, app_id, installation_id, repository_id, repository, branch, auto_deploy, previews, settings_fingerprint, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.changeId, input.environmentId, input.serviceName, input.appId, input.installationId, input.repositoryId, input.repository, input.branch, input.autoDeploy ? 1 : 0, input.previews ? 1 : 0, input.settingsFingerprint, Date.now());
      this.store.db.prepare("INSERT INTO github_app_import_requests(idempotency_key, change_id, repository, branch, sha, input_fingerprint, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(idempotencyKey, input.changeId, input.repository, input.branch, sha, inputFingerprint, Date.now());
      this.store.db.exec("RELEASE SAVEPOINT github_app_import");
    } catch (error) {
      this.store.db.exec("ROLLBACK TO SAVEPOINT github_app_import; RELEASE SAVEPOINT github_app_import");
      throw error;
    }
  }

  /** Called inside Store.createService's savepoint. Any failure aborts the
   * service creation, preventing a private source without its App binding. */
  materializeImport(changeId: string, serviceId: string): void {
    const row = this.store.db.prepare(`SELECT i.*, i.environment_id AS import_environment_id, s.environment_id, s.name FROM github_app_imports i
      JOIN services s ON s.id = ? WHERE i.change_id = ?`).get(serviceId, changeId) as Record<string, unknown> | undefined;
    if (!row) return;
    if (String(row.environment_id) !== String(row.import_environment_id) || String(row.name) !== String(row.service_name))
      throw new Error("GitHub App import does not match the created service");
    const configured = this.store.db.prepare("SELECT app_id FROM github_app_settings WHERE singleton = 1").get() as { app_id: number } | undefined;
    if (!configured || configured.app_id !== Number(row.app_id) || this.appSettingsFingerprint() !== String(row.settings_fingerprint)) throw new Error("GitHub App import is no longer configured");
    this.connectApp({
      serviceId,
      repositoryId: Number(row.repository_id),
      installationId: Number(row.installation_id),
      repository: String(row.repository),
      branch: String(row.branch),
      autoDeploy: Boolean(row.auto_deploy),
      previews: Boolean(row.previews),
    });
    this.store.db.prepare("DELETE FROM github_app_imports WHERE change_id = ?").run(changeId);
  }

  cancelImport(changeId: string): void {
    this.store.db.exec("SAVEPOINT github_app_import_cancel");
    try {
      this.store.db.prepare("DELETE FROM github_app_imports WHERE change_id = ?").run(changeId);
      // An idempotency key represents a live declaration, not a permanent
      // lock. Once that declaration is rejected, discarded, or expires, a
      // future import with the same key must be able to create a new Change.
      this.store.db.prepare("DELETE FROM github_app_import_requests WHERE change_id = ?").run(changeId);
      this.store.db.exec("RELEASE SAVEPOINT github_app_import_cancel");
    } catch (error) {
      this.store.db.exec("ROLLBACK TO SAVEPOINT github_app_import_cancel; RELEASE SAVEPOINT github_app_import_cancel");
      throw error;
    }
  }

  appSettingsFingerprint(): string {
    const row = this.store.db.prepare("SELECT app_id, credentials_encrypted FROM github_app_settings WHERE singleton = 1")
      .get() as { app_id: number; credentials_encrypted: string } | undefined;
    if (!row) throw new Error("GitHub App is not configured");
    return createHash("sha256").update(`${row.app_id}:${row.credentials_encrypted}`).digest("hex");
  }

  private async processWebhook(connection: StoredConnection, request: Request, secret: string): Promise<Response> {
    const envelope = await this.webhookEnvelope(request, secret);
    if (envelope instanceof Response) {
      const event = request.headers.get("x-github-event");
      this.status(connection.id, event, "rejected", null, null, "Webhook request was invalid");
      return envelope;
    }
    const result = this.processVerified(connection, envelope);
    return result instanceof Response ? result : json({ accepted: true, ...result }, 202);
  }

  private async webhookEnvelope(request: Request, secret: string): Promise<WebhookEnvelope | Response> {
    const delivery = request.headers.get("x-github-delivery");
    const event = request.headers.get("x-github-event");
    const signature = request.headers.get("x-hub-signature-256");
    if (!delivery || !event || !signature || !validDelivery(delivery)) return json({ error: "Invalid GitHub webhook headers" }, 400);
    const advertisedLength = Number(request.headers.get("content-length"));
    if (Number.isFinite(advertisedLength) && advertisedLength > maxWebhookBytes) return json({ error: "Webhook body is too large" }, 413);
    const body = await boundedBody(request);
    if (!body) return json({ error: "Webhook body is too large" }, 413);
    if (!verifySignature(secret, body, signature)) return json({ error: "Webhook signature was invalid" }, 401);
    try {
      const payload = JSON.parse(body.toString("utf8"));
      if (!record(payload)) throw new Error("not an object");
      return { delivery, event, payload };
    } catch { return json({ error: "Webhook JSON was invalid" }, 400); }
  }

  private processVerified(connection: StoredConnection, envelope: WebhookEnvelope): WebhookOutcome | Response {
    try {
      this.store.db.prepare("INSERT INTO github_deliveries(connection_id, delivery_id, received_at) VALUES (?, ?, ?)")
        .run(connection.id, envelope.delivery, Date.now());
    } catch (error) {
      if (String(error).includes("UNIQUE")) return { duplicate: true };
      throw error;
    }
    // GitHub Apps can receive events such as check_suite after a deployment.
    // They are authenticated and deduplicated above, but cannot affect a
    // service. Recording them as the connection's latest outcome would erase
    // the SHA and Change that the preceding push or PR actually applied.
    if (!statusEvent(envelope.event)) return { status: "ignored" };
    try {
      const outcome = this.handle(connection, envelope.event, envelope.payload);
      this.status(connection.id, envelope.event, outcome.status, outcome.sha ?? null, outcome.changeId ?? null, outcome.error ?? null);
      return outcome;
    } catch {
      this.releaseDelivery(connection.id, envelope.delivery);
      this.status(connection.id, envelope.event, "failed", null, null, "Webhook could not be processed");
      return json({ error: "Webhook could not be processed" }, 422);
    }
  }

  private handle(connection: StoredConnection, event: string, payload: Record<string, unknown>): { status: string; sha?: string; changeId?: string; environmentId?: string; error?: string } {
    if (event === "push") return this.push(connection, payload);
    if (event === "pull_request") return this.pullRequest(connection, payload);
    return { status: "ignored" };
  }

  private push(connection: StoredConnection, payload: Record<string, unknown>): { status: string; sha?: string; changeId?: string; error?: string } {
    if (!trustedRepository(payload, connection) || payload.ref !== `refs/heads/${connection.branch}` || payload.deleted === true)
      return { status: "ignored" };
    const sha = string(payload.after);
    if (!sha || !shaPattern.test(sha)) return { status: "ignored", error: "Push did not contain an immutable commit SHA" };
    const service = this.connectedService(connection);
    if (!service) return { status: "ignored", error: "Connected service source has changed" };
    const pushedAt = numberValue(object(payload.repository)?.pushed_at);
    const priorPush = this.store.db.prepare("SELECT last_push_at, last_push_sha, last_push_before, last_push_chain_invalid FROM github_connections WHERE id = ?")
      .get(connection.id) as { last_push_at: number | null; last_push_sha: string | null; last_push_before: string | null; last_push_chain_invalid: number } | undefined;
    if (pushedAt !== null && priorPush?.last_push_at !== null && priorPush?.last_push_at !== undefined && pushedAt < priorPush.last_push_at)
      return { status: "ignored", sha, error: "Stale push delivery" };
    const before = string(payload.before);
    if (pushedAt !== null && priorPush?.last_push_at === pushedAt && priorPush.last_push_sha) {
      if (before === priorPush.last_push_sha) {
        // Same-second adjacent deliveries remain valid when they continue the
        // saved ref chain. Their diff still has to meet canSkipPush below.
      } else if (sha === priorPush.last_push_before || sha === priorPush.last_push_sha) {
        return { status: "ignored", sha, error: "Out-of-order push delivery" };
      } else {
        // GitHub timestamps are second-granular. A disconnected delivery in
        // the same second has no ordering proof, so never apply a possibly
        // older commit. Keep the known head as an anti-rollback guard, but
        // invalidate only skip eligibility until a coherent push is deployed.
        this.invalidatePushChain(connection.id);
        return { status: "ignored", sha, error: "Ambiguous same-second push delivery" };
      }
    }
    if (connection.lastSha === sha && connection.lastStatus === "applied") return { status: "ignored", sha };
    if (!Boolean(priorPush?.last_push_chain_invalid) && canSkipPush(connection.watchPaths, payload, priorPush?.last_push_sha ?? null)) {
      this.recordPush(connection.id, before, sha, pushedAt);
      return { status: "skipped", sha };
    }
    const bindings = this.logicalBindings(service);
    const change = this.changes.plan({
      environmentId: service.environmentId,
      services: [{
        name: service.name,
        kind: service.kind,
        git: { ...service.git, ref: sha },
        ...(service.port ? { port: service.port } : {}),
        domains: service.domains,
        bindings,
        ...(service.links ? { links: service.links } : {}),
        ...(service.rpc ? { rpc: service.rpc } : {}),
        ...(Object.keys(service.rpcBindings).length ? { rpcBindings: service.rpcBindings } : {}),
        limits: service.limits,
      }],
    });
    let current = change;
    if (!connection.autoDeploy) {
      this.recordPush(connection.id, before, sha, pushedAt);
      return { status: current.status, sha, changeId: current.id };
    }
    if (current.status === "awaiting_approval") current = this.changes.act(current.id, "approve", current.specHash);
    if (current.status === "approved" || current.status === "validated") current = this.changes.act(current.id, "apply", current.specHash);
    this.recordPush(connection.id, before, sha, pushedAt);
    return { status: current.status, sha, changeId: current.id };
  }

  private pullRequest(connection: StoredConnection, payload: Record<string, unknown>): { status: string; sha?: string; changeId?: string; environmentId?: string } {
    if (!connection.previews || !trustedRepository(payload, connection)) return { status: "ignored" };
    const action = string(payload.action);
    const pull = object(payload.pull_request);
    if (!pull || !["opened", "reopened", "synchronize", "closed"].includes(action ?? "")) return { status: "ignored" };
    const pullNumber = numberValue(payload.number);
    const head = object(pull.head);
    const base = object(pull.base);
    if (pullNumber === null || !head || !base || string(base.ref) !== connection.branch) return { status: "ignored" };
    const headRepo = object(head.repo);
    const baseRepo = object(base.repo);
    if (!headRepo || !baseRepo || numberValue(headRepo.id) !== connection.repositoryId || numberValue(baseRepo.id) !== connection.repositoryId)
      return { status: "ignored" };
    const previous = this.store.db.prepare("SELECT environment_id, closed_at, head_updated_at FROM github_previews WHERE connection_id = ? AND pull_number = ?")
      .get(connection.id, pullNumber) as { environment_id: string; closed_at: number | null; head_updated_at: number | null } | undefined;
    const closure = this.store.db.prepare("SELECT closed_at, closed_updated_at, reopened_at, reopened_updated_at FROM github_preview_closures WHERE connection_id = ? AND pull_number = ?")
      .get(connection.id, pullNumber) as { closed_at: number; closed_updated_at: number | null; reopened_at: number | null; reopened_updated_at: number | null } | undefined;
    const activePrevious = previous && this.activePreview(previous) ? previous : undefined;
    const updatedAt = isoTime(string(pull.updated_at));
    // An initial `opened` and its normal `closed` delivery can legitimately
    // share GitHub's second-precision timestamp. Reopened previews get their
    // own durable ordering marker below, so only strictly older active rows
    // are rejected here.
    if (activePrevious && updatedAt !== null && activePrevious.head_updated_at !== null && updatedAt < activePrevious.head_updated_at)
      return { status: "ignored" };
    if (action === "closed") {
      // A newer reopen is authoritative. Equal timestamps are also retained
      // as open because GitHub timestamps have second precision and there is
      // no safe way to order two different deliveries within that second.
      if (closure && closure.reopened_at !== null) {
        if (closure.reopened_updated_at !== null && (updatedAt === null || updatedAt <= closure.reopened_updated_at))
          return { status: "ignored" };
        // Once a timestamped close exists, an un-timestamped reopen cannot
        // establish an order for a later close. Keep that preview available
        // until GitHub supplies an ordered reopen event.
        if (closure.closed_updated_at !== null && closure.reopened_updated_at === null)
          return { status: "ignored" };
      }
      if (closure && closure.reopened_at === null && closure.closed_updated_at !== null && (updatedAt === null || updatedAt <= closure.closed_updated_at))
        return { status: "ignored" };
      if (activePrevious) {
        this.changes.close(activePrevious.environment_id);
        this.store.db.prepare("UPDATE github_previews SET closed_at = ? WHERE connection_id = ? AND pull_number = ?")
          .run(Date.now(), connection.id, pullNumber);
      }
      this.store.db.prepare(`
        INSERT INTO github_preview_closures(connection_id, pull_number, closed_at, closed_updated_at, reopened_at, reopened_updated_at)
        VALUES (?, ?, ?, ?, NULL, NULL)
        ON CONFLICT(connection_id, pull_number) DO UPDATE SET
          closed_at = excluded.closed_at,
          closed_updated_at = excluded.closed_updated_at,
          reopened_at = NULL,
          reopened_updated_at = NULL
      `).run(connection.id, pullNumber, Date.now(), updatedAt);
      if (connection.installationId !== undefined) this.checks?.close(connection.id, pullNumber);
      return { status: "closed" };
    }
    // A close may arrive before its opened delivery. Keep that tombstone even
    // when no preview row exists, otherwise a delayed opened event creates an
    // orphan preview. Only GitHub's later `reopened` event may clear it.
    const currentlyClosed = (closure !== undefined && closure.reopened_at === null) || (closure === undefined && previous !== undefined && previous.closed_at !== null);
    if (currentlyClosed) {
      if (action !== "reopened") return { status: "ignored" };
      if (closure && closure.closed_updated_at !== null && (updatedAt === null || updatedAt <= closure.closed_updated_at)) return { status: "ignored" };
    }
    // `opened` is never a later transition after a close/reopen sequence.
    // Ignoring it prevents a delayed first-open delivery from updating the
    // just-reopened preview a second time.
    if (!currentlyClosed && closure && closure.reopened_at !== null && action === "opened") return { status: "ignored" };
    if (action === "synchronize" && previous && !activePrevious) return { status: "ignored" };
    const sha = string(head.sha);
    if (!sha || !shaPattern.test(sha)) return { status: "ignored" };
    const service = this.connectedService(connection);
    if (!service) return { status: "ignored" };
    const preview = this.changes.gitPreview(
      service.environmentId,
      activePrevious ? `pr-${pullNumber}` : this.previewName(connection, pullNumber),
      service.id,
      sha,
      activePrevious?.environment_id,
    );
    this.store.db.prepare(`
      INSERT INTO github_previews(connection_id, pull_number, environment_id, head_sha, preview_change_id, head_updated_at, closed_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(connection_id, pull_number) DO UPDATE SET environment_id = excluded.environment_id, head_sha = excluded.head_sha, preview_change_id = excluded.preview_change_id, head_updated_at = excluded.head_updated_at, closed_at = NULL
    `).run(connection.id, pullNumber, previewEnvironmentId(preview.environment), sha, preview.change.id, updatedAt);
    // A reopened delivery may be the first event seen after upgrading from a
    // database which already had an active preview. Persist its ordering
    // marker too, so an older close cannot roll that preview back.
    if (currentlyClosed || action === "reopened") {
      this.store.db.prepare(`
        INSERT INTO github_preview_closures(connection_id, pull_number, closed_at, closed_updated_at, reopened_at, reopened_updated_at)
        VALUES (?, ?, ?, NULL, ?, ?)
        ON CONFLICT(connection_id, pull_number) DO UPDATE SET reopened_at = excluded.reopened_at, reopened_updated_at = excluded.reopened_updated_at
      `).run(connection.id, pullNumber, closure?.closed_at ?? previous?.closed_at ?? Date.now(), Date.now(), updatedAt);
    }
    if (connection.installationId !== undefined) this.checks?.queue({
      connectionId: connection.id, pullNumber, sha, environmentId: previewEnvironmentId(preview.environment), changeId: preview.change.id,
      serviceName: service.name, installationId: connection.installationId, repositoryId: connection.repositoryId, repository: connection.repository,
    });
    return { status: preview.change.status, sha, changeId: preview.change.id, environmentId: previewEnvironmentId(preview.environment) };
  }

  private logicalBindings(service: ServiceSummary): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [alias, resourceId] of Object.entries(service.bindings)) {
      const row = this.store.db.prepare("SELECT name, environment_id FROM resources WHERE id = ?")
        .get(resourceId) as { name: string; environment_id: string } | undefined;
      if (!row || row.environment_id !== service.environmentId)
        throw new Error(`Binding ${alias} is no longer available in this environment`);
      result[alias] = row.name;
    }
    return result;
  }

  private service(id: string): ServiceSummary | null {
    return this.store.state().services.find((service) => service.id === id) ?? null;
  }
  private connectedService(connection: StoredConnection): ServiceSummary | null {
    const service = this.service(connection.serviceId);
    return service && service.git && sameGithubRepository(githubRepository(service.git.url), connection.repository) ? service : null;
  }
  private activePreview(previous: { environment_id: string; closed_at: number | null }): boolean {
    if (previous.closed_at !== null) return false;
    const environment = this.store.environment(previous.environment_id);
    return Boolean(environment && !environment.closedAt && (environment.expiresAt === null || environment.expiresAt > Date.now()));
  }
  private vault(): Vault {
    return this.store.vault;
  }
  private connection(id: string): GitConnection | null {
    const row = this.store.db.prepare("SELECT * FROM github_connections WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.publicConnection(this.row(row)) : null;
  }
  private storedConnection(id: string): StoredConnection | null {
    const row = this.store.db.prepare("SELECT * FROM github_connections WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.row(row) : null;
  }
  private row(row: Record<string, unknown>): StoredConnection {
    return {
      id: String(row.id), serviceId: String(row.service_id), repositoryId: Number(row.repository_id), repository: String(row.repository),
      branch: String(row.branch), secret: String(row.secret_encrypted), autoDeploy: Boolean(row.auto_deploy), previews: Boolean(row.previews), watchPaths: storedWatchPaths(row.watch_paths),
      ...(row.installation_id === null || row.installation_id === undefined ? {} : { installationId: Number(row.installation_id) }),
      webhookPath: row.installation_id === null || row.installation_id === undefined
        ? `/api/v1/webhooks/github/${String(row.id)}`
        : "/api/v1/webhooks/github-app",
      lastEvent: nullable(row.last_event), lastStatus: nullable(row.last_status), lastSha: nullable(row.last_sha),
      lastChangeId: nullable(row.last_change_id), lastError: nullable(row.last_error),
    };
  }
  private publicConnection(connection: StoredConnection): GitConnection {
    const { secret: _secret, ...result } = connection;
    return result;
  }
  private status(id: string, event: string | null, status: string, sha: string | null, changeId: string | null, error: string | null): void {
    this.store.db.prepare(`UPDATE github_connections SET last_event = ?, last_status = ?, last_sha = ?, last_change_id = ?, last_error = ?, updated_at = ? WHERE id = ?`)
      .run(event, status, sha, changeId, error, Date.now(), id);
  }
  private recordPush(id: string, before: string | null, sha: string, pushedAt: number | null): void {
    this.store.db.prepare(`UPDATE github_connections
      SET last_push_sha = ?, last_push_before = ?, last_push_chain_invalid = 0, last_push_at = CASE
        WHEN ? IS NULL THEN last_push_at
        WHEN last_push_at IS NULL OR last_push_at < ? THEN ?
        ELSE last_push_at END
      WHERE id = ?`)
      .run(sha, before, pushedAt, pushedAt, pushedAt, id);
  }
  private invalidatePushChain(id: string): void {
    this.store.db.prepare("UPDATE github_connections SET last_push_chain_invalid = 1 WHERE id = ?")
      .run(id);
  }
  private previewName(connection: StoredConnection, pullNumber: number): string {
    return `pr-${pullNumber}-${connection.id.slice(0, 8)}-${randomUUID().slice(0, 6)}`;
  }
  private releaseDelivery(connectionId: string, deliveryId: string): void {
    this.store.db.prepare("DELETE FROM github_deliveries WHERE connection_id = ? AND delivery_id = ?").run(connectionId, deliveryId);
  }
  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((item) => item.name === column)) this.store.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function statusEvent(event: string): boolean {
  return event === "push" || event === "pull_request";
}

function connectionInput(value: unknown, appConnection = false): GitConnectionInput {
  if (!record(value)) throw new Error("A GitHub connection object is required");
  const serviceId = string(value.serviceId);
  const repositoryId = numberValue(value.repositoryId);
  const branch = string(value.branch);
  const secret = value.secret === undefined ? undefined : string(value.secret);
  const installationId = value.installationId === undefined ? undefined : numberValue(value.installationId);
  const repository = value.repository === undefined ? undefined : string(value.repository);
  if (secret === null || installationId === null || repository === null)
    throw new Error("GitHub connection fields are invalid");
  if (!serviceId || !/^[0-9a-f-]{36}$/.test(serviceId) || !repositoryId || !Number.isSafeInteger(repositoryId) || !branch || !branchPattern.test(branch) || (secret !== undefined && (secret.length < 24 || secret.length > 1024)) || (!appConnection && !secret) || typeof value.autoDeploy !== "boolean" || typeof value.previews !== "boolean" || (installationId !== undefined && (!Number.isSafeInteger(installationId) || installationId < 1)) || (repository !== undefined && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) || (appConnection && (installationId === undefined || repository === undefined)))
    throw new Error("GitHub connection fields are invalid");
  return { serviceId, repositoryId, branch, ...(secret === undefined ? {} : { secret }), autoDeploy: value.autoDeploy, previews: value.previews, ...(installationId === undefined ? {} : { installationId }), ...(repository === undefined ? {} : { repository }) };
}

interface WebhookEnvelope { delivery: string; event: string; payload: Record<string, unknown>; }
interface WebhookOutcome { status?: string; sha?: string; changeId?: string; environmentId?: string; error?: string; duplicate?: boolean; }
function githubRepository(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.host !== "github.com" || parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) return null;
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\.git$/.exec(parsed.pathname);
    return match ? `${match[1]}/${match[2]}` : null;
  } catch { return null; }
}
function sameGithubRepository(left: string | null | undefined, right: string | null | undefined): boolean {
  return typeof left === "string" && typeof right === "string" && left.length === right.length && left.toLowerCase() === right.toLowerCase();
}
function trustedRepository(payload: Record<string, unknown>, connection: StoredConnection): boolean {
  const repository = object(payload.repository);
  return Boolean(repository && numberValue(repository.id) === connection.repositoryId && sameGithubRepository(string(repository.full_name), connection.repository));
}
function verifySignature(secret: string, body: Buffer, supplied: string): boolean {
  if (!supplied.startsWith("sha256=")) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const actual = Buffer.from(supplied, "utf8");
  const candidate = Buffer.from(expected, "utf8");
  return actual.byteLength === candidate.byteLength && timingSafeEqual(actual, candidate);
}
function validDelivery(value: string): boolean { return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value); }
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function object(value: unknown): Record<string, unknown> | null { return record(value) ? value : null; }
function string(value: unknown): string | null { return typeof value === "string" ? value : null; }
function numberValue(value: unknown): number | null { return typeof value === "number" && Number.isSafeInteger(value) ? value : null; }
function nullable(value: unknown): string | null { return typeof value === "string" ? value : null; }
/** Corrupt legacy storage is deliberately treated as an empty list: it can
 * cause an extra deployment but can never authorize a skipped push. */
function storedWatchPaths(value: unknown): string[] {
  if (typeof value !== "string") return [];
  try { return parseWatchPaths(JSON.parse(value)) ?? []; } catch { return []; }
}
function isoTime(value: string | null): number | null {
  if (!value) return null;
  const result = Date.parse(value);
  return Number.isFinite(result) ? result : null;
}
function json(value: unknown, status: number): Response { return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json; charset=utf-8" } }); }
function previewEnvironmentId(value: unknown): string {
  if (!record(value) || typeof value.id !== "string" || !/^[0-9a-f-]{36}$/.test(value.id)) throw new Error("Preview creation returned an invalid environment");
  return value.id;
}
async function boundedBody(request: Request): Promise<Buffer | null> {
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > maxWebhookBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(next.value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}
