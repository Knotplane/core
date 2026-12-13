import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Store } from "./store.ts";
import type { ServiceSummary } from "./types.ts";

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

export interface GitConnection {
  id: string;
  serviceId: string;
  repositoryId: number;
  repository: string;
  branch: string;
  autoDeploy: boolean;
  previews: boolean;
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
  secret: string;
  autoDeploy: boolean;
  previews: boolean;
}

export class GitHub {
  private readonly store: Store;
  private readonly changes: ChangeCoordinator;

  constructor(
    store: Store,
    changes: ChangeCoordinator,
  ) {
    this.store = store;
    this.changes = changes;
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
        last_event TEXT,
        last_status TEXT,
        last_sha TEXT,
        last_change_id TEXT,
        last_error TEXT,
        last_push_at INTEGER,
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
        head_updated_at INTEGER,
        closed_at INTEGER,
        PRIMARY KEY(connection_id, pull_number)
      );
      CREATE INDEX IF NOT EXISTS github_deliveries_received ON github_deliveries(received_at);
    `);
    this.ensureColumn("github_connections", "last_push_at", "INTEGER");
    this.ensureColumn("github_previews", "head_updated_at", "INTEGER");
  }

  list(): GitConnection[] {
    return (this.store.db.prepare(`SELECT * FROM github_connections ORDER BY created_at`).all() as Record<string, unknown>[])
      .map((row) => this.publicConnection(this.row(row)));
  }

  connect(value: unknown): GitConnection {
    const input = connectionInput(value);
    const service = this.service(input.serviceId);
    if (!service || !service.git) throw new Error("A Git-backed service is required");
    const repository = githubRepository(service.git.url);
    if (!repository) throw new Error("Only an HTTPS github.com repository can be connected");
    const id = randomUUID();
    const now = Date.now();
    try {
      this.store.db.prepare(`
        INSERT INTO github_connections(id, service_id, repository_id, repository, branch, secret_encrypted, auto_deploy, previews, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.serviceId,
        input.repositoryId,
        repository,
        input.branch,
        this.vault().encrypt(input.secret),
        input.autoDeploy ? 1 : 0,
        input.previews ? 1 : 0,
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

  async webhook(id: string, request: Request): Promise<Response> {
    const connection = this.storedConnection(id);
    if (!connection) return json({ error: "GitHub connection not found" }, 404);
    const delivery = request.headers.get("x-github-delivery");
    const event = request.headers.get("x-github-event");
    const signature = request.headers.get("x-hub-signature-256");
    if (!delivery || !event || !signature || !validDelivery(delivery)) {
      this.status(connection.id, event, "rejected", null, null, "Missing GitHub delivery headers");
      return json({ error: "Invalid GitHub webhook headers" }, 400);
    }
    const advertisedLength = Number(request.headers.get("content-length"));
    if (Number.isFinite(advertisedLength) && advertisedLength > maxWebhookBytes)
      return json({ error: "Webhook body is too large" }, 413);
    const body = await boundedBody(request);
    if (!body) return json({ error: "Webhook body is too large" }, 413);
    if (!verifySignature(this.vault().decrypt<string>(connection.secret), body, signature)) {
      this.status(connection.id, event, "rejected", null, null, "Webhook signature was invalid");
      return json({ error: "Webhook signature was invalid" }, 401);
    }
    // A verified delivery ID can be made durable before parsing or queueing work.
    try {
      this.store.db.prepare("INSERT INTO github_deliveries(connection_id, delivery_id, received_at) VALUES (?, ?, ?)")
        .run(connection.id, delivery, Date.now());
    } catch (error) {
      if (String(error).includes("UNIQUE")) return json({ accepted: true, duplicate: true }, 202);
      throw error;
    }
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(body.toString("utf8"));
      if (!record(parsed)) throw new Error("not an object");
      payload = parsed;
    } catch {
      this.releaseDelivery(connection.id, delivery);
      this.status(connection.id, event, "rejected", null, null, "Webhook JSON was invalid");
      return json({ error: "Webhook JSON was invalid" }, 400);
    }
    try {
      const outcome = this.handle(connection, event, payload);
      this.status(connection.id, event, outcome.status, outcome.sha ?? null, outcome.changeId ?? null, outcome.error ?? null);
      return json({ accepted: true, ...outcome }, 202);
    } catch (error) {
      this.releaseDelivery(connection.id, delivery);
      const message = error instanceof Error ? error.message : "Webhook could not be processed";
      this.status(connection.id, event, "failed", null, null, message);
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
    const priorPush = this.store.db.prepare("SELECT last_push_at FROM github_connections WHERE id = ?")
      .get(connection.id) as { last_push_at: number | null } | undefined;
    if (pushedAt !== null && priorPush?.last_push_at !== null && priorPush?.last_push_at !== undefined && pushedAt < priorPush.last_push_at)
      return { status: "ignored", sha, error: "Stale push delivery" };
    if (connection.lastSha === sha && connection.lastStatus === "applied") return { status: "ignored", sha };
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
      this.recordPushTime(connection.id, pushedAt);
      return { status: current.status, sha, changeId: current.id };
    }
    if (current.status === "awaiting_approval") current = this.changes.act(current.id, "approve", current.specHash);
    if (current.status === "approved" || current.status === "validated") current = this.changes.act(current.id, "apply", current.specHash);
    this.recordPushTime(connection.id, pushedAt);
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
    const activePrevious = previous && this.activePreview(previous) ? previous : undefined;
    const updatedAt = isoTime(string(pull.updated_at));
    if (activePrevious && updatedAt !== null && activePrevious.head_updated_at !== null && updatedAt < activePrevious.head_updated_at)
      return { status: "ignored" };
    if (action === "closed") {
      if (activePrevious) {
        this.changes.close(activePrevious.environment_id);
        this.store.db.prepare("UPDATE github_previews SET closed_at = ? WHERE connection_id = ? AND pull_number = ?")
          .run(Date.now(), connection.id, pullNumber);
      }
      return { status: "closed" };
    }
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
      INSERT INTO github_previews(connection_id, pull_number, environment_id, head_sha, head_updated_at, closed_at)
      VALUES (?, ?, ?, ?, ?, NULL)
      ON CONFLICT(connection_id, pull_number) DO UPDATE SET environment_id = excluded.environment_id, head_sha = excluded.head_sha, head_updated_at = excluded.head_updated_at, closed_at = NULL
    `).run(connection.id, pullNumber, previewEnvironmentId(preview.environment), sha, updatedAt);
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
    return service && service.git && githubRepository(service.git.url) === connection.repository ? service : null;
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
      branch: String(row.branch), secret: String(row.secret_encrypted), autoDeploy: Boolean(row.auto_deploy), previews: Boolean(row.previews),
      webhookPath: `/api/v1/webhooks/github/${String(row.id)}`,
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
  private recordPushTime(id: string, pushedAt: number | null): void {
    if (pushedAt === null) return;
    this.store.db.prepare("UPDATE github_connections SET last_push_at = CASE WHEN last_push_at IS NULL OR last_push_at < ? THEN ? ELSE last_push_at END WHERE id = ?")
      .run(pushedAt, pushedAt, id);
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

function connectionInput(value: unknown): GitConnectionInput {
  if (!record(value)) throw new Error("A GitHub connection object is required");
  const serviceId = string(value.serviceId);
  const repositoryId = numberValue(value.repositoryId);
  const branch = string(value.branch);
  const secret = string(value.secret);
  if (!serviceId || !/^[0-9a-f-]{36}$/.test(serviceId) || !repositoryId || !Number.isSafeInteger(repositoryId) || !branch || !branchPattern.test(branch) || !secret || secret.length < 24 || secret.length > 1024 || typeof value.autoDeploy !== "boolean" || typeof value.previews !== "boolean")
    throw new Error("GitHub connection fields are invalid");
  return { serviceId, repositoryId, branch, secret, autoDeploy: value.autoDeploy, previews: value.previews };
}
function githubRepository(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.host !== "github.com" || parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) return null;
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\.git$/.exec(parsed.pathname);
    return match ? `${match[1]}/${match[2]}` : null;
  } catch { return null; }
}
function trustedRepository(payload: Record<string, unknown>, connection: StoredConnection): boolean {
  const repository = object(payload.repository);
  return Boolean(repository && numberValue(repository.id) === connection.repositoryId && string(repository.full_name) === connection.repository);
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
