import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Hono } from "hono";
import { hashPassword, verifyPassword } from "./auth.ts";
import type { SessionPrincipal, Store, TeamRole } from "./store.ts";

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,79}$/;
const appIdPattern = /^[0-9a-f-]{36}$/i;
const sessionTtlMs = 12 * 60 * 60_000;
const resetTtlMs = 60 * 60_000;
const oauthTtlMs = 10 * 60_000;

type AppRow = {
  id: string;
  project_id: string;
  environment_id: string | null;
  service_id: string | null;
  name: string;
  allowed_origins_json: string;
  github_client_id: string | null;
  github_secret_encrypted: string | null;
  enabled: number;
  created_at: number;
  updated_at: number;
};

export type AppAuthApp = {
  id: string;
  projectId: string;
  environmentId: string | null;
  serviceId: string | null;
  name: string;
  allowedOrigins: string[];
  githubEnabled: boolean;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
};

export type AppAuthUser = {
  id: string;
  email: string;
  displayName: string | null;
  githubUserId: string | null;
  createdAt: number;
  disabledAt: number | null;
};

function digest(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function generatedToken(prefix: string): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return emailPattern.test(email) && email.length <= 254 ? email : null;
}

function origin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = new URL(value);
    const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    if (parsed.origin !== value || parsed.username || parsed.password) return null;
    return parsed.protocol === "https:" || (local && parsed.protocol === "http:")
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
}

function allowedOrigins(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) return null;
  const entries = value.map(origin);
  if (entries.some((entry) => entry === null)) return null;
  return [...new Set(entries as string[])];
}

function constantEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseOrigins(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return allowedOrigins(parsed) ?? [];
  } catch {
    return [];
  }
}

