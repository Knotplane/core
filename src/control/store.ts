import type { DeployDiagnostic } from "../shared/deploy-diagnostics.ts";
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
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  DesiredState,
  CloudflareNetwork,
  EnvironmentSummary,
  OperationKind,
  OperationState,
  ServiceSpec,
  ServiceState,
  ServiceSummary,
} from "./types.ts";
import { ResourceStore, type SecretVault } from "./resources.ts";
import { SharedVariables } from "./shared-variables.ts";
import { preDeployCommand, serviceExposure, serviceVolumes } from "./service-spec.ts";
import {
  rpcBindings,
  rpcContract,
  type RpcServiceDeclaration,
  validateRpcEnvironment,
} from "./rpc-contract.ts";
import { rpcEnvironment, rpcSecrets } from "./rpc-runtime.ts";
import { installStatusIncidents } from "./status-incidents.ts";

const deployDiagnosticTtlMs = 7 * 24 * 60 * 60_000;
const deployDiagnosticRowLimit = 256;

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

export type TeamRole = "admin" | "developer" | "viewer";

export interface SessionPrincipal {
  userId: string;
  email: string | null;
  displayName: string | null;
  owner: boolean;
}

export interface TeamInvitation {
  id: string;
  email: string;
  role: TeamRole;
  projectId: string | null;
  environmentId: string | null;
  expiresAt: number;
  acceptedAt: number | null;
  revokedAt: number | null;
  createdAt: number;
}

export interface TeamMember {
  id: string;
  email: string | null;
  displayName: string | null;
  role: TeamRole | "owner";
  projectId: string | null;
  environmentId: string | null;
  createdAt: number;
}

const roleRank: Record<TeamRole | "owner", number> = {
  viewer: 1,
  developer: 2,
  admin: 3,
  owner: 4,
};
const teamRoles = new Set<TeamRole>(["admin", "developer", "viewer"]);
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const displayNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,79}$/;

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
      CREATE TABLE IF NOT EXISTS team_memberships (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        environment_id TEXT REFERENCES environments(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('admin', 'developer', 'viewer')),
        created_at INTEGER NOT NULL,
        CHECK(project_id IS NOT NULL OR environment_id IS NOT NULL),
        UNIQUE(user_id, project_id, environment_id)
      );
      CREATE TABLE IF NOT EXISTS team_invitations (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin', 'developer', 'viewer')),
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        environment_id TEXT REFERENCES environments(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        accepted_at INTEGER,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL,
        CHECK(project_id IS NOT NULL OR environment_id IS NOT NULL)
      );
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS environments (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(project_id, name));
      CREATE TABLE IF NOT EXISTS services (id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), name TEXT NOT NULL, image TEXT NOT NULL, desired TEXT NOT NULL CHECK(desired IN ('running','stopped')), state TEXT NOT NULL, container_id TEXT, revision_id TEXT NOT NULL, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(environment_id, name));
      CREATE TABLE IF NOT EXISTS revisions (id TEXT PRIMARY KEY, service_id TEXT NOT NULL REFERENCES services(id), spec_json TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, service_id TEXT NOT NULL REFERENCES services(id), revision_id TEXT, desired TEXT, state TEXT NOT NULL, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, idempotency_key TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(service_id, idempotency_key));
      CREATE TABLE IF NOT EXISTS operation_diagnostics (
        operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE CASCADE,
        attempt INTEGER NOT NULL,
        ciphertext TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(operation_id, attempt)
      );
      CREATE INDEX IF NOT EXISTS operation_diagnostics_created ON operation_diagnostics(created_at);
      CREATE TABLE IF NOT EXISTS operation_dependencies (
        operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE CASCADE,
        depends_on_operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE CASCADE,
        PRIMARY KEY(operation_id, depends_on_operation_id),
        CHECK(operation_id <> depends_on_operation_id)
      );
      CREATE INDEX IF NOT EXISTS operation_dependencies_target ON operation_dependencies(depends_on_operation_id);
      CREATE TABLE IF NOT EXISTS audit_events (id TEXT PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, target_id TEXT, detail TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS status_pages (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        environment_id TEXT,
        service_ids_json TEXT NOT NULL,
        display_names_json TEXT NOT NULL DEFAULT '{}',
        published INTEGER NOT NULL DEFAULT 0 CHECK(published IN (0, 1)),
        public_id TEXT UNIQUE,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS github_app_sources (
        service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
        repository TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS operations_ready ON operations(state, next_attempt_at);
      CREATE TABLE IF NOT EXISTS cloudflare_network (
        id INTEGER PRIMARY KEY CHECK(id = 1), account_id TEXT NOT NULL, zone_id TEXT NOT NULL,
        zone_name TEXT NOT NULL, tunnel_name TEXT NOT NULL, tunnel_suffix TEXT, tunnel_id TEXT, provisioning INTEGER NOT NULL DEFAULT 0 CHECK(provisioning IN (0, 1)),
        encrypted_api_token TEXT NOT NULL, encrypted_tunnel_token TEXT, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cloudflare_dns_records (
        hostname TEXT PRIMARY KEY, record_id TEXT NOT NULL, service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
        updated_at INTEGER NOT NULL
      );
    `);
    this.ensureColumn("users", "email", "TEXT");
    this.ensureColumn("users", "display_name", "TEXT");
    this.ensureColumn("sessions", "revoked_at", "INTEGER");
    this.ensureColumn("status_pages", "display_names_json", "TEXT NOT NULL DEFAULT '{}'");
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users(email) WHERE email IS NOT NULL;",
    );
    // Route policies can predate their mutable ingress target record. Create
    // this small forward-only migration during Store construction, before the
    // control reconciler can inspect a saved policy on an upgraded database.
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS route_policy_targets(service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,target TEXT NOT NULL,updated_at INTEGER NOT NULL);",
    );
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS team_memberships_scope ON team_memberships(project_id, environment_id, user_id);",
    );
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS team_invitations_active ON team_invitations(email, expires_at) WHERE accepted_at IS NULL AND revoked_at IS NULL;",
    );
    this.ensureColumn("services", "applied_revision_id", "TEXT");
    this.ensureColumn("services", "private_alias_revision_id", "TEXT");
    this.ensureColumn("operations", "revision_id", "TEXT");
    this.ensureColumn("operations", "desired", "TEXT");
    this.ensureColumn("cloudflare_network", "provisioning", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("cloudflare_network", "tunnel_suffix", "TEXT");
    this.ensureColumn(
      "operations",
      "kind",
      "TEXT NOT NULL DEFAULT 'reconcile'",
    );
    this.ensureColumn(
      "environments",
      "protected",
      "INTEGER NOT NULL DEFAULT 0",
    );
    this.ensureColumn("environments", "source_environment_id", "TEXT");
    this.ensureColumn("environments", "expires_at", "INTEGER");
    this.ensureColumn("environments", "closed_at", "INTEGER");
    installStatusIncidents(this.db);
    this.db.prepare(
      "UPDATE environments SET protected = 1 WHERE lower(name) IN ('production', 'prod')",
    ).run();
    this.resources = new ResourceStore(this.db, dataDir);
    this.sharedVariables = new SharedVariables(this.db, this.resources.vault);
  }

  get vault(): SecretVault {
    return this.resources.vault;
  }
  cloudflareNetwork(): CloudflareNetwork | null {
    const row = this.db.prepare("SELECT account_id, zone_id, zone_name, tunnel_name, tunnel_id, updated_at FROM cloudflare_network WHERE id = 1").get() as Record<string, unknown> | undefined;
    return row ? { accountId: String(row.account_id), zoneId: String(row.zone_id), zoneName: String(row.zone_name), tunnelName: String(row.tunnel_name), tunnelId: row.tunnel_id === null ? null : String(row.tunnel_id), updatedAt: Number(row.updated_at) } : null;
  }
  configureCloudflareNetwork(input: { accountId: string; zoneId: string; zoneName: string; tunnelName: string; apiToken?: string }): CloudflareNetwork {
    if (!/^[a-f0-9]{32}$/i.test(input.accountId) || !/^[a-f0-9]{32}$/i.test(input.zoneId) || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(input.zoneName) || !/^[a-z][a-z0-9-]{0,62}$/i.test(input.tunnelName) || (input.apiToken !== undefined && (input.apiToken.length < 1 || input.apiToken.length > 4096 || /[\0\r\n]/.test(input.apiToken)))) throw new Error("Cloudflare network settings are invalid");
    const existing = this.cloudflareCredentials();
    const accountId = input.accountId.toLowerCase();
    const zoneId = input.zoneId.toLowerCase();
    const zoneName = input.zoneName.toLowerCase();
    const sameTunnelSettings = existing?.accountId === accountId && existing.zoneId === zoneId && existing.zoneName === zoneName && existing.tunnelName === input.tunnelName;
    if (existing?.provisioning) {
      if (!sameTunnelSettings) throw new Error("Cloudflare Tunnel is provisioning. Try the settings update again shortly");
      if (input.apiToken !== undefined) this.db.prepare("UPDATE cloudflare_network SET encrypted_api_token=?, updated_at=? WHERE id=1 AND provisioning=1 AND account_id=? AND zone_id=? AND zone_name=? AND tunnel_name=?").run(this.vault.encrypt({ token: input.apiToken }), Date.now(), accountId, zoneId, zoneName, input.tunnelName);
      this.audit("owner", "cloudflare.network.configured", null, zoneName);
      return this.cloudflareNetwork()!;
    }
    if (!input.apiToken && !existing) throw new Error("A Cloudflare API token is required for the first configuration");
    if (existing?.tunnelId && (existing.accountId !== accountId || existing.zoneId !== zoneId || existing.zoneName !== zoneName || existing.tunnelName !== input.tunnelName)) throw new Error("Disconnect the existing Cloudflare tunnel before changing its account, zone, or name");
    const now = Date.now();
    this.db.prepare(`INSERT INTO cloudflare_network(id, account_id, zone_id, zone_name, tunnel_name, tunnel_suffix, tunnel_id, provisioning, encrypted_api_token, encrypted_tunnel_token, updated_at)
      VALUES (1, ?, ?, ?, ?, ?, NULL, 0, ?, NULL, ?)
      ON CONFLICT(id) DO UPDATE SET account_id=excluded.account_id, zone_id=excluded.zone_id, zone_name=excluded.zone_name, tunnel_name=excluded.tunnel_name, tunnel_suffix=COALESCE(cloudflare_network.tunnel_suffix, excluded.tunnel_suffix), tunnel_id=NULL, provisioning=0, encrypted_api_token=excluded.encrypted_api_token, encrypted_tunnel_token=NULL, updated_at=excluded.updated_at`)
      .run(accountId, zoneId, zoneName, input.tunnelName, existing?.tunnelSuffix ?? randomUUID(), this.vault.encrypt({ token: input.apiToken ?? existing!.apiToken }), now);
    if (existing?.tunnelId && existing.tunnelToken) this.saveCloudflareTunnel(existing.tunnelId, existing.tunnelToken);
    this.audit("owner", "cloudflare.network.configured", null, zoneName);
    return this.cloudflareNetwork()!;
  }
  cloudflareCredentials(): (CloudflareNetwork & { apiToken: string; tunnelToken: string | null; provisioning: boolean; tunnelSuffix: string | null }) | null {
    const row = this.db.prepare("SELECT account_id, zone_id, zone_name, tunnel_name, tunnel_suffix, tunnel_id, provisioning, encrypted_api_token, encrypted_tunnel_token, updated_at FROM cloudflare_network WHERE id = 1").get() as Record<string, unknown> | undefined;
    if (!row) return null;
    const api = this.vault.decrypt<{ token: string }>(String(row.encrypted_api_token));
    const tunnel = row.encrypted_tunnel_token === null ? null : this.vault.decrypt<{ token: string }>(String(row.encrypted_tunnel_token)).token;
    if (typeof api.token !== "string" || !api.token) throw new Error("Cloudflare API token is unavailable");
    const tunnelSuffix = row.tunnel_suffix === null ? null : String(row.tunnel_suffix);
    if (tunnelSuffix !== null && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(tunnelSuffix)) throw new Error("Cloudflare Tunnel suffix is invalid");
    return { accountId: String(row.account_id), zoneId: String(row.zone_id), zoneName: String(row.zone_name), tunnelName: String(row.tunnel_name), tunnelId: row.tunnel_id === null ? null : String(row.tunnel_id), updatedAt: Number(row.updated_at), apiToken: api.token, tunnelToken: tunnel, provisioning: Number(row.provisioning) === 1, tunnelSuffix };
  }
  ensureCloudflareTunnelSuffix(expected: Pick<CloudflareNetwork, "accountId" | "zoneId" | "zoneName" | "tunnelName">): string {
    const suffix = randomUUID();
    const changed = this.db.prepare("UPDATE cloudflare_network SET tunnel_suffix=?, updated_at=? WHERE id=1 AND tunnel_suffix IS NULL AND account_id=? AND zone_id=? AND zone_name=? AND tunnel_name=?").run(suffix, Date.now(), expected.accountId, expected.zoneId, expected.zoneName, expected.tunnelName);
    if (changed.changes === 1) return suffix;
    const row = this.db.prepare("SELECT tunnel_suffix FROM cloudflare_network WHERE id=1 AND account_id=? AND zone_id=? AND zone_name=? AND tunnel_name=?").get(expected.accountId, expected.zoneId, expected.zoneName, expected.tunnelName) as { tunnel_suffix: unknown } | undefined;
    if (typeof row?.tunnel_suffix === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(row.tunnel_suffix)) return row.tunnel_suffix;
    throw new Error("Cloudflare settings changed while the Tunnel was provisioning");
  }
  beginCloudflareTunnelProvision(expected: Pick<CloudflareNetwork, "accountId" | "zoneId" | "zoneName" | "tunnelName">): void {
    const changed = this.db.prepare("UPDATE cloudflare_network SET provisioning=1, updated_at=? WHERE id=1 AND tunnel_id IS NULL AND provisioning=0 AND account_id=? AND zone_id=? AND zone_name=? AND tunnel_name=?").run(Date.now(), expected.accountId, expected.zoneId, expected.zoneName, expected.tunnelName);
    if (changed.changes !== 1) throw new Error("Cloudflare Tunnel provisioning is already in progress or settings changed");
  }
  clearCloudflareTunnelProvision(expected: Pick<CloudflareNetwork, "accountId" | "zoneId" | "zoneName" | "tunnelName">): void {
    this.db.prepare("UPDATE cloudflare_network SET provisioning=0, updated_at=? WHERE id=1 AND tunnel_id IS NULL AND account_id=? AND zone_id=? AND zone_name=? AND tunnel_name=?").run(Date.now(), expected.accountId, expected.zoneId, expected.zoneName, expected.tunnelName);
  }
  saveCloudflareTunnel(tunnelId: string, tunnelToken: string, expected?: Pick<CloudflareNetwork, "accountId" | "zoneId" | "zoneName" | "tunnelName">): void {
    if (!/^[a-f0-9-]{36}$/i.test(tunnelId) || !tunnelToken || tunnelToken.length > 4096) throw new Error("Cloudflare tunnel response is invalid");
    const changed = expected
      ? this.db.prepare("UPDATE cloudflare_network SET tunnel_id=?, encrypted_tunnel_token=?, provisioning=0, updated_at=? WHERE id=1 AND account_id=? AND zone_id=? AND zone_name=? AND tunnel_name=?").run(tunnelId, this.vault.encrypt({ token: tunnelToken }), Date.now(), expected.accountId, expected.zoneId, expected.zoneName, expected.tunnelName)
      : this.db.prepare("UPDATE cloudflare_network SET tunnel_id=?, encrypted_tunnel_token=?, provisioning=0, updated_at=? WHERE id=1").run(tunnelId, this.vault.encrypt({ token: tunnelToken }), Date.now());
    if (changed.changes !== 1) throw new Error(expected ? "Cloudflare settings changed while the Tunnel was provisioning" : "Cloudflare network is not configured");
  }
  saveCloudflareTunnelId(tunnelId: string, expected?: Pick<CloudflareNetwork, "accountId" | "zoneId" | "zoneName" | "tunnelName">): void {
    if (!/^[a-f0-9-]{36}$/i.test(tunnelId)) throw new Error("Cloudflare tunnel response is invalid");
    const changed = expected
      ? this.db.prepare("UPDATE cloudflare_network SET tunnel_id=?, provisioning=0, updated_at=? WHERE id=1 AND account_id=? AND zone_id=? AND zone_name=? AND tunnel_name=?").run(tunnelId, Date.now(), expected.accountId, expected.zoneId, expected.zoneName, expected.tunnelName)
      : this.db.prepare("UPDATE cloudflare_network SET tunnel_id=?, provisioning=0, updated_at=? WHERE id=1").run(tunnelId, Date.now());
    if (changed.changes !== 1) throw new Error(expected ? "Cloudflare settings changed while the Tunnel was provisioning" : "Cloudflare network is not configured");
  }
  cloudflareDnsRecords(): Array<{ hostname: string; recordId: string; serviceId: string }> { return (this.db.prepare("SELECT hostname, record_id, service_id FROM cloudflare_dns_records").all() as Array<Record<string, unknown>>).map((row) => ({ hostname: String(row.hostname), recordId: String(row.record_id), serviceId: String(row.service_id) })); }
  saveCloudflareDnsRecord(hostname: string, recordId: string, serviceId: string): void { this.db.prepare("INSERT INTO cloudflare_dns_records(hostname, record_id, service_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(hostname) DO UPDATE SET record_id=excluded.record_id, service_id=excluded.service_id, updated_at=excluded.updated_at").run(hostname, recordId, serviceId, Date.now()); }
  removeCloudflareDnsRecord(hostname: string): void { this.db.prepare("DELETE FROM cloudflare_dns_records WHERE hostname=?").run(hostname); }
  cloudflareRoutes(): Array<{ hostname: string; serviceId: string }> { return (this.db.prepare(`SELECT s.id, r.spec_json FROM services s JOIN revisions r ON r.id=s.revision_id WHERE s.desired='running' AND s.state='running' AND s.applied_revision_id=s.revision_id`).all() as Array<{ id: string; spec_json: string }>).flatMap((row) => { const spec = parseSpec(row.spec_json); return spec.kind === "web" && spec.exposure?.kind === "cloudflare" ? spec.domains.map((hostname) => ({ hostname, serviceId: row.id })) : []; }); }
  hasCloudflareDesiredService(): boolean { return (this.db.prepare(`SELECT r.spec_json FROM services s JOIN revisions r ON r.id=s.revision_id WHERE s.desired='running'`).all() as Array<{ spec_json: string }>).some((row) => parseSpec(row.spec_json).exposure?.kind === "cloudflare"); }

  /**
   * A GitHub App source stays marked after its connection is removed. This
   * prevents a private-App deployment from silently falling back to Docker's
   * unauthenticated remote-Git build path.
   */
  markGitHubAppSource(serviceId: string, repository: string): void {
    if (
      !/^[0-9a-f-]{36}$/i.test(serviceId) ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)
    ) {
      throw new Error("GitHub App source is invalid");
    }
    const service = this.db.prepare("SELECT 1 FROM services WHERE id = ?").get(
      serviceId,
    );
    if (!service) throw new Error("Service not found");
    this.db.prepare(
      `INSERT INTO github_app_sources(service_id, repository) VALUES (?, ?)
      ON CONFLICT(service_id) DO UPDATE SET repository = excluded.repository`,
    ).run(serviceId, repository);
  }

  requiresGitHubAppSource(serviceId: string): boolean {
    if (!/^[0-9a-f-]{36}$/i.test(serviceId)) return false;
    return Boolean(
      this.db.prepare("SELECT 1 FROM github_app_sources WHERE service_id = ?")
        .get(serviceId),
    );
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

  adminDomain(): string | null {
    return this.getSetting("admin_domain");
  }

  completeSetup(passwordHash: string, adminDomain?: string, credential?: { ownerId: string; save: () => void }): string {
    if (this.initialized()) throw new Error("Knotplane is already initialized");
    const id = credential?.ownerId ?? randomUUID();
    const now = Date.now();
    this.db.exec("SAVEPOINT knotplane_store_mutation");
    try {
      this.db
        .prepare(
          "INSERT INTO users(id, password_hash, created_at) VALUES (?, ?, ?)",
        )
        .run(id, passwordHash, now);
      credential?.save();
      if (adminDomain) this.setting("admin_domain", adminDomain);
      this.setting("initialized", "true");
      this.audit("owner", "setup.completed", id, null);
      this.db.exec("RELEASE SAVEPOINT knotplane_store_mutation");
    } catch (error) {
      this.db.exec(
        "ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation",
      );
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
    const user = this.db.prepare("SELECT 1 FROM users WHERE id = ?").get(
      userId,
    );
    if (!user) throw new Error("User not found");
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
    return this.sessionPrincipal(id) !== null;
  }
  sessionPrincipal(id: string | undefined): SessionPrincipal | null {
    if (!id) return null;
    const now = Date.now();
    this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    const row = this.db.prepare(
      `SELECT u.id, u.email, u.display_name, u.created_at
      FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.id = ? AND s.expires_at > ? AND s.revoked_at IS NULL`,
    ).get(id, now) as Record<string, unknown> | undefined;
    if (!row) return null;
    const owner = this.owner();
    return {
      userId: String(row.id),
      email: typeof row.email === "string" ? row.email : null,
      displayName: typeof row.display_name === "string"
        ? row.display_name
        : null,
      owner: owner?.id === row.id,
    };
  }
  removeSession(id: string | undefined): void {
    if (id) {
      this.db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?").run(
        Date.now(),
        id,
      );
    }
  }

  createInvitation(input: {
    email: string;
    role: TeamRole;
    projectId?: string | null;
    environmentId?: string | null;
    expiresAt?: number;
  }): { invitation: TeamInvitation; token: string } {
    const email = input.email.trim().toLowerCase();
    if (!emailPattern.test(email) || email.length > 254) {
      throw new Error("A valid invitation email is required");
    }
    if (!teamRoles.has(input.role)) {
      throw new Error("Invitation role is invalid");
    }
    const projectId = input.projectId ?? null;
    const environmentId = input.environmentId ?? null;
    if (!projectId && !environmentId) {
      throw new Error(
        "An invitation must be scoped to a project or environment",
      );
    }
    let resolvedProjectId = projectId;
    if (environmentId) {
      const environment = this.environment(environmentId);
      if (!environment) throw new Error("Invitation environment was not found");
      if (projectId && projectId !== environment.projectId) {
        throw new Error("Invitation scope does not match the environment");
      }
      resolvedProjectId = environment.projectId;
    }
    if (
      !resolvedProjectId ||
      !this.db.prepare("SELECT 1 FROM projects WHERE id = ?").get(
        resolvedProjectId,
      )
    ) {
      throw new Error("Invitation project was not found");
    }
    const now = Date.now();
    const expiresAt = input.expiresAt ?? now + 7 * 24 * 60 * 60 * 1000;
    if (
      !Number.isInteger(expiresAt) || expiresAt <= now ||
      expiresAt > now + 30 * 24 * 60 * 60 * 1000
    ) {
      throw new Error("Invitation expiry must be within 30 days");
    }
    const id = randomUUID();
    const token = `kp_inv_${randomBytes(32).toString("base64url")}`;
    this.db.prepare(
      `INSERT INTO team_invitations(id, token_hash, email, role, project_id, environment_id, expires_at, accepted_at, revoked_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
    ).run(
      id,
      invitationTokenHash(token),
      email,
      input.role,
      resolvedProjectId,
      environmentId,
      expiresAt,
      now,
    );
    this.audit(
      "owner",
      "team.invitation_created",
      id,
      `${input.role}:${resolvedProjectId}`,
    );
    return { invitation: this.invitation(id)!, token };
  }

  invitation(id: string): TeamInvitation | null {
    const row = this.db.prepare(
      `SELECT id, email, role, project_id, environment_id, expires_at, accepted_at, revoked_at, created_at
      FROM team_invitations WHERE id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    return row ? this.mapInvitation(row) : null;
  }
  activeInvitation(token: string): TeamInvitation | null {
    if (!/^kp_inv_[A-Za-z0-9_-]{32,}$/.test(token)) return null;
    const row = this.db.prepare(
      `SELECT id, email, role, project_id, environment_id, expires_at, accepted_at, revoked_at, created_at
      FROM team_invitations WHERE token_hash = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
    )
      .get(invitationTokenHash(token), Date.now()) as
        | Record<string, unknown>
        | undefined;
    return row ? this.mapInvitation(row) : null;
  }
  teamUserExists(email: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM users WHERE lower(email) = lower(?)").get(
        email,
      ),
    );
  }
  invitations(): TeamInvitation[] {
    return (this.db.prepare(
      `SELECT id, email, role, project_id, environment_id, expires_at, accepted_at, revoked_at, created_at
      FROM team_invitations ORDER BY created_at DESC`,
    ).all() as Record<string, unknown>[]).map((row) => this.mapInvitation(row));
  }
  revokeInvitation(id: string): boolean {
    const result = this.db.prepare(
      "UPDATE team_invitations SET revoked_at = ? WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL",
    ).run(Date.now(), id);
    if (Number(result.changes) > 0) {
      this.audit("owner", "team.invitation_revoked", id, null);
    }
    return Number(result.changes) > 0;
  }
  redeemInvitation(
    token: string,
    passwordHash: string,
    displayName?: string,
    verifiedExistingUserId?: string,
  ): { user: SessionPrincipal; invitation: TeamInvitation } {
    if (!/^kp_inv_[A-Za-z0-9_-]{32,}$/.test(token)) {
      throw new Error("Invitation is invalid or expired");
    }
    const invitation = this.activeInvitation(token);
    if (!invitation) throw new Error("Invitation is invalid or expired");
    const name = typeof displayName === "string" ? displayName.trim() : "";
    if (name && !displayNamePattern.test(name)) {
      throw new Error("Display name is invalid");
    }
    const now = Date.now();
    this.db.exec("SAVEPOINT knotplane_team_redeem");
    try {
      let user = this.db.prepare(
        "SELECT id, email, display_name FROM users WHERE lower(email) = lower(?)",
      ).get(invitation.email) as Record<string, unknown> | undefined;
      if (user && verifiedExistingUserId !== String(user.id)) {
        throw new Error("Existing member authentication is required");
      }
      if (!user) {
        const id = randomUUID();
        this.db.prepare(
          "INSERT INTO users(id, password_hash, email, display_name, created_at) VALUES (?, ?, ?, ?, ?)",
        )
          .run(id, passwordHash, invitation.email, name || null, now);
        user = { id, email: invitation.email, display_name: name || null };
      }
      const userId = String(user.id);
      const existing = this.db.prepare(
        `SELECT id FROM team_memberships WHERE user_id = ? AND project_id = ? AND environment_id IS ?`,
      )
        .get(userId, invitation.projectId, invitation.environmentId) as {
          id: string;
        } | undefined;
      if (existing) {
        this.db.prepare("UPDATE team_memberships SET role = ? WHERE id = ?")
          .run(invitation.role, existing.id);
      } else {this.db.prepare(
          `INSERT INTO team_memberships(id, user_id, project_id, environment_id, role, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        )
          .run(
            randomUUID(),
            userId,
            invitation.projectId,
            invitation.environmentId,
            invitation.role,
            now,
          );}
      this.db.prepare(
        "UPDATE team_invitations SET accepted_at = ? WHERE id = ? AND accepted_at IS NULL",
      ).run(now, invitation.id);
      this.audit(
        userId,
        "team.invitation_redeemed",
        invitation.id,
        invitation.role,
      );
      this.db.exec("RELEASE SAVEPOINT knotplane_team_redeem");
      return {
        user: {
          userId,
          email: String(user.email),
          displayName: typeof user.display_name === "string"
            ? user.display_name
            : null,
          owner: false,
        },
        invitation: this.invitation(invitation.id)!,
      };
    } catch (failure) {
      this.db.exec(
        "ROLLBACK TO SAVEPOINT knotplane_team_redeem; RELEASE SAVEPOINT knotplane_team_redeem",
      );
      throw failure;
    }
  }
  authenticateTeam(
    email: string,
    verify: (storedHash: string) => Promise<boolean>,
  ): Promise<SessionPrincipal | null> {
    const normalized = email.trim().toLowerCase();
    if (!emailPattern.test(normalized)) return Promise.resolve(null);
    const row = this.db.prepare(
      "SELECT id, password_hash, email, display_name FROM users WHERE lower(email) = lower(?)",
    ).get(normalized) as Record<string, unknown> | undefined;
    if (!row) return Promise.resolve(null);
    return verify(String(row.password_hash)).then((valid) =>
      valid
        ? {
          userId: String(row.id),
          email: String(row.email),
          displayName: typeof row.display_name === "string"
            ? row.display_name
            : null,
          owner: this.owner()?.id === row.id,
        }
        : null
    );
  }
  memberships(): TeamMember[] {
    const rows = this.db.prepare(
      `SELECT u.id, u.email, u.display_name, m.role, m.project_id, m.environment_id, m.created_at
      FROM team_memberships m JOIN users u ON u.id = m.user_id ORDER BY u.email, m.created_at`,
    ).all() as Record<string, unknown>[];
    const owner = this.owner();
    const ownerMember: TeamMember[] = owner
      ? [{
        id: owner.id,
        email: null,
        displayName: null,
        role: "owner",
        projectId: null,
        environmentId: null,
        createdAt: 0,
      }]
      : [];
    return [
      ...ownerMember,
      ...rows.map((row) => ({
        id: String(row.id),
        email: typeof row.email === "string" ? row.email : null,
        displayName: typeof row.display_name === "string"
          ? row.display_name
          : null,
        role: row.role as TeamRole,
        projectId: row.project_id as string | null,
        environmentId: row.environment_id as string | null,
        createdAt: Number(row.created_at),
      })),
    ];
  }
  revokeMembership(
    userId: string,
    projectId: string,
    environmentId: string | null,
  ): boolean {
    const result = this.db.prepare(
      "DELETE FROM team_memberships WHERE user_id = ? AND project_id = ? AND environment_id IS ?",
    ).run(userId, projectId, environmentId);
    if (Number(result.changes) > 0) {
      this.db.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ?")
        .run(Date.now(), userId);
      this.audit("owner", "team.membership_revoked", userId, projectId);
    }
    return Number(result.changes) > 0;
  }
  canAccess(
    principal: SessionPrincipal,
    minimum: TeamRole | "owner",
    projectId: string,
    environmentId?: string | null,
  ): boolean {
    if (principal.owner) return true;
    if (
      !projectId ||
      (environmentId &&
        this.environment(environmentId)?.projectId !== projectId)
    ) return false;
    const rows = this.db.prepare(
      `SELECT role FROM team_memberships WHERE user_id = ? AND project_id = ? AND (environment_id IS NULL OR environment_id = ?)`,
    )
      .all(principal.userId, projectId, environmentId ?? null) as Array<
        { role: TeamRole }
      >;
    return rows.some((row) => roleRank[row.role] >= roleRank[minimum]);
  }
  canAccessEnvironment(
    principal: SessionPrincipal,
    minimum: TeamRole | "owner",
    environmentId: string,
  ): boolean {
    const environment = this.environment(environmentId);
    return Boolean(
      environment &&
        this.canAccess(
          principal,
          minimum,
          environment.projectId,
          environment.id,
        ),
    );
  }
  visibleEnvironmentIds(principal: SessionPrincipal): Set<string> {
    if (principal.owner) {
      return new Set(
        this.state().environments.map((environment) => environment.id),
      );
    }
    const rows = this.db.prepare(
      `SELECT DISTINCT e.id FROM environments e JOIN team_memberships m ON m.user_id = ?
      WHERE m.project_id = e.project_id AND (m.environment_id IS NULL OR m.environment_id = e.id)`,
    ).all(principal.userId) as Array<{ id: string }>;
    return new Set(rows.map((row) => row.id));
  }
  visibleProjectIds(principal: SessionPrincipal): Set<string> {
    if (principal.owner) {
      return new Set(this.state().projects.map((project) => project.id));
    }
    const rows = this.db.prepare(
      "SELECT DISTINCT project_id FROM team_memberships WHERE user_id = ?",
    ).all(principal.userId) as Array<{ project_id: string }>;
    return new Set(rows.map((row) => row.project_id));
  }
  serviceEnvironmentId(id: string): string | null {
    const row = this.db.prepare(
      "SELECT environment_id FROM services WHERE id = ?",
    ).get(id) as { environment_id: string } | undefined;
    return row?.environment_id ?? null;
  }
  auditEvent(
    actor: string,
    action: string,
    targetId: string | null,
    detail: string | null,
  ): void {
    this.audit(actor, action, targetId, detail);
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
    options: {
      protected?: boolean;
      sourceEnvironmentId?: string;
      expiresAt?: number;
    } = {},
  ): EnvironmentSummary {
    const exists = this.db
      .prepare("SELECT 1 FROM projects WHERE id = ?")
      .get(projectId);
    if (!exists) throw new Error("Project not found");
    if (options.sourceEnvironmentId) {
      const source = this.environment(options.sourceEnvironmentId);
      if (!source || source.projectId !== projectId || source.closedAt) {
        throw new Error("Preview source environment was not found");
      }
    }
    const item: EnvironmentSummary = {
      id: randomUUID(),
      projectId,
      name,
      protected: options.protected === true ||
        /^(production|prod)$/i.test(name.trim()),
      preview: Boolean(options.sourceEnvironmentId),
      sourceEnvironmentId: options.sourceEnvironmentId ?? null,
      expiresAt: options.expiresAt ?? null,
      closedAt: null,
    };
    this.db
      .prepare(
        "INSERT INTO environments(id, project_id, name, protected, source_environment_id, expires_at, closed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)",
      )
      .run(
        item.id,
        item.projectId,
        item.name,
        item.protected ? 1 : 0,
        item.sourceEnvironmentId,
        item.expiresAt,
        Date.now(),
      );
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
    if (!environment.preview) {
      throw new Error("Only preview environments can be closed");
    }
    if (environment.closedAt) return;
    this.db.prepare("UPDATE environments SET closed_at = ? WHERE id = ?").run(
      Date.now(),
      id,
    );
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
    const serviceId = randomUUID();
    let normalizedSpec = normalizePreDeploy(spec);
    if (normalizedSpec.kind === "web" && normalizedSpec.exposure?.kind === "cloudflare" && normalizedSpec.domains.length === 0) {
      const network = this.cloudflareNetwork();
      if (!network) throw new Error("Cloudflare networking must be configured before automatic domains can be assigned");
      const label = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "service";
      normalizedSpec = { ...normalizedSpec, domains: [`${label}-${serviceId.slice(0, 8)}.${network.zoneName}`] };
    }
    const replay = this.operationForAnyKey(idempotencyKey);
    if (replay) return replay;
    const environment = this.db
      .prepare("SELECT 1 FROM environments WHERE id = ?")
      .get(environmentId);
    if (!environment) throw new Error("Environment not found");
    this.validateLinks(environmentId, name, normalizedSpec, plannedLinkTargets);
    this.validateRpcConfiguration(
      environmentId,
      name,
      normalizedSpec,
      plannedRpcDeclarations,
    );
    this.ensureDomainsAvailable(normalizedSpec.domains, null);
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
        .run(
          revisionId,
          serviceId,
          JSON.stringify(publicSpec(normalizedSpec)),
          now,
        );
      const effectiveVariables = this.sharedVariables.resolve(
        environmentId,
        normalizedSpec.variables,
      );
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
      this.audit(
        "owner",
        "service.created",
        serviceId,
        normalizedSpec.source.kind,
      );
      this.db.exec("RELEASE SAVEPOINT knotplane_store_mutation");
    } catch (error) {
      this.db.exec(
        "ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation",
      );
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
      this.db.exec(
        "ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation",
      );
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
    if (
      service.desired !== "running" || service.state !== "running" ||
      !service.containerId
    ) {
      throw new Error(
        "Only a running service with an active container can be restarted",
      );
    }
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
      this.db.exec(
        "ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation",
      );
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
    this.validateLinks(
      current.environmentId,
      current.name,
      deploymentSpec,
      plannedLinkTargets,
    );
    this.validateRpcConfiguration(
      current.environmentId,
      current.name,
      deploymentSpec,
      plannedRpcDeclarations,
      current.id,
    );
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
        .run(
          revisionId,
          serviceId,
          JSON.stringify(publicSpec(deploymentSpec)),
          now,
        );
      // Revision configuration is immutable and encrypted. Reading it directly
      // preserves declared interpolation expressions without requiring a bound
      // resource to be running during a plan or redeploy.
      const previousVariables = preserveVariables
        ? this.resources.revisionVariables(current.revisionId)
        : null;
      const previousMetadata = preserveBindings
        ? this.resources.runtimeMetadata(current.revisionId)
        : null;
      const declaredVariables = preserveVariables
        ? (previousVariables ?? {})
        : deploymentSpec.variables;
      const effectiveVariables = this.sharedVariables.resolve(
        current.environmentId,
        declaredVariables,
      );
      this.validateEffectiveRuntimeAliases(effectiveVariables, deploymentSpec);
      this.resources.saveRevisionRuntime(
        revisionId,
        current.environmentId,
        declaredVariables,
        preserveBindings
          ? (previousMetadata?.bindings ?? {})
          : deploymentSpec.bindings,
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
      this.db.exec(
        "ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation",
      );
      throw error;
    }
    return { serviceId, operationId };
  }
  /** Explicitly applies the public application-auth configuration to a service.
   * The value is an identifier only. Credentials and end-user sessions are never
   * added to the service environment. */
  applyAppAuthBinding(
    serviceId: string,
    appId: string,
    apiOrigin: string,
  ): { serviceId: string; operationId: string } {
    if (!/^[0-9a-f-]{36}$/i.test(appId)) throw new Error("Application authentication ID is invalid");
    let publicOrigin: string;
    try {
      const parsed = new URL(apiOrigin);
      if (parsed.origin !== apiOrigin || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) throw new Error();
      publicOrigin = parsed.origin;
    } catch { throw new Error("Application authentication API origin is invalid"); }
    const current = this.serviceWithSpec(serviceId);
    if (!current) throw new Error("Service not found");
    const declared = this.resources.revisionVariables(current.revisionId);
    const configured = declared.KNOTPLANE_APP_AUTH_ID;
    if (configured && configured !== appId) {
      throw new Error("Service is already linked to another application authentication configuration");
    }
    return this.deploy(
      serviceId,
      { ...current.spec, variables: { ...declared, KNOTPLANE_APP_AUTH_ID: appId, KNOTPLANE_APP_AUTH_API_ORIGIN: publicOrigin } },
      `app-auth-binding:${appId}:${current.revisionId}`,
    );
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
    this.validateRpcConfiguration(
      current.environmentId,
      current.name,
      spec,
      [],
      current.id,
    );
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
      this.db.exec(
        "ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation",
      );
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
  setOperationDependencies(
    operationId: string,
    dependencies: readonly string[],
  ): void {
    const unique = [...new Set(dependencies)].filter((id) =>
      id !== operationId
    );
    if (unique.length !== dependencies.length) {
      throw new Error("Operation dependency is invalid");
    }
    if (
      !this.getOperation(operationId) ||
      unique.some((id) => !this.getOperation(id))
    ) throw new Error("Operation dependency is unavailable");
    for (const dependency of unique) {
      this.db.prepare(
        "INSERT OR IGNORE INTO operation_dependencies(operation_id, depends_on_operation_id) VALUES (?, ?)",
      ).run(operationId, dependency);
    }
  }
  activateOperations(operationIds: readonly string[]): void {
    const now = Date.now();
    for (const id of new Set(operationIds)) {
      this.db.prepare(
        "UPDATE operations SET state = 'queued', updated_at = ? WHERE id = ? AND state = 'blocked'",
      ).run(now, id);
    }
  }
  operationDependencyFailed(operationId: string): boolean {
    return Boolean(
      this.db.prepare(`
      SELECT 1 FROM operation_dependencies d JOIN operations prerequisite ON prerequisite.id = d.depends_on_operation_id
      WHERE d.operation_id = ? AND prerequisite.state IN ('failed', 'cancelled') LIMIT 1
    `).get(operationId),
    );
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
    outcome: {
      containerId: string | null;
      state: "running" | "stopped";
      privateAlias?: boolean;
    },
  ): void {
    const now = Date.now();
    const service = this.serviceForOperation(operation);
    const hasPrivateAlias = outcome.privateAlias === true &&
      outcome.state === "running" &&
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
      this.db.exec(
        "ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation",
      );
      throw error;
    }
  }
  recordDeploymentDiagnostic(operation: OperationRow, diagnostic: DeployDiagnostic): void {
    const now = Date.now();
    this.db.exec("SAVEPOINT knotplane_diagnostic");
    try {
      this.db.prepare("DELETE FROM operation_diagnostics WHERE created_at <= ?").run(now - deployDiagnosticTtlMs);
      this.db.prepare(
        "INSERT OR IGNORE INTO operation_diagnostics (operation_id, attempt, ciphertext, created_at) VALUES (?, ?, ?, ?)",
      ).run(operation.id, operation.attempts + 1, this.vault.encrypt(diagnostic), now);
      this.db.prepare(
        "DELETE FROM operation_diagnostics WHERE rowid IN (SELECT rowid FROM operation_diagnostics ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)",
      ).run(deployDiagnosticRowLimit);
      this.db.exec("RELEASE SAVEPOINT knotplane_diagnostic");
    } catch (failure) {
      this.db.exec("ROLLBACK TO SAVEPOINT knotplane_diagnostic; RELEASE SAVEPOINT knotplane_diagnostic");
      throw failure;
    }
  }

  deploymentDiagnostics(operationId: string): Array<DeployDiagnostic & { attempt: number; createdAt: number }> {
    const rows = this.db.prepare(
      "SELECT attempt, ciphertext, created_at FROM operation_diagnostics WHERE operation_id = ? AND created_at > ? ORDER BY attempt",
    ).all(operationId, Date.now() - deployDiagnosticTtlMs) as Array<{ attempt: number; ciphertext: string; created_at: number }>;
    return rows.map((row) => ({
      ...this.vault.decrypt<DeployDiagnostic>(row.ciphertext),
      attempt: row.attempt,
      createdAt: row.created_at,
    }));
  }

  recentDeploymentDiagnostics(serviceId: string): Array<DeployDiagnostic & { operationId: string; revisionId: string; attempt: number; createdAt: number }> {
    const rows = this.db.prepare(
      `SELECT d.operation_id, o.revision_id, d.attempt, d.ciphertext, d.created_at
       FROM operation_diagnostics d JOIN operations o ON o.id = d.operation_id
       WHERE o.service_id = ? AND d.created_at > ? ORDER BY d.created_at DESC, d.rowid DESC LIMIT 10`,
    ).all(serviceId, Date.now() - deployDiagnosticTtlMs) as Array<{
      operation_id: string; revision_id: string; attempt: number; ciphertext: string; created_at: number;
    }>;
    return rows.map((row) => ({
      ...this.vault.decrypt<DeployDiagnostic>(row.ciphertext),
      operationId: row.operation_id,
      revisionId: row.revision_id,
      attempt: row.attempt,
      createdAt: row.created_at,
    }));
  }

  failOperation(operation: OperationRow, error: string): void {
    const now = Date.now();
    const attempts = operation.attempts + 1;
    // A pre-deploy command can have externally visible effects. The agent
    // records its terminal outcome for this revision, so an automatic retry
    // would only repeat an ambiguous failure. A new explicit revision is the
    // recovery path.
    const preDeployFailed = error === "Pre-deploy did not complete safely";
    const retry = operation.kind !== "restart" && !preDeployFailed &&
      attempts < 3;
    const nextAttempt = now +
      Math.min(30_000, 1_000 * 2 ** Math.max(0, attempts - 1));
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
        ).get(operation.serviceId) as {
          applied_revision_id: string | null;
          container_id: string | null;
          spec_json: string | null;
        } | undefined
        : undefined;
      if (
        prior?.applied_revision_id && prior.container_id &&
        prior.applied_revision_id !== operation.revisionId && prior.spec_json
      ) {
        const applied = parseSpec(prior.spec_json);
        // The pre-deploy agent has not created or switched the candidate
        // container yet. Return the record to the last known serving revision
        // without scheduling a rollback or touching its route.
        this.db.prepare(
          "UPDATE services SET image = ?, desired = 'running', state = 'running', revision_id = ?, last_error = ?, updated_at = ? WHERE id = ? AND revision_id = ?",
        ).run(
          sourceImage(applied),
          prior.applied_revision_id,
          error,
          now,
          operation.serviceId,
          operation.revisionId,
        );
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
      this.db.exec(
        "ROLLBACK TO SAVEPOINT knotplane_store_mutation; RELEASE SAVEPOINT knotplane_store_mutation",
      );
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
    return {
      ...environment,
      ...this.linkRuntime(service),
      ...rpcEnvironment(this, service),
    };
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
        this.resources.redactionValues(revisionId, row.environment_id)
      )
      .concat(rpcSecrets(this, serviceId))
      .sort((left, right) => right.length - left.length);
  }
  redactSecretsForService(serviceId: string, value: string): string {
    let redacted = value;
    for (const secret of this.sensitiveValuesFor(serviceId)) {
      redacted = redacted.split(secret).join("[REDACTED]");
    }
    return redacted;
  }
  deferOperation(operation: OperationRow, message: string, delayMs = 1_000): void {
    const now = Date.now();
    const error = this.redactSecretsForService(
      operation.serviceId,
      message,
    ).slice(0, 800);
    this.db
      .prepare(
        "UPDATE operations SET state = 'queued', error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ? AND state = 'queued'",
      )
      .run(error, now + delayMs, now, operation.id);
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
      ).run(
        "Manual restart was interrupted and was not retried",
        Date.now(),
        operation.id,
      );
      this.audit(
        "system",
        "service.restart_interrupted",
        operation.service_id,
        operation.id,
      );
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
    for (const service of services) {
      if (!activeIds.has(service.id)) this.setDesiredRecovered(service.id);
    }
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
      .prepare(
        "SELECT id, project_id, name, protected, source_environment_id, expires_at, closed_at FROM environments ORDER BY name",
      )
      .all() as Array<Record<string, unknown>>).map((item) =>
        this.mapEnvironment(item)
      );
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
        this.mapService(row, (row.operation_id as string | null) ?? null)
      ),
      activityEvents: activityRows.map((row) => ({
        id: String(row.id),
        environmentId: String(row.environment_id),
        serviceId: String(row.service_id),
        name: String(row.name),
        kind: row.kind as "reconcile" | "restart" | "rollback",
        desired: row.desired as "running" | "stopped",
        state: row.state as
          | "succeeded"
          | "failed"
          | "cancelled"
          | "queued"
          | "running",
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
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
      ...(spec.exposure ? { exposure: spec.exposure } : {}),
      git: spec.source.kind === "git"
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
      ...(spec.command ? { command: [...spec.command] } : {}),
      ...(spec.rpc ? { rpc: spec.rpc } : {}),
      rpcBindings: spec.rpcBindings ?? {},
      volumes: spec.volumes ?? [],
      limits: spec.limits,
      variableNames: runtime.variableNames,
    };
  }
  private mapEnvironment(row: Record<string, unknown>): EnvironmentSummary {
    const sourceEnvironmentId = row.source_environment_id as string | null;
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      protected: Number(row.protected) === 1 ||
        /^(production|prod)$/i.test(String(row.name).trim()),
      preview: Boolean(sourceEnvironmentId),
      sourceEnvironmentId,
      expiresAt: row.expires_at === null || row.expires_at === undefined
        ? null
        : Number(row.expires_at),
      closedAt: row.closed_at === null || row.closed_at === undefined
        ? null
        : Number(row.closed_at),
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
    if (Object.keys(links).length > 100) {
      throw new Error("Too many service links");
    }
    for (const [alias, targetName] of Object.entries(links)) {
      if (
        !runtimeAliasPattern.test(alias) ||
        !internalServiceNamePattern.test(targetName)
      ) {
        throw new Error("A service link is invalid");
      }
      if (
        alias === "KNOTPLANE_BINDINGS" || alias in spec.variables ||
        alias in spec.bindings
      ) {
        throw new Error(
          "A service link alias conflicts with runtime configuration",
        );
      }
      if (targetName === serviceName) {
        throw new Error("A service cannot link to itself");
      }
      const target = this.db.prepare(
        `SELECT s.name, r.spec_json FROM services s JOIN revisions r ON r.id = s.revision_id
         WHERE s.environment_id = ? AND s.name = ?`,
      ).get(environmentId, targetName) as
        | { name: string; spec_json: string }
        | undefined;
      if (!target) {
        if (plannedTargets.has(targetName)) continue;
        throw new Error(
          "A service link target is unavailable in this environment",
        );
      }
      const targetSpec = parseSpec(target.spec_json);
      if (targetSpec.kind !== "web" || targetSpec.port === undefined) {
        throw new Error("A service link target must be a web service");
      }
      if (!internalServiceNamePattern.test(target.name)) {
        throw new Error(
          "A service link target name cannot be exposed privately",
        );
      }
    }
  }
  private validateRpcConfiguration(
    environmentId: string,
    serviceName: string,
    candidate: ServiceSpec,
    planned: RpcServiceDeclaration[] = [],
    existingServiceId?: string,
  ): void {
    if (
      candidate.rpc && existingServiceId &&
      this.hasScalePolicy(existingServiceId)
    ) {
      throw new Error(
        "An RPC provider cannot be added to a service with a scale policy",
      );
    }
    const prior = this.rpcDeclarations(environmentId);
    const desired = new Map(prior.map((service) => [service.name, service]));
    for (const declaration of planned) {
      desired.set(declaration.name, declaration);
    }
    desired.set(serviceName, {
      name: serviceName,
      kind: candidate.kind,
      port: candidate.port,
      rpc: candidate.rpc,
      rpcBindings: candidate.rpcBindings,
    });
    validateRpcEnvironment([...desired.values()], prior);
    const beforeBindings =
      prior.find((service) => service.name === serviceName)?.rpcBindings ?? {};
    const afterBindings = candidate.rpcBindings ?? {};
    if (
      planned.length === 0 &&
      JSON.stringify(beforeBindings) !== JSON.stringify(afterBindings)
    ) {
      const providers = new Set(
        [...Object.values(beforeBindings), ...Object.values(afterBindings)].map(
          (binding) => binding.service,
        ),
      );
      for (const provider of providers) {
        const row = this.db.prepare(
          "SELECT state FROM services WHERE environment_id = ? AND name = ?",
        ).get(environmentId, provider) as { state: ServiceState } | undefined;
        if (row?.state === "running") {
          throw new Error(
            "RPC binding changes require a Change plan while the provider is running",
          );
        }
      }
    }
  }
  private rpcDeclarations(environmentId: string): RpcServiceDeclaration[] {
    const rows = this.db.prepare(
      "SELECT s.name, r.spec_json FROM services s JOIN revisions r ON r.id = s.revision_id WHERE s.environment_id = ?",
    ).all(environmentId) as Array<{ name: string; spec_json: string }>;
    return rows.map((row) => {
      const spec = parseSpec(row.spec_json);
      return {
        name: row.name,
        kind: spec.kind,
        port: spec.port,
        rpc: spec.rpc,
        rpcBindings: spec.rpcBindings,
      };
    });
  }
  private hasScalePolicy(serviceId: string): boolean {
    try {
      return Boolean(
        this.db.prepare(
          "SELECT 1 FROM scale_policies WHERE service_id = ? LIMIT 1",
        ).get(serviceId),
      );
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
        | {
          name: string;
          state: ServiceState;
          desired: DesiredState;
          revision_id: string;
          private_alias_revision_id: string | null;
          spec_json: string;
        }
        | undefined;
      if (!target) {
        throw new Error(`Service link ${alias} is unavailable`);
      }
      const targetSpec = parseSpec(target.spec_json);
      if (
        targetSpec.kind !== "web" || targetSpec.port === undefined ||
        !internalServiceNamePattern.test(target.name)
      ) {
        throw new Error(`Service link ${alias} is unavailable`);
      }
      values[alias] =
        `http://${target.name}.knotplane.internal:${targetSpec.port}`;
    }
    return values;
  }
  private validateLinkedDependants(
    current: ServiceRow,
    replacement: ServiceSpec,
  ): void {
    if (
      current.spec.kind === replacement.kind &&
      current.spec.port === replacement.port
    ) return;
    const rows = this.db.prepare(
      `SELECT r.spec_json FROM services s JOIN revisions r ON r.id = s.revision_id
       WHERE s.environment_id = ? AND s.id <> ?`,
    ).all(current.environmentId, current.id) as Array<{ spec_json: string }>;
    if (
      rows.some((row) =>
        Object.values(parseSpec(row.spec_json).links ?? {}).includes(
          current.name,
        )
      )
    ) {
      throw new Error(
        "A linked service endpoint cannot change until dependant links are removed",
      );
    }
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
      if (occupied) {
        throw new Error(
          `Domain ${occupied} is already assigned to another service`,
        );
      }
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
      .run(
        id,
        serviceId,
        revisionId,
        desired,
        kind,
        state,
        now,
        idempotencyKey,
        now,
        now,
      );
  }
  private validateEffectiveRuntimeAliases(
    variables: Record<string, string>,
    spec: ServiceSpec,
  ): void {
    const aliases = new Set([
      ...Object.keys(spec.links ?? {}),
      ...Object.keys(spec.rpcBindings ?? {}),
    ]);
    for (const name of Object.keys(variables)) {
      if (aliases.has(name)) {
        throw new Error(
          `Shared variable collides with a runtime alias: ${name}`,
        );
      }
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
    if (!columns.some((item) => item.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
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
  private mapInvitation(row: Record<string, unknown>): TeamInvitation {
    return {
      id: String(row.id),
      email: String(row.email),
      role: row.role as TeamRole,
      projectId: row.project_id === null ? null : String(row.project_id),
      environmentId: row.environment_id === null
        ? null
        : String(row.environment_id),
      expiresAt: Number(row.expires_at),
      acceptedAt: row.accepted_at === null ? null : Number(row.accepted_at),
      revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
      createdAt: Number(row.created_at),
    };
  }
}

function invitationTokenHash(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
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
  if (!value.source && value.image) {
    return {
      source: { kind: "image", image: value.image },
      kind: "bot",
      domains: [],
      variables: {},
      bindings: {},
      limits: {},
    };
  }
  if (
    !value.source ||
    (value.source.kind !== "image" && value.source.kind !== "git")
  ) {
    throw new Error("Stored service revision is invalid");
  }
  const preDeploy = value.preDeploy === undefined
    ? undefined
    : preDeployCommand(value.preDeploy);
  if (preDeploy === null) {
    throw new Error("Stored pre-deploy command is invalid");
  }
  const kind = value.kind === "web" || value.kind === "job"
    ? value.kind
    : "bot";
  const domains = value.domains ?? [];
  const exposure = serviceExposure(value.exposure, kind, domains);
  if (exposure === null) throw new Error("Stored service exposure is invalid");
  const command = value.command === undefined
    ? undefined
    : preDeployCommand(value.command);
  if (
    command === null ||
    (kind === "job" && (!command || preDeploy !== undefined)) ||
    (kind !== "job" && command !== undefined)
  ) {
    throw new Error("Stored job command is invalid");
  }
  const port = typeof value.port === "number" ? value.port : undefined;
  const rpc = value.rpc === undefined
    ? undefined
    : rpcContract(value.rpc, kind, port);
  const configuredRpcBindings = value.rpcBindings === undefined
    ? undefined
    : rpcBindings(value.rpcBindings);
  const volumes = serviceVolumes(value.volumes);
  if (
    (value.rpc !== undefined && !rpc) ||
    (value.rpcBindings !== undefined && !configuredRpcBindings) ||
    volumes === null
  ) {
    throw new Error("Stored RPC service configuration is invalid");
  }
  const normalizedVolumes = volumes ?? [];
  return {
    source: value.source,
    kind,
    ...(port === undefined ? {} : { port }),
    domains,
    ...(exposure ? { exposure } : {}),
    variables: value.variables ?? {},
    bindings: value.bindings ?? {},
    links: value.links ?? {},
    ...(preDeploy?.length ? { preDeploy } : {}),
    ...(command?.length ? { command } : {}),
    ...(rpc ? { rpc } : {}),
    ...(configuredRpcBindings && Object.keys(configuredRpcBindings).length
      ? { rpcBindings: configuredRpcBindings }
      : {}),
    ...(normalizedVolumes.length ? { volumes: normalizedVolumes } : {}),
    limits: value.limits ?? {},
  };
}

function normalizePreDeploy(spec: ServiceSpec): ServiceSpec {
  const preDeploy = preDeployCommand(spec.preDeploy);
  if (preDeploy === null) {
    throw new Error("A valid pre-deploy command is required");
  }
  const { preDeploy: _discarded, ...withoutPreDeploy } = spec;
  return {
    ...withoutPreDeploy,
    ...(preDeploy?.length ? { preDeploy } : {}),
  };
}