function publicApp(row: AppRow): AppAuthApp {
  return {
    id: row.id,
    projectId: row.project_id,
    environmentId: row.environment_id,
    serviceId: row.service_id,
    name: row.name,
    allowedOrigins: parseOrigins(row.allowed_origins_json),
    githubEnabled: Boolean(row.github_client_id && row.github_secret_encrypted),
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function publicUser(row: Record<string, unknown>): AppAuthUser {
  return {
    id: String(row.id),
    email: String(row.email),
    displayName: row.display_name === null ? null : String(row.display_name),
    githubUserId: row.github_user_id === null ? null : String(row.github_user_id),
    createdAt: Number(row.created_at),
    disabledAt: row.disabled_at === null ? null : Number(row.disabled_at),
  };
}

export class AppAuthError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** App-user identity store. It is intentionally isolated from Knotplane operator
 * accounts and never shares an operator session or password hash. */
export class AppAuth {
  readonly store: Store;
  private readonly fetcher: typeof fetch;
  private readonly rateLimits = new Map<string, { count: number; resetAt: number }>();
  constructor(store: Store, fetcher: typeof fetch = fetch) {
    this.store = store;
    this.fetcher = fetcher;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS app_auth_apps (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        environment_id TEXT REFERENCES environments(id) ON DELETE SET NULL,
        service_id TEXT REFERENCES services(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        allowed_origins_json TEXT NOT NULL,
        github_client_id TEXT,
        github_secret_encrypted TEXT,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS app_auth_apps_project ON app_auth_apps(project_id, environment_id);
      CREATE TABLE IF NOT EXISTS app_auth_users (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES app_auth_apps(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        password_hash TEXT,
        display_name TEXT,
        github_user_id TEXT,
        created_at INTEGER NOT NULL,
        disabled_at INTEGER,
        UNIQUE(app_id, email),
        UNIQUE(app_id, github_user_id)
      );
      CREATE INDEX IF NOT EXISTS app_auth_users_app ON app_auth_users(app_id, email);
      CREATE TABLE IF NOT EXISTS app_auth_sessions (
        token_hash TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES app_auth_apps(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES app_auth_users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS app_auth_sessions_active ON app_auth_sessions(app_id, user_id, expires_at);
      CREATE TABLE IF NOT EXISTS app_auth_resets (
        token_hash TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES app_auth_apps(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES app_auth_users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS app_auth_reset_requests (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES app_auth_apps(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES app_auth_users(id) ON DELETE CASCADE,
        requested_at INTEGER NOT NULL,
        fulfilled_at INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS app_auth_reset_requests_active
        ON app_auth_reset_requests(app_id, user_id) WHERE fulfilled_at IS NULL;
      CREATE INDEX IF NOT EXISTS app_auth_reset_requests_list
        ON app_auth_reset_requests(app_id, requested_at DESC);
      CREATE TABLE IF NOT EXISTS app_auth_oauth_states (
        state_hash TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES app_auth_apps(id) ON DELETE CASCADE,
        redirect_uri TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_auth_oauth_codes (
        code_hash TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES app_auth_apps(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES app_auth_users(id) ON DELETE CASCADE,
        redirect_uri TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
    `);
  }

  list(projectIds?: Set<string>): AppAuthApp[] {
    const rows = this.store.db.prepare("SELECT * FROM app_auth_apps ORDER BY updated_at DESC").all() as AppRow[];
    return rows.filter((row) => !projectIds || projectIds.has(row.project_id)).map(publicApp);
  }

  app(id: string): AppAuthApp | null {
    if (!appIdPattern.test(id)) return null;
    const row = this.store.db.prepare("SELECT * FROM app_auth_apps WHERE id=?").get(id) as AppRow | undefined;
    return row ? publicApp(row) : null;
  }

  create(input: {
    projectId: string;
    environmentId?: string | null;
    serviceId?: string | null;
    name: string;
    allowedOrigins: unknown;
    githubClientId?: string | null;
    githubClientSecret?: string | null;
  }): AppAuthApp {
    const origins = allowedOrigins(input.allowedOrigins);
    if (!namePattern.test(input.name) || !origins) throw new AppAuthError("Application authentication settings are invalid");
    const project = this.store.db.prepare("SELECT 1 FROM projects WHERE id=?").get(input.projectId);
    if (!project) throw new AppAuthError("Project not found", 404);
    const environmentId = input.environmentId ?? null;
    if (environmentId && !this.store.db.prepare("SELECT 1 FROM environments WHERE id=? AND project_id=?").get(environmentId, input.projectId)) throw new AppAuthError("Environment is invalid");
    const serviceId = input.serviceId ?? null;
    if (serviceId && !this.store.db.prepare("SELECT 1 FROM services s JOIN environments e ON e.id=s.environment_id WHERE s.id=? AND e.project_id=? AND s.environment_id=COALESCE(?,s.environment_id)").get(serviceId, input.projectId, environmentId)) throw new AppAuthError("Service is invalid");
    const clientId = this.githubClientId(input.githubClientId);
    const secret = this.githubSecret(input.githubClientSecret);
    if (Boolean(clientId) !== Boolean(secret)) throw new AppAuthError("GitHub OAuth needs both client ID and secret");
    const id = randomUUID();
    const now = Date.now();
    this.store.db.prepare("INSERT INTO app_auth_apps(id,project_id,environment_id,service_id,name,allowed_origins_json,github_client_id,github_secret_encrypted,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,1,?,?)")
      .run(id, input.projectId, environmentId, serviceId, input.name, JSON.stringify(origins), clientId, secret ? this.store.resources.vault.encrypt({ secret }) : null, now, now);
    return this.app(id)!;
  }

  update(id: string, input: { name?: string; allowedOrigins?: unknown; enabled?: boolean; githubClientId?: string | null; githubClientSecret?: string | null }): AppAuthApp {
    const current = this.row(id);
    const name = input.name === undefined ? current.name : input.name;
    const origins = input.allowedOrigins === undefined ? parseOrigins(current.allowed_origins_json) : allowedOrigins(input.allowedOrigins);
    if (!namePattern.test(name) || !origins) throw new AppAuthError("Application authentication settings are invalid");
    const requestedClientId = input.githubClientId === undefined ? current.github_client_id : this.githubClientId(input.githubClientId);
    const requestedSecret = input.githubClientSecret === undefined
      ? current.github_secret_encrypted
      : (this.githubSecret(input.githubClientSecret) ? this.store.resources.vault.encrypt({ secret: this.githubSecret(input.githubClientSecret)! }) : null);
    if (Boolean(requestedClientId) !== Boolean(requestedSecret)) throw new AppAuthError("GitHub OAuth needs both client ID and secret");
    this.store.db.prepare("UPDATE app_auth_apps SET name=?,allowed_origins_json=?,github_client_id=?,github_secret_encrypted=?,enabled=?,updated_at=? WHERE id=?")
      .run(name, JSON.stringify(origins), requestedClientId, requestedSecret, input.enabled === undefined ? current.enabled : input.enabled ? 1 : 0, Date.now(), id);
    return this.app(id)!;
  }

  users(appId: string): AppAuthUser[] {
    this.requireApp(appId);
    return (this.store.db.prepare("SELECT id,email,display_name,github_user_id,created_at,disabled_at FROM app_auth_users WHERE app_id=? ORDER BY created_at DESC LIMIT 500").all(appId) as Array<Record<string, unknown>>).map(publicUser);
  }

  resetRequests(appId: string): Array<{ id: string; requestedAt: number; user: AppAuthUser }> {
    this.requireApp(appId);
    return (this.store.db.prepare(`SELECT r.id AS request_id,r.requested_at,u.id,u.email,u.display_name,u.github_user_id,u.created_at,u.disabled_at
      FROM app_auth_reset_requests r JOIN app_auth_users u ON u.id=r.user_id
      WHERE r.app_id=? AND r.fulfilled_at IS NULL AND u.disabled_at IS NULL ORDER BY r.requested_at DESC LIMIT 500`).all(appId) as Array<Record<string, unknown>>)
      .map((row) => ({ id: String(row.request_id), requestedAt: Number(row.requested_at), user: publicUser(row) }));
  }

  requestPasswordReset(appId: string, emailValue: unknown): void {
    this.requireEnabled(appId);
    const email = normalizeEmail(emailValue);
    if (!email) return;
    const user = this.store.db.prepare("SELECT id FROM app_auth_users WHERE app_id=? AND email=? AND disabled_at IS NULL").get(appId, email) as { id: string } | undefined;
    if (!user) return;
    this.store.db.prepare("INSERT INTO app_auth_reset_requests(id,app_id,user_id,requested_at,fulfilled_at) VALUES(?,?,?,?,NULL) ON CONFLICT(app_id,user_id) WHERE fulfilled_at IS NULL DO UPDATE SET requested_at=excluded.requested_at")
      .run(randomUUID(), appId, user.id, Date.now());
  }

  async signUp(appId: string, input: { email: unknown; password: unknown; displayName?: unknown }): Promise<{ user: AppAuthUser; token: string; expiresAt: number }> {
    this.requireEnabled(appId);
    const email = normalizeEmail(input.email);
    const password = typeof input.password === "string" ? input.password : "";
    const displayName = input.displayName === undefined || input.displayName === "" ? null : typeof input.displayName === "string" && namePattern.test(input.displayName) ? input.displayName : null;
    if (!email || password.length < 12 || password.length > 1024 || (input.displayName !== undefined && input.displayName !== "" && !displayName)) throw new AppAuthError("Sign-up details are invalid");
    const existing = this.store.db.prepare("SELECT 1 FROM app_auth_users WHERE app_id=? AND email=?").get(appId, email);
    if (existing) throw new AppAuthError("An account already exists for this email", 409);
    const userId = randomUUID();
    this.store.db.prepare("INSERT INTO app_auth_users(id,app_id,email,password_hash,display_name,github_user_id,created_at,disabled_at) VALUES(?,?,?,?,?,NULL,?,NULL)")
      .run(userId, appId, email, await hashPassword(password), displayName, Date.now());
    return this.createSession(appId, userId);
  }

  async login(appId: string, input: { email: unknown; password: unknown }): Promise<{ user: AppAuthUser; token: string; expiresAt: number }> {
    this.requireEnabled(appId);
    const email = normalizeEmail(input.email);
    const password = typeof input.password === "string" ? input.password : "";
    const row = email ? this.store.db.prepare("SELECT * FROM app_auth_users WHERE app_id=? AND email=? AND disabled_at IS NULL").get(appId, email) as Record<string, unknown> | undefined : undefined;
    if (!row || typeof row.password_hash !== "string" || !(await verifyPassword(password, row.password_hash))) throw new AppAuthError("Email or password is invalid", 401);
    return this.createSession(appId, String(row.id));
  }

  session(appId: string, token: unknown): { user: AppAuthUser; expiresAt: number } | null {
    if (typeof token !== "string" || token.length < 32 || token.length > 256) return null;
    const row = this.store.db.prepare(`SELECT u.id,u.email,u.display_name,u.github_user_id,u.created_at,u.disabled_at,s.expires_at
      FROM app_auth_sessions s JOIN app_auth_users u ON u.id=s.user_id
      WHERE s.token_hash=? AND s.app_id=? AND s.expires_at>? AND s.revoked_at IS NULL AND u.disabled_at IS NULL`)
      .get(digest(token), appId, Date.now()) as Record<string, unknown> | undefined;
    return row ? { user: publicUser(row), expiresAt: Number(row.expires_at) } : null;
  }

  logout(appId: string, token: unknown): void {
    if (typeof token !== "string") return;
    this.store.db.prepare("UPDATE app_auth_sessions SET revoked_at=? WHERE app_id=? AND token_hash=? AND revoked_at IS NULL").run(Date.now(), appId, digest(token));
  }

  createResetLink(appId: string, requestId: string): { token: string; expiresAt: number } {
    this.requireApp(appId);
    const request = this.store.db.prepare(`SELECT r.user_id FROM app_auth_reset_requests r JOIN app_auth_users u ON u.id=r.user_id
      WHERE r.id=? AND r.app_id=? AND r.fulfilled_at IS NULL AND u.disabled_at IS NULL`).get(requestId, appId) as { user_id: string } | undefined;
    if (!request) throw new AppAuthError("Password reset request not found", 404);
    const token = generatedToken("kp_app_reset_");
    const expiresAt = Date.now() + resetTtlMs;
    this.store.db.exec("SAVEPOINT app_auth_reset_link");
    try {
      if (this.store.db.prepare("UPDATE app_auth_reset_requests SET fulfilled_at=? WHERE id=? AND fulfilled_at IS NULL").run(Date.now(), requestId).changes !== 1) throw new AppAuthError("Password reset request not found", 404);
      this.store.db.prepare("UPDATE app_auth_resets SET consumed_at=? WHERE app_id=? AND user_id=? AND consumed_at IS NULL").run(Date.now(), appId, request.user_id);
      this.store.db.prepare("INSERT INTO app_auth_resets(token_hash,app_id,user_id,expires_at,created_at,consumed_at) VALUES(?,?,?,?,?,NULL)").run(digest(token), appId, request.user_id, expiresAt, Date.now());
      this.store.db.exec("RELEASE SAVEPOINT app_auth_reset_link");
    } catch (failure) {
      this.store.db.exec("ROLLBACK TO SAVEPOINT app_auth_reset_link; RELEASE SAVEPOINT app_auth_reset_link");
      throw failure;
    }
    return { token, expiresAt };
  }

  integration(appId: string, apiOrigin = ""): { appId: string; serviceId: string | null; apiPath: string; apiUrl: string; runtimeVariables: Record<string, string>; usage: string } {
    const app = this.requireApp(appId);
    return {
      appId,
      serviceId: app.serviceId,
      apiPath: `/api/v1/app-auth/public/apps/${appId}`,
      apiUrl: `${apiOrigin}/api/v1/app-auth/public/apps/${appId}`,
      runtimeVariables: { KNOTPLANE_APP_AUTH_ID: appId, KNOTPLANE_APP_AUTH_API_ORIGIN: apiOrigin },
      usage: "Build the public endpoint from KNOTPLANE_APP_AUTH_API_ORIGIN and KNOTPLANE_APP_AUTH_ID. Send browser requests from an allowed origin. Verify Authorization Bearer tokens with POST session before using a user identity in server-side actions.",
    };
  }

  takePublicRequest(appId: string, action: "sign-up" | "login" | "reset-request" | "reset-complete" | "oauth-start" | "oauth-exchange", subject: string, socketAddress: string): void {
    const subjectLimits: Record<typeof action, number> = { "sign-up": 8, login: 10, "reset-request": 5, "reset-complete": 8, "oauth-start": 10, "oauth-exchange": 10 };
    const aggregateLimits: Record<typeof action, number> = { "sign-up": 40, login: 80, "reset-request": 30, "reset-complete": 40, "oauth-start": 60, "oauth-exchange": 60 };
    const now = Date.now();
    if (this.rateLimits.size > 10_000) {
      for (const [key, item] of this.rateLimits) if (item.resetAt <= now) this.rateLimits.delete(key);
      while (this.rateLimits.size > 9_500) this.rateLimits.delete(this.rateLimits.keys().next().value as string);
    }
    const consume = (scope: string, limit: number) => {
      const key = `${appId}:${action}:${scope}`;
      const current = this.rateLimits.get(key);
      if (!current || current.resetAt <= now) {
        this.rateLimits.set(key, { count: 1, resetAt: now + 10 * 60_000 });
        return;
      }
      current.count += 1;
      if (current.count > limit) throw new AppAuthError("Too many authentication attempts. Try again later.", 429);
    };
    // The aggregate check happens before any per-subject bucket. Changing email
    // addresses, Origins, or request headers cannot create unlimited work.
    consume("aggregate", aggregateLimits[action]);
    consume(`socket:${digest(socketAddress.slice(0, 128))}`, Math.max(12, Math.floor(aggregateLimits[action] / 2)));
    consume(`subject:${digest(subject.slice(0, 512))}`, subjectLimits[action]);
  }

  async completeReset(appId: string, token: unknown, password: unknown): Promise<void> {
    const rawToken = typeof token === "string" ? token : "";
    const rawPassword = typeof password === "string" ? password : "";
    if (rawToken.length < 32 || rawPassword.length < 12 || rawPassword.length > 1024) throw new AppAuthError("Reset details are invalid");
    const now = Date.now();
    const reset = this.store.db.prepare("SELECT user_id FROM app_auth_resets WHERE token_hash=? AND app_id=? AND expires_at>? AND consumed_at IS NULL").get(digest(rawToken), appId, now) as { user_id: string } | undefined;
    if (!reset) throw new AppAuthError("Reset link is invalid or expired", 401);
    this.store.db.exec("SAVEPOINT app_auth_reset");
    try {
      if (this.store.db.prepare("UPDATE app_auth_resets SET consumed_at=? WHERE token_hash=? AND consumed_at IS NULL").run(now, digest(rawToken)).changes !== 1) throw new AppAuthError("Reset link is invalid or expired", 401);
      this.store.db.prepare("UPDATE app_auth_users SET password_hash=? WHERE id=? AND app_id=?").run(await hashPassword(rawPassword), reset.user_id, appId);
      this.store.db.prepare("UPDATE app_auth_sessions SET revoked_at=? WHERE app_id=? AND user_id=? AND revoked_at IS NULL").run(now, appId, reset.user_id);
      this.store.db.exec("RELEASE SAVEPOINT app_auth_reset");
    } catch (failure) {
      this.store.db.exec("ROLLBACK TO SAVEPOINT app_auth_reset; RELEASE SAVEPOINT app_auth_reset");
      throw failure;
    }
  }

  beginGitHubOAuth(appId: string, redirectUri: unknown, callbackBase: string): string {
    const app = this.requireEnabled(appId);
    if (!app.githubEnabled) throw new AppAuthError("GitHub sign-in is not configured", 503);
    const redirect = origin(redirectUri);
    if (!redirect || !app.allowedOrigins.includes(redirect)) throw new AppAuthError("OAuth redirect is not allowed", 403);
    const state = generatedToken("kp_app_oauth_");
    const expiresAt = Date.now() + oauthTtlMs;
    this.store.db.prepare("INSERT INTO app_auth_oauth_states(state_hash,app_id,redirect_uri,expires_at,created_at) VALUES(?,?,?,?,?)").run(digest(state), appId, redirect, expiresAt, Date.now());
    const row = this.row(appId);
    const url = new URL("https://github.com/login/oauth/authorize");
    url.searchParams.set("client_id", String(row.github_client_id));
    url.searchParams.set("redirect_uri", `${callbackBase}/api/v1/app-auth/apps/${appId}/oauth/github/callback`);
    url.searchParams.set("state", state);
    url.searchParams.set("scope", "read:user user:email");
    return url.toString();
  }

  async completeGitHubOAuth(appId: string, state: unknown, code: unknown, callbackBase: string): Promise<{ code: string; redirectUri: string }> {
    const rawState = typeof state === "string" ? state : "";
    const rawCode = typeof code === "string" ? code : "";
    if (rawState.length < 32 || rawCode.length < 4 || rawCode.length > 1024) throw new AppAuthError("GitHub authorization was rejected", 401);
    const now = Date.now();
    const stateRow = this.store.db.prepare("SELECT redirect_uri FROM app_auth_oauth_states WHERE state_hash=? AND app_id=? AND expires_at>?").get(digest(rawState), appId, now) as { redirect_uri: string } | undefined;
    if (!stateRow || this.store.db.prepare("DELETE FROM app_auth_oauth_states WHERE state_hash=?").run(digest(rawState)).changes !== 1) throw new AppAuthError("GitHub authorization expired", 401);
    const row = this.row(appId);
    if (!row.github_client_id || !row.github_secret_encrypted) throw new AppAuthError("GitHub sign-in is not configured", 503);
    const secret = this.store.resources.vault.decrypt<{ secret: string }>(row.github_secret_encrypted).secret;
    const tokenResponse = await this.fetcher("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ client_id: row.github_client_id, client_secret: secret, code: rawCode, redirect_uri: `${callbackBase}/api/v1/app-auth/apps/${appId}/oauth/github/callback` }),
    });
    const tokenBody = await tokenResponse.json().catch(() => null) as { access_token?: unknown } | null;
    if (!tokenResponse.ok || typeof tokenBody?.access_token !== "string") throw new AppAuthError("GitHub authorization failed", 401);
    const headers = { accept: "application/vnd.github+json", authorization: `Bearer ${tokenBody.access_token}`, "user-agent": "Knotplane-App-Auth" };
    const profileResponse = await this.fetcher("https://api.github.com/user", { headers });
    const profile = await profileResponse.json().catch(() => null) as { id?: unknown; login?: unknown; name?: unknown; email?: unknown } | null;
    if (!profileResponse.ok || !profile || !Number.isInteger(profile.id)) throw new AppAuthError("GitHub profile could not be read", 401);
    const githubProfile = profile;
    let email = normalizeEmail(githubProfile.email);
    if (!email) {
      const emailsResponse = await this.fetcher("https://api.github.com/user/emails", { headers });
      const emails = await emailsResponse.json().catch(() => []) as Array<{ email?: unknown; primary?: unknown; verified?: unknown }>;
      email = normalizeEmail(emails.find((item) => item.primary === true && item.verified === true)?.email) ?? normalizeEmail(emails.find((item) => item.verified === true)?.email);
    }
    if (!email) throw new AppAuthError("GitHub has no verified email address", 422);
    const githubId = String(githubProfile.id);
    const name = typeof githubProfile.name === "string" && namePattern.test(githubProfile.name) ? githubProfile.name : typeof githubProfile.login === "string" && namePattern.test(githubProfile.login) ? githubProfile.login : null;
    let user = this.store.db.prepare("SELECT * FROM app_auth_users WHERE app_id=? AND github_user_id=?").get(appId, githubId) as Record<string, unknown> | undefined;
    if (!user) {
      const byEmail = this.store.db.prepare("SELECT * FROM app_auth_users WHERE app_id=? AND email=?").get(appId, email) as Record<string, unknown> | undefined;
      if (byEmail) {
        if (byEmail.github_user_id && !constantEqual(String(byEmail.github_user_id), githubId)) throw new AppAuthError("Email is already linked to another identity", 409);
        const existingId = String(byEmail.id);
        this.store.db.prepare("UPDATE app_auth_users SET github_user_id=?,display_name=COALESCE(display_name,?) WHERE id=?").run(githubId, name, existingId);
        user = this.store.db.prepare("SELECT * FROM app_auth_users WHERE id=?").get(existingId) as Record<string, unknown>;
      } else {
        const id = randomUUID();
        this.store.db.prepare("INSERT INTO app_auth_users(id,app_id,email,password_hash,display_name,github_user_id,created_at,disabled_at) VALUES(?,?,?,NULL,?,?,?,NULL)").run(id, appId, email, name, githubId, Date.now());
        user = this.store.db.prepare("SELECT * FROM app_auth_users WHERE id=?").get(id) as Record<string, unknown>;
      }
    }
    if (user.disabled_at !== null) throw new AppAuthError("Account is disabled", 403);
    const exchangeCode = generatedToken("kp_app_oauth_code_");
    this.store.db.prepare("INSERT INTO app_auth_oauth_codes(code_hash,app_id,user_id,redirect_uri,expires_at,created_at,consumed_at) VALUES(?,?,?,?,?,?,NULL)").run(digest(exchangeCode), appId, String(user.id), stateRow.redirect_uri, now + 60_000, now);
    return { code: exchangeCode, redirectUri: stateRow.redirect_uri };
  }

  exchangeGitHubCode(appId: string, code: unknown, redirectUri: unknown): { user: AppAuthUser; token: string; expiresAt: number } {
    const rawCode = typeof code === "string" ? code : "";
    const redirect = origin(redirectUri);
    const now = Date.now();
    const row = this.store.db.prepare("SELECT user_id,redirect_uri FROM app_auth_oauth_codes WHERE code_hash=? AND app_id=? AND expires_at>? AND consumed_at IS NULL").get(digest(rawCode), appId, now) as { user_id: string; redirect_uri: string } | undefined;
    if (!row || !redirect || row.redirect_uri !== redirect || this.store.db.prepare("UPDATE app_auth_oauth_codes SET consumed_at=? WHERE code_hash=? AND consumed_at IS NULL").run(now, digest(rawCode)).changes !== 1) throw new AppAuthError("GitHub sign-in code is invalid or expired", 401);
    return this.createSession(appId, row.user_id);
  }

  private createSession(appId: string, userId: string): { user: AppAuthUser; token: string; expiresAt: number } {
    const row = this.store.db.prepare("SELECT id,email,display_name,github_user_id,created_at,disabled_at FROM app_auth_users WHERE id=? AND app_id=? AND disabled_at IS NULL").get(userId, appId) as Record<string, unknown> | undefined;
    if (!row) throw new AppAuthError("Account is unavailable", 403);
    const token = generatedToken("kp_app_session_");
    const expiresAt = Date.now() + sessionTtlMs;
    this.store.db.prepare("INSERT INTO app_auth_sessions(token_hash,app_id,user_id,expires_at,created_at,revoked_at) VALUES(?,?,?,?,?,NULL)").run(digest(token), appId, userId, expiresAt, Date.now());
    return { user: publicUser(row), token, expiresAt };
  }

  private row(id: string): AppRow {
    const row = this.store.db.prepare("SELECT * FROM app_auth_apps WHERE id=?").get(id) as AppRow | undefined;
    if (!row) throw new AppAuthError("Application authentication configuration not found", 404);
    return row;
  }

  private requireApp(id: string): AppAuthApp {
    const app = this.app(id);
    if (!app) throw new AppAuthError("Application authentication configuration not found", 404);
    return app;
  }

  private requireEnabled(id: string): AppAuthApp {
    const app = this.requireApp(id);
    if (!app.enabled) throw new AppAuthError("Application authentication is disabled", 403);
    return app;
  }

  private githubClientId(value: string | null | undefined): string | null {
    if (value === null || value === undefined || value === "") return null;
    return /^[A-Za-z0-9_-]{8,256}$/.test(value) ? value : null;
  }

  private githubSecret(value: string | null | undefined): string | null {
    if (value === null || value === undefined || value === "") return null;
    return typeof value === "string" && value.length >= 8 && value.length <= 1024 ? value : null;
  }
}

type AppRouteDependencies = {
  auth: AppAuth;
  store: Store;
  currentPrincipal: (request: Request) => SessionPrincipal | null;
  requireScope: (request: Request, minimum: TeamRole | "owner", projectId: string | null | undefined, environmentId?: string | null) => Response | null;
  sameOrigin: (request: Request) => boolean;
  audit: (actor: string, type: string, target: string, detail: string | null) => void;
  applyServiceBinding: (config: AppAuthApp, apiOrigin: string) => { serviceId: string; operationId: string };
  clientAddress: (request: Request) => string;
};

function bodyError(error: unknown): Response {
  if (error instanceof AppAuthError) return Response.json({ error: error.message }, { status: error.status });
  return Response.json({ error: "Application authentication request failed" }, { status: 400 });
}

function cors(request: Request, config: AppAuthApp): Headers {
  const headers = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
  const requestOrigin = request.headers.get("origin");
  if (requestOrigin && config.allowedOrigins.includes(requestOrigin)) {
    headers.set("access-control-allow-origin", requestOrigin);
    headers.set("vary", "origin");
  }
  return headers;
}

function publicOriginAllowed(request: Request, config: AppAuthApp): boolean {
  const value = request.headers.get("origin");
  return Boolean(value && config.allowedOrigins.includes(value));
}

async function json(request: Request): Promise<Record<string, unknown> | null> {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return null;
  try {
    const value = await request.json();
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function bearer(request: Request): string | null {
  const value = request.headers.get("authorization");
  return value?.startsWith("Bearer ") ? value.slice(7) : null;
}

export function mountAppAuthRoutes(app: Hono, dependencies: AppRouteDependencies): void {
  const { auth, store } = dependencies;
  const operatorApp = (id: string, request: Request): AppAuthApp | Response => {
    const config = auth.app(id);
    if (!config) return Response.json({ error: "Application authentication configuration not found" }, { status: 404 });
    return dependencies.requireScope(request, "admin", config.projectId, config.environmentId) ?? config;
  };

  app.get("/api/v1/app-auth/apps", (context) => {
    const principal = dependencies.currentPrincipal(context.req.raw);
    if (!principal) return Response.json({ error: "Authentication required" }, { status: 401 });
    return context.json({ apps: auth.list(store.visibleProjectIds(principal)) });
  });
  app.post("/api/v1/app-auth/apps", async (context) => {
    const principal = dependencies.currentPrincipal(context.req.raw);
    if (!principal) return Response.json({ error: "Authentication required" }, { status: 401 });
    if (!dependencies.sameOrigin(context.req.raw)) return Response.json({ error: "Cross-origin request rejected" }, { status: 403 });
    const body = await json(context.req.raw);
    const projectId = typeof body?.projectId === "string" ? body.projectId : "";
    const environmentId = typeof body?.environmentId === "string" ? body.environmentId : null;
    if (dependencies.requireScope(context.req.raw, "admin", projectId, environmentId)) return dependencies.requireScope(context.req.raw, "admin", projectId, environmentId)!;
    try {
      const config = auth.create({ projectId, environmentId, serviceId: typeof body?.serviceId === "string" ? body.serviceId : null, name: typeof body?.name === "string" ? body.name : "", allowedOrigins: body?.allowedOrigins, githubClientId: typeof body?.githubClientId === "string" ? body.githubClientId : null, githubClientSecret: typeof body?.githubClientSecret === "string" ? body.githubClientSecret : null });
      dependencies.audit(principal.userId, "app_auth.app.created", config.id, config.name);
      return context.json(config, 201);
    } catch (failure) { return bodyError(failure); }
  });
  app.patch("/api/v1/app-auth/apps/:id", async (context) => {
    const checked = operatorApp(context.req.param("id"), context.req.raw);
    if (checked instanceof Response) return checked;
    if (!dependencies.sameOrigin(context.req.raw)) return Response.json({ error: "Cross-origin request rejected" }, { status: 403 });
    try {
      const body = await json(context.req.raw);
      const config = auth.update(checked.id, { name: typeof body?.name === "string" ? body.name : undefined, allowedOrigins: body?.allowedOrigins, enabled: typeof body?.enabled === "boolean" ? body.enabled : undefined, githubClientId: typeof body?.githubClientId === "string" ? body.githubClientId : body?.githubClientId === null ? null : undefined, githubClientSecret: typeof body?.githubClientSecret === "string" ? body.githubClientSecret : body?.githubClientSecret === null ? null : undefined });
      dependencies.audit(dependencies.currentPrincipal(context.req.raw)?.userId ?? "owner", "app_auth.app.updated", config.id, config.name);
      return context.json(config);
    } catch (failure) { return bodyError(failure); }
  });
  app.get("/api/v1/app-auth/apps/:id/users", (context) => {
    const checked = operatorApp(context.req.param("id"), context.req.raw);
    if (checked instanceof Response) return checked;
    return context.json({ users: auth.users(checked.id) }, 200, { "cache-control": "no-store" });
  });
  app.get("/api/v1/app-auth/apps/:id/reset-requests", (context) => {
    const checked = operatorApp(context.req.param("id"), context.req.raw);
    if (checked instanceof Response) return checked;
    return context.json({ requests: auth.resetRequests(checked.id) }, 200, { "cache-control": "no-store" });
  });
  app.post("/api/v1/app-auth/apps/:id/reset-links", async (context) => {
    const checked = operatorApp(context.req.param("id"), context.req.raw);
    if (checked instanceof Response) return checked;
    if (!dependencies.sameOrigin(context.req.raw)) return Response.json({ error: "Cross-origin request rejected" }, { status: 403 });
    const body = await json(context.req.raw);
    try {
      const link = auth.createResetLink(checked.id, typeof body?.requestId === "string" ? body.requestId : "");
      const redirect = origin(body?.redirectUri) ?? checked.allowedOrigins[0];
      if (!redirect || !checked.allowedOrigins.includes(redirect)) return Response.json({ error: "Reset redirect is not allowed" }, { status: 400 });
      const resetUrl = new URL(redirect);
      // Fragments are never sent back to the application server or included in
      // a Referer header. The application reads this once and posts it to the
      // completion endpoint over TLS.
      resetUrl.hash = `kp_app_reset_token=${encodeURIComponent(link.token)}`;
      dependencies.audit(dependencies.currentPrincipal(context.req.raw)?.userId ?? "owner", "app_auth.password_reset.created", checked.id, null);
      return context.json({ ...link, resetUrl: resetUrl.toString() }, 201, { "cache-control": "no-store" });
    } catch (failure) { return bodyError(failure); }
  });
  app.get("/api/v1/app-auth/apps/:id/integration", (context) => {
    const checked = operatorApp(context.req.param("id"), context.req.raw);
    if (checked instanceof Response) return checked;
    return context.json(auth.integration(checked.id, new URL(context.req.raw.url).origin), 200, { "cache-control": "no-store" });
  });
  app.post("/api/v1/app-auth/apps/:id/integration/apply", (context) => {
    const checked = operatorApp(context.req.param("id"), context.req.raw);
    if (checked instanceof Response) return checked;
    if (!dependencies.sameOrigin(context.req.raw)) return Response.json({ error: "Cross-origin request rejected" }, { status: 403 });
    try {
      if (!checked.serviceId) throw new AppAuthError("Choose a target service before applying the authentication binding", 409);
      const controlOrigin = new URL(context.req.raw.url).origin;
      const result = dependencies.applyServiceBinding(checked, controlOrigin);
      dependencies.audit(dependencies.currentPrincipal(context.req.raw)?.userId ?? "owner", "app_auth.service_binding.applied", checked.id, result.serviceId);
      return context.json({ ...auth.integration(checked.id, controlOrigin), operationId: result.operationId }, 202);
    } catch (failure) { return bodyError(failure); }
  });

  app.options("/api/v1/app-auth/public/apps/:id/*", (context) => {
    const config = auth.app(context.req.param("id"));
    if (!config || !publicOriginAllowed(context.req.raw, config)) return new Response(null, { status: 403 });
    const headers = cors(context.req.raw, config);
    headers.set("access-control-allow-methods", "POST, OPTIONS");
    headers.set("access-control-allow-headers", "authorization, content-type");
    headers.set("access-control-max-age", "600");
    return new Response(null, { status: 204, headers });
  });
  const publicConfig = (request: Request, id: string): AppAuthApp | Response => {
    const config = auth.app(id);
    if (!config || !config.enabled) return Response.json({ error: "Application authentication is unavailable" }, { status: 404 });
    return publicOriginAllowed(request, config) ? config : Response.json({ error: "Origin is not allowed" }, { status: 403 });
  };
  app.post("/api/v1/app-auth/public/apps/:id/sign-up", async (context) => {
    const config = publicConfig(context.req.raw, context.req.param("id"));
    if (config instanceof Response) return config;
    const body = await json(context.req.raw);
    try { auth.takePublicRequest(config.id, "sign-up", `${context.req.header("origin") ?? ""}:${String(body?.email ?? "")}`, dependencies.clientAddress(context.req.raw)); return new Response(JSON.stringify(await auth.signUp(config.id, { email: body?.email, password: body?.password, displayName: body?.displayName })), { status: 201, headers: cors(context.req.raw, config) }); }
    catch (failure) { const response = bodyError(failure); for (const [key, value] of cors(context.req.raw, config)) response.headers.set(key, value); return response; }
  });
  app.post("/api/v1/app-auth/public/apps/:id/login", async (context) => {
    const config = publicConfig(context.req.raw, context.req.param("id"));
    if (config instanceof Response) return config;
    const body = await json(context.req.raw);
    try { auth.takePublicRequest(config.id, "login", `${context.req.header("origin") ?? ""}:${String(body?.email ?? "")}`, dependencies.clientAddress(context.req.raw)); return new Response(JSON.stringify(await auth.login(config.id, { email: body?.email, password: body?.password })), { status: 200, headers: cors(context.req.raw, config) }); }
    catch (failure) { const response = bodyError(failure); for (const [key, value] of cors(context.req.raw, config)) response.headers.set(key, value); return response; }
  });
  app.post("/api/v1/app-auth/public/apps/:id/session", (context) => {
    const config = publicConfig(context.req.raw, context.req.param("id"));
    if (config instanceof Response) return config;
    const session = auth.session(config.id, bearer(context.req.raw));
    return session ? new Response(JSON.stringify(session), { headers: cors(context.req.raw, config) }) : new Response(JSON.stringify({ error: "Session is invalid" }), { status: 401, headers: cors(context.req.raw, config) });
  });
  app.post("/api/v1/app-auth/public/apps/:id/logout", (context) => {
    const config = publicConfig(context.req.raw, context.req.param("id"));
    if (config instanceof Response) return config;
    auth.logout(config.id, bearer(context.req.raw));
    return new Response(null, { status: 204, headers: cors(context.req.raw, config) });
  });
  app.post("/api/v1/app-auth/public/apps/:id/password-reset/request", async (context) => {
    const config = publicConfig(context.req.raw, context.req.param("id"));
    if (config instanceof Response) return config;
    const body = await json(context.req.raw);
    try {
      auth.takePublicRequest(config.id, "reset-request", `${context.req.header("origin") ?? ""}:${String(body?.email ?? "")}`, dependencies.clientAddress(context.req.raw));
      auth.requestPasswordReset(config.id, body?.email);
      return new Response(JSON.stringify({ accepted: true }), { status: 202, headers: cors(context.req.raw, config) });
    } catch (failure) { const response = bodyError(failure); for (const [key, value] of cors(context.req.raw, config)) response.headers.set(key, value); return response; }
  });
  app.post("/api/v1/app-auth/public/apps/:id/password-reset/complete", async (context) => {
    const config = publicConfig(context.req.raw, context.req.param("id"));
    if (config instanceof Response) return config;
    const body = await json(context.req.raw);
    try { auth.takePublicRequest(config.id, "reset-complete", `${context.req.header("origin") ?? ""}:${String(body?.token ?? "")}`, dependencies.clientAddress(context.req.raw)); await auth.completeReset(config.id, body?.token, body?.password); return new Response(null, { status: 204, headers: cors(context.req.raw, config) }); }
    catch (failure) { const response = bodyError(failure); for (const [key, value] of cors(context.req.raw, config)) response.headers.set(key, value); return response; }
  });
  app.post("/api/v1/app-auth/public/apps/:id/oauth/github/start", async (context) => {
    const config = publicConfig(context.req.raw, context.req.param("id"));
    if (config instanceof Response) return config;
    const body = await json(context.req.raw);
    try { auth.takePublicRequest(config.id, "oauth-start", `${context.req.header("origin") ?? ""}:${String(body?.redirectUri ?? "")}`, dependencies.clientAddress(context.req.raw)); return new Response(JSON.stringify({ url: auth.beginGitHubOAuth(config.id, body?.redirectUri, new URL(context.req.raw.url).origin) }), { headers: cors(context.req.raw, config) }); }
    catch (failure) { const response = bodyError(failure); for (const [key, value] of cors(context.req.raw, config)) response.headers.set(key, value); return response; }
  });
  app.get("/api/v1/app-auth/apps/:id/oauth/github/callback", async (context) => {
    const appId = context.req.param("id");
    try {
      const result = await auth.completeGitHubOAuth(appId, context.req.query("state"), context.req.query("code"), new URL(context.req.raw.url).origin);
      const target = new URL(result.redirectUri);
      target.searchParams.set("kp_app_auth_code", result.code);
      return context.redirect(target.toString(), 302);
    } catch {
      return new Response("GitHub sign-in could not be completed", { status: 400, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    }
  });
  app.post("/api/v1/app-auth/public/apps/:id/oauth/github/exchange", async (context) => {
    const config = publicConfig(context.req.raw, context.req.param("id"));
    if (config instanceof Response) return config;
    const body = await json(context.req.raw);
    try { auth.takePublicRequest(config.id, "oauth-exchange", `${context.req.header("origin") ?? ""}:${String(body?.code ?? "")}`, dependencies.clientAddress(context.req.raw)); return new Response(JSON.stringify(auth.exchangeGitHubCode(config.id, body?.code, body?.redirectUri)), { headers: cors(context.req.raw, config) }); }
    catch (failure) { const response = bodyError(failure); for (const [key, value] of cors(context.req.raw, config)) response.headers.set(key, value); return response; }
  });
}
