import { Hono } from "hono";
import { readFile } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import {
  expirePasskeyChallengeCookie,
  expireSessionCookie,
  hashPassword,
  parseCookies,
  passkeyChallengeCookie,
  sessionCookie,
  verifyPassword,
} from "./auth.ts";
import type { AgentClient } from "./agent-client.ts";
import type { Reconciler } from "./reconciler.ts";
import type { ResourceReconciler } from "./resource-reconciler.ts";
import type { Store } from "./store.ts";
import type { ResourceStore, ResourceType } from "./resources.ts";
import type { DesiredState } from "./types.ts";
import { serviceSpec } from "./service-spec.ts";
import { Changes } from "./changes.ts";
import { GitHub } from "./github.ts";
import { GitHubApp } from "./github-app.ts";
import { gitHubAppImportFingerprint, gitHubAppImportRequest } from "./github-import.ts";
import { Backups } from "./backups.ts";
import { ApprovalRequired, Platform } from "./platform.ts";
import { collectRpcUsage, rpcUsage } from "./rpc-runtime.ts";
import { PasskeyError, PasskeyManager } from "./passkeys.ts";

interface AppDependencies {
  store: Store;
  agent: AgentClient;
  reconciler: Reconciler;
  publicDir: string;
  sessionTtlMs: number;
  resources: ResourceStore;
  resourceReconciler: ResourceReconciler;
  changes?: Changes;
  github?: GitHub;
  githubApp?: GitHubApp;
  backups?: Backups;
  platform?: Platform;
  passkeys?: PasskeyManager | null;
}

const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,79}$/;
const rateLimits = new Map<string, { count: number; resetAt: number }>();

function error(message: string, status = 400): Response {
  return Response.json({ error: message }, { status });
}
function platformError(failure: unknown): string {
  const message = failure instanceof Error ? failure.message : "Platform operation failed";
  return /(?:sqlite|sql|\/data\/|node:|stack|errno)/i.test(message) ? "Platform operation failed" : message.slice(0, 300);
}
function stringField(
  value: unknown,
  label: string,
  pattern = namePattern,
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return pattern.test(trimmed) ? trimmed : null;
}
async function jsonBody(
  request: Request,
): Promise<Record<string, unknown> | null> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) return null;
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
async function passkeyJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const contentType = request.headers.get("content-type") ?? "";
  const length = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
  if (!contentType.toLowerCase().startsWith("application/json") || (Number.isFinite(length) && length > 128 * 1024)) return null;
  try {
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > 128 * 1024) return null;
    const body = JSON.parse(text);
    return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  } catch { return null; }
}
function requestOrigin(request: Request): string {
  return new URL(request.url).origin;
}
function sameOrigin(request: Request, passkeys: PasskeyManager | null = null): boolean {
  const origin = request.headers.get("origin");
  return !origin || origin === requestOrigin(request) || configuredBrowserOrigins(passkeys).has(origin);
}
function samePasskeyOrigin(request: Request, passkeys: PasskeyManager | null): boolean {
  return Boolean(passkeys && request.headers.get("origin") === passkeys.config.origin);
}
function configuredBrowserOrigins(passkeys: PasskeyManager | null): Set<string> {
  const origins = new Set<string>();
  for (const value of [passkeys?.config.origin, process.env.KNOTPLANE_PUBLIC_ORIGIN]) {
    if (!value) continue;
    try {
      const parsed = new URL(value);
      const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
      if (parsed.origin === value && (parsed.protocol === "https:" || (local && parsed.protocol === "http:"))) origins.add(parsed.origin);
    } catch { /* an invalid optional deployment setting must not become trusted */ }
  }
  return origins;
}
function githubAppOriginAllowed(request: Request, passkeys: PasskeyManager | null): boolean {
  const origin = request.headers.get("origin");
  return Boolean(origin && (origin === requestOrigin(request) || configuredBrowserOrigins(passkeys).has(origin)));
}
function githubAppPublicUrlAllowed(value: unknown, request: Request, passkeys: PasskeyManager | null): boolean {
  if (typeof value !== "string") return false;
  try {
    const parsed = new URL(value);
    const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash || (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:"))) return false;
    const browserOrigin = request.headers.get("origin");
    return Boolean(browserOrigin && parsed.origin === browserOrigin && githubAppOriginAllowed(request, passkeys));
  } catch { return false; }
}
/**
 * Never infer HTTPS from a forwarded header. A configured WebAuthn origin has
 * already been validated at boot and represents the browser-facing origin when
 * TLS is terminated by a reverse proxy; direct HTTPS remains secure as well.
 */
function secureCookie(request: Request, passkeys: PasskeyManager | null): boolean {
  return new URL(request.url).protocol === "https:" || [...configuredBrowserOrigins(passkeys)].some((origin) => origin.startsWith("https://"));
}
function limited(request: Request): boolean {
  const ip = "local";
  const now = Date.now();
  const current = rateLimits.get(ip);
  if (!current || current.resetAt <= now) {
    rateLimits.set(ip, { count: 1, resetAt: now + 60_000 });
    return false;
  }
  current.count += 1;
  return current.count > 10;
}
function sessionId(request: Request): string | undefined {
  return parseCookies(request.headers.get("cookie") ?? undefined).kp_session;
}
function requireAuth(request: Request, store: Store): Response | null {
  return store.validSession(sessionId(request))
    ? null
    : error("Authentication required", 401);
}

function directWriteDenied(store: Store, environmentId: string): Response | null {
  const environment = store.state().environments.find((item) => item.id === environmentId);
  if (!environment) return error("Environment not found", 404);
  const protectedEnvironment = "protected" in environment && environment.protected;
  const closed = "closedAt" in environment && environment.closedAt !== null;
  const expired = "expiresAt" in environment && environment.expiresAt !== null && environment.expiresAt <= Date.now();
  if (protectedEnvironment || closed || expired) {
    return error("This environment accepts changes through an approved change set", 409);
  }
  return null;
}

function serviceDirectWriteDenied(store: Store, serviceId: string): Response | null {
  const service = store.state().services.find((item) => item.id === serviceId);
  if (!service) return error("Service not found", 404);
  return directWriteDenied(store, service.environmentId);
}
async function asset(
  publicDir: string,
  name: string,
  contentType: string,
): Promise<Response> {
  try {
    return new Response(await readFile(join(publicDir, name)), {
      headers: { "content-type": contentType, "cache-control": "no-store" },
    });
  } catch {
    return new Response("Knotplane interface has not been built yet.", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
}

const assetContentTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

async function staticAsset(publicDir: string, path: string): Promise<Response | null> {
  const base = resolve(publicDir);
  const target = resolve(base, path.replace(/^\/+/, ""));
  if (relative(base, target).startsWith(`..${sep}`) || relative(base, target) === "..") return null;
  // The production Vite build intentionally omits source maps. Do not make a
  // stale map from a previous build public if one happens to be on disk.
  if (extname(target) === ".map") return null;
  try {
    return new Response(await readFile(target), {
      headers: {
        "content-type": assetContentTypes[extname(target)] ?? "application/octet-stream",
        "cache-control": "no-store",
      },
    });
  } catch {
    return null;
  }
}

function spaRoute(path: string) {
  return path === "/" || path === "/setup" || path === "/login" || path === "/canvas" ||
    /^\/platform\/[^/]+$/.test(path) || path === "/github-app/callback" || path === "/github-app/installed";
}

export function createApp(dependencies: AppDependencies): Hono {
  const {
    store,
    agent,
    reconciler,
    publicDir,
    sessionTtlMs,
    resources,
    resourceReconciler,
  } = dependencies;
  const changes = dependencies.changes ?? new Changes(store);
  const github = dependencies.github ?? new GitHub(store, changes);
  const githubApp = dependencies.githubApp ?? new GitHubApp(store);
  changes.setServiceCreationHook((changeId, serviceId) => github.materializeImport(changeId, serviceId));
  changes.setChangeTerminalHook((changeId) => github.cancelImport(changeId));
  const backups = dependencies.backups ?? new Backups(store, resources, agent);
  const platform = dependencies.platform ?? new Platform({ store, agent, backups, changes });
  const passkeys = dependencies.passkeys ?? null;
  const app = new Hono();

  const githubAppLanding = async () => {
    const response = await asset(publicDir, "index.html", "text/html; charset=utf-8");
    response.headers.set("cache-control", "no-store");
    response.headers.set("referrer-policy", "no-referrer");
    return response;
  };
  app.get("/github-app/callback", githubAppLanding);
  app.get("/github-app/installed", githubAppLanding);

  app.get("/api/v1/session", (context) =>
    context.json({
      initialized: store.initialized(),
      authenticated: store.validSession(sessionId(context.req.raw)),
      passkeysAvailable: Boolean(passkeys),
    }));
  app.post("/api/v1/setup", async (context) => {
    if (!sameOrigin(context.req.raw, passkeys)) {
      return error("Cross-origin request rejected", 403);
    }
    if (limited(context.req.raw)) return error("Too many setup attempts", 429);
    if (store.initialized()) {
      return error("Knotplane is already initialized", 409);
    }
    const body = await jsonBody(context.req.raw);
    const token = typeof body?.token === "string" ? body.token : "";
    const password = typeof body?.password === "string" ? body.password : "";
    const expected = store.setupToken();
    if (!expected || token !== expected) {
      return error("Invalid setup token", 401);
    }
    if (password.length < 12 || password.length > 1024) {
      return error("Password must be between 12 and 1024 characters");
    }
    const ownerId = store.completeSetup(await hashPassword(password));
    const session = store.createSession(ownerId, sessionTtlMs);
    context.header(
      "set-cookie",
      sessionCookie(session, secureCookie(context.req.raw, passkeys)),
    );
    return context.json({ initialized: true }, 201);
  });
  app.post("/api/v1/login", async (context) => {
    if (!sameOrigin(context.req.raw, passkeys)) {
      return error("Cross-origin request rejected", 403);
    }
    if (limited(context.req.raw)) return error("Too many login attempts", 429);
    const body = await jsonBody(context.req.raw);
    const password = typeof body?.password === "string" ? body.password : "";
    const owner = store.owner();
    if (!owner || !(await verifyPassword(password, owner.passwordHash))) {
      return error("Invalid credentials", 401);
    }
    const session = store.createSession(owner.id, sessionTtlMs);
    context.header(
      "set-cookie",
      sessionCookie(session, secureCookie(context.req.raw, passkeys)),
    );
    return context.json({ authenticated: true });
  });
  app.post("/api/v1/logout", async (context) => {
    if (!sameOrigin(context.req.raw, passkeys)) {
      return error("Cross-origin request rejected", 403);
    }
    store.removeSession(sessionId(context.req.raw));
    context.header("set-cookie", expireSessionCookie(secureCookie(context.req.raw, passkeys)));
    return context.body(null, 204);
  });
  app.get("/api/v1/passkeys", (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!passkeys) return error("Passkeys are not configured", 503);
    const owner = store.owner();
    if (!owner) return error("Authentication required", 401);
    return context.json({ passkeys: passkeys.list(owner.id) });
  });
  app.post("/api/v1/passkeys/registration/options", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!samePasskeyOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    if (!passkeys) return error("Passkeys are not configured", 503);
    const body = await passkeyJsonBody(context.req.raw);
    if (!body) return error("A valid JSON request body is required", 413);
    const owner = store.owner();
    if (!owner || typeof body.password !== "string" || !(await verifyPassword(body.password, owner.passwordHash))) return error("Password confirmation failed", 401);
    try {
      const ceremony = await passkeys.registrationOptions(owner.id, sessionId(context.req.raw)!, body.name);
      return context.json({ publicKey: ceremony.options });
    } catch (failure) {
      return error(failure instanceof PasskeyError ? failure.message : "Passkey registration failed", 400);
    }
  });
  app.post("/api/v1/passkeys/registration/verify", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!samePasskeyOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    if (!passkeys) return error("Passkeys are not configured", 503);
    const body = await passkeyJsonBody(context.req.raw);
    if (!body || !body.response) return error("A valid passkey response is required", 400);
    const owner = store.owner();
    if (!owner) return error("Authentication required", 401);
    try {
      await passkeys.verifyRegistration(owner.id, sessionId(context.req.raw)!, body.response, body.name);
      return context.json({ registered: true }, 201);
    } catch { return error("Passkey registration failed", 400); }
  });
  app.post("/api/v1/passkeys/authentication/options", async (context) => {
    if (!samePasskeyOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    if (!passkeys) return error("Passkeys are not configured", 503);
    const body = await passkeyJsonBody(context.req.raw);
    if (!body) return error("A valid JSON request body is required", 413);
    if (limited(context.req.raw)) return error("Too many authentication attempts", 429);
    try {
      const ceremony = await passkeys.authenticationOptions();
      context.header("set-cookie", passkeyChallengeCookie(ceremony.challengeId, ceremony.browserToken, secureCookie(context.req.raw, passkeys)));
      return context.json({ publicKey: ceremony.options });
    } catch { return error("Passkey authentication unavailable", 401); }
  });
  app.post("/api/v1/passkeys/authentication/verify", async (context) => {
    if (!samePasskeyOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    if (!passkeys) return error("Passkeys are not configured", 503);
    const body = await passkeyJsonBody(context.req.raw);
    if (!body || !body.response) return error("Passkey authentication failed", 401);
    if (limited(context.req.raw)) return error("Too many authentication attempts", 429);
    try {
      const userId = await passkeys.verifyAuthentication(parseCookies(context.req.header("cookie")).kp_passkey_challenge, body.response);
      const session = store.createSession(userId, sessionTtlMs);
      const secure = secureCookie(context.req.raw, passkeys);
      context.header("set-cookie", sessionCookie(session, secure));
      context.header("set-cookie", expirePasskeyChallengeCookie(secure), { append: true });
      return context.json({ authenticated: true });
    } catch {
      context.header("set-cookie", expirePasskeyChallengeCookie(secureCookie(context.req.raw, passkeys)));
      return context.json({ error: "Passkey authentication failed" }, 401);
    }
  });
  app.delete("/api/v1/passkeys/:id", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!samePasskeyOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    if (!passkeys) return error("Passkeys are not configured", 503);
    const body = await passkeyJsonBody(context.req.raw);
    if (!body) return error("A valid JSON request body is required", 413);
    const owner = store.owner();
    if (!owner || typeof body.password !== "string" || !(await verifyPassword(body.password, owner.passwordHash))) return error("Password confirmation failed", 401);
    return passkeys.revoke(owner.id, context.req.param("id")) ? context.body(null, 204) : error("Passkey not found", 404);
  });
  app.get("/api/v1/state", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    return context.json({
      agentOnline: await agent.healthy(),
      localHttpsPort: Number.parseInt(process.env.KNOTPLANE_HTTPS_PORT ?? "8443", 10),
      sitesUrl: process.env.KNOTPLANE_SITES_URL ?? "http://sites.localhost:4311",
      ...store.state(),
      resources: resources.listResources(),
      changes: changes.list(),
      gitConnections: github.list(),
      backups: backups.list(),
    });
  });
  app.post("/api/v1/platform/:domain/:action", async (context) => {
    const domain = context.req.param("domain"), action = context.req.param("action");
    if (!/^[a-z][a-z0-9-]{0,62}$/.test(domain) || !/^[a-z][A-Za-z0-9_-]{0,62}$/.test(action)) return error("Platform route is invalid", 404);
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    const authorization = context.req.header("authorization");
    const bearer = authorization?.match(/^Bearer (kp_cap_[A-Za-z0-9_-]{20,})$/)?.[1];
    try {
      if (authorization !== undefined) {
        if (!bearer) return error("A valid platform capability is required", 401);
        return context.json(await platform.executeCapability(bearer, domain, action, body));
      }
      const denied = requireAuth(context.req.raw, store);
      if (denied) return denied;
      if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
      return context.json(await platform.executeOwner(domain, action, body));
    } catch (failure) {
      if (failure instanceof ApprovalRequired) return context.json({ approvalRequired: true, approval: failure.plan }, 202);
      return error(platformError(failure), 409);
    }
  });
  app.post("/api/v1/projects", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) {
      return error("Cross-origin request rejected", 403);
    }
    const body = await jsonBody(context.req.raw);
    const name = stringField(body?.name, "name");
    if (!name) return error("Project name must be 1 to 80 safe characters");
    try {
      return context.json(store.createProject(name), 201);
    } catch {
      return error("A project with that name already exists", 409);
    }
  });
  app.get("/api/v1/projects/:id/variables", (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    try { return context.json(store.sharedVariables.metadata("project", context.req.param("id"))); }
    catch { return error("Project variables were not found", 404); }
  });
  app.post("/api/v1/projects/:id/variables", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    try { return context.json(store.sharedVariables.update("project", context.req.param("id"), body)); }
    catch (failure) { return error(failure instanceof Error ? failure.message : "Could not update project variables", 409); }
  });
  app.post("/api/v1/environments", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) {
      return error("Cross-origin request rejected", 403);
    }
    const body = await jsonBody(context.req.raw);
    const projectId = stringField(
      body?.projectId,
      "projectId",
      /^[0-9a-f-]{36}$/,
    );
    const name = stringField(body?.name, "name");
    if (!projectId || !name) {
      return error("A projectId and environment name are required");
    }
    try {
      return context.json(store.createEnvironment(projectId, name, {
        protected: body?.protected === true,
      }), 201);
    } catch (failure) {
      return error(
        failure instanceof Error
          ? failure.message
          : "Could not create environment",
        409,
      );
    }
  });
  app.get("/api/v1/environments/:id/variables", (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    try { return context.json(store.sharedVariables.metadata("environment", context.req.param("id"))); }
    catch { return error("Environment variables were not found", 404); }
  });
  app.post("/api/v1/environments/:id/variables", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    try { return context.json(store.sharedVariables.update("environment", context.req.param("id"), body)); }
    catch (failure) { return error(failure instanceof Error ? failure.message : "Could not update environment variables", 409); }
  });
  app.post("/api/v1/changes", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    try {
      return context.json(changes.plan(body), 201);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not plan changes", 409);
    }
  });
  app.post("/api/v1/changes/sync", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    try {
      return context.json(changes.planSelectedSync(body), 201);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not plan selected sync", 409);
    }
  });
  app.get("/api/v1/changes/:id", (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    const change = changes.get(context.req.param("id"));
    return change ? context.json(change) : error("Change not found", 404);
  });
  app.post("/api/v1/changes/:id/:action", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    const action = context.req.param("action");
    if (!["approve", "reject", "apply", "retry", "discard"].includes(action)) return error("Unsupported change action", 404);
    const body = await jsonBody(context.req.raw);
    if (!body || typeof body.specHash !== "string") return error("A change specHash is required");
    try {
      return context.json(changes.act(context.req.param("id"), action, body.specHash));
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not update change", 409);
    }
  });
  app.post("/api/v1/backups", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    const resourceId = stringField(body?.resourceId, "resourceId", /^[0-9a-f-]{36}$/);
    if (!resourceId) return error("A PostgreSQL resourceId is required");
    try {
      const job = backups.create(resourceId, context.req.header("idempotency-key")?.slice(0, 160));
      void backups.tick();
      return context.json(job, 202);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not create backup", 409);
    }
  });
  app.get("/api/v1/backups/:id", (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    const job = backups.get(context.req.param("id"));
    return job ? context.json(job) : error("Backup not found", 404);
  });
  app.post("/api/v1/backups/:id/restore", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    const environmentName = stringField(body?.environmentName, "environmentName");
    if (!environmentName) return error("A restore environmentName is required");
    try {
      const job = backups.restore(context.req.param("id"), environmentName, context.req.header("idempotency-key")?.slice(0, 160));
      void resourceReconciler.reconcileOne();
      void backups.tick();
      return context.json(job, 202);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not restore backup", 409);
    }
  });
  app.post("/api/v1/previews", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    try {
      return context.json(changes.preview(body), 201);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not create preview", 409);
    }
  });
  app.post("/api/v1/previews/:id/close", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    try {
      changes.close(context.req.param("id"));
      const environment = store.environment(context.req.param("id"));
      return environment ? context.json(environment) : error("Preview not found", 404);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not close preview", 409);
    }
  });
  app.post("/api/v1/git/connections", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    try {
      return context.json(github.connect(body), 201);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not connect GitHub", 409);
    }
  });
  app.post("/api/v1/git/connections/:id/disconnect", (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    try {
      github.disconnect(context.req.param("id"));
      return context.body(null, 204);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not disconnect GitHub", 404);
    }
  });
  app.post("/api/v1/git/connections/:id/watch-paths", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body || Object.keys(body).length !== 1 || !Object.hasOwn(body, "watchPaths"))
      return error("watchPaths is required", 400);
    try {
      return context.json(github.setWatchPaths(context.req.param("id"), body.watchPaths));
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "Could not update GitHub watch paths";
      return error(message, message === "GitHub connection not found" ? 404 : 400);
    }
  });
  app.post("/api/v1/webhooks/github/:id", (context) => github.webhook(context.req.param("id"), context.req.raw));
  app.get("/api/v1/github-app", (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    return context.json(githubApp.status());
  });
  app.post("/api/v1/github-app/manifest", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!githubAppOriginAllowed(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    if (!githubAppPublicUrlAllowed(body.publicUrl, context.req.raw, passkeys)) return error("publicUrl must match the configured browser origin");
    try {
      return context.json(githubApp.start(body, sessionId(context.req.raw)!));
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not start GitHub App setup", 409);
    }
  });
  app.post("/api/v1/github-app/callback", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!githubAppOriginAllowed(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    try {
      return context.json(await githubApp.complete(body, sessionId(context.req.raw)!));
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not complete GitHub App setup", 409);
    }
  });
  app.post("/api/v1/github-app/configure", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!githubAppOriginAllowed(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    if (!githubAppPublicUrlAllowed(body.publicUrl, context.req.raw, passkeys)) return error("publicUrl must match the configured browser origin");
    try {
      await githubApp.configure(body);
      return context.json(githubApp.status());
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not configure GitHub App", 409);
    }
  });
  app.post("/api/v1/github-app/disconnect", (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!githubAppOriginAllowed(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    try {
      // The App settings and every App-owned connection must disappear as one
      // transaction. Source provenance deliberately remains in Store so a
      // later build cannot fall back to unauthenticated Git transport.
      githubApp.disconnect(() => github.disconnectAppConnections());
      return context.json(githubApp.status());
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not disconnect GitHub App", 409);
    }
  });
  app.get("/api/v1/github-app/repositories", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    try {
      return context.json({ repositories: await githubApp.repositories() });
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not list GitHub App repositories", 409);
    }
  });
  app.post("/api/v1/github-app/connections", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!githubAppOriginAllowed(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    const installationId = typeof body.installationId === "number" && Number.isSafeInteger(body.installationId) ? body.installationId : null;
    const repositoryId = typeof body.repositoryId === "number" && Number.isSafeInteger(body.repositoryId) ? body.repositoryId : null;
    if (!installationId || !repositoryId) return error("A valid GitHub App installation and repository are required");
    try {
      const repositories = await githubApp.repositories();
      const repository = repositories.find((item) => item.installationId === installationId && item.repositoryId === repositoryId);
      if (!repository) return error("The selected repository is not installed for this GitHub App", 404);
      return context.json(github.connectApp({
        serviceId: body.serviceId,
        repositoryId,
        installationId,
        repository: repository.repository,
        branch: body.branch,
        autoDeploy: body.autoDeploy,
        previews: body.previews,
      }), 201);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not connect GitHub App repository", 409);
    }
  });
  app.post("/api/v1/github-app/import", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!githubAppOriginAllowed(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    const input = gitHubAppImportRequest(body);
    if (!input) return error("A valid GitHub App import declaration is required");
    const rawKey = context.req.header("idempotency-key");
    if (!rawKey || rawKey.length > 128) return error("A valid Idempotency-Key is required", 400);
    const key = rawKey;
    const fingerprint = gitHubAppImportFingerprint(input);
    try {
      const replay = github.importRequest(key);
      if (replay) {
        if (replay.inputFingerprint !== fingerprint) return error("Idempotency-Key was already used for a different import", 409);
        const change = changes.get(replay.changeId);
        if (!change) return error("GitHub App import is unavailable", 409);
        const serviceName = change.items.find((item) => item.kind === "service")?.name;
        const serviceId = serviceName ? store.state().services.find((service) => service.environmentId === change.environmentId && service.name === serviceName)?.id : undefined;
        return context.json({ change, repository: replay.repository, branch: replay.branch, sha: replay.sha, ...(serviceId ? { serviceId } : {}) }, 201);
      }
      const environment = store.environment(input.environmentId);
      if (!environment || environment.closedAt || (environment.expiresAt !== null && environment.expiresAt <= Date.now()))
        return error("Environment is unavailable", 409);
      if (store.state().services.some((service) => service.environmentId === input.environmentId && service.name === input.name))
        return error("A service with this name already exists", 409);
      const initialApp = githubApp.status();
      if (!initialApp.configured || !initialApp.appId) return error("GitHub App is not configured", 409);
      const initialSettingsFingerprint = github.appSettingsFingerprint();
      const repositories = await githubApp.repositories();
      const repository = repositories.find((item) => item.installationId === input.installationId && item.repositoryId === input.repositoryId);
      if (!repository) return error("The selected repository is not installed for this GitHub App", 404);
      const branch = input.branch ?? repository.defaultBranch;
      const sha = await githubApp.resolveCommit(repository, branch);
      // Every async call above is followed by a synchronous recheck. A repo,
      // App, environment, or same-name service cannot change underneath the
      // sealed declaration that is about to be persisted.
      const currentEnvironment = store.environment(input.environmentId);
      if (!currentEnvironment || currentEnvironment.closedAt || (currentEnvironment.expiresAt !== null && currentEnvironment.expiresAt <= Date.now()))
        return error("Environment is unavailable", 409);
      const afterAwaitReplay = github.importRequest(key);
      if (afterAwaitReplay) {
        if (afterAwaitReplay.inputFingerprint !== fingerprint) return error("Idempotency-Key was already used for a different import", 409);
        const change = changes.get(afterAwaitReplay.changeId);
        if (!change) return error("GitHub App import is unavailable", 409);
        const serviceName = change.items.find((item) => item.kind === "service")?.name;
        const serviceId = serviceName ? store.state().services.find((service) => service.environmentId === change.environmentId && service.name === serviceName)?.id : undefined;
        return context.json({ change, repository: afterAwaitReplay.repository, branch: afterAwaitReplay.branch, sha: afterAwaitReplay.sha, ...(serviceId ? { serviceId } : {}) }, 201);
      }
      if (store.state().services.some((service) => service.environmentId === input.environmentId && service.name === input.name))
        return error("A service with this name already exists", 409);
      const currentApp = githubApp.status();
      const currentSettingsFingerprint = github.appSettingsFingerprint();
      if (!currentApp.configured || !currentApp.appId || currentApp.appId !== initialApp.appId || currentSettingsFingerprint !== initialSettingsFingerprint) return error("GitHub App is no longer configured", 409);
      const subdirectory = input.spec.source.kind === "git" ? input.spec.source.subdirectory : undefined;
      store.db.exec("SAVEPOINT github_app_import_route");
      let change;
      try {
        const beforePlan = github.importRequest(key);
        if (beforePlan) throw new Error("GitHub App import idempotency conflict");
        change = changes.plan({ environmentId: input.environmentId, services: [{ name: input.name, kind: input.spec.kind, git: { url: `https://github.com/${repository.repository}.git`, ref: sha, ...(subdirectory === undefined ? {} : { subdirectory }) }, ...(input.spec.port === undefined ? {} : { port: input.spec.port }), domains: input.spec.domains, variables: {}, bindings: {}, limits: input.spec.limits }] });
        const appId = currentApp.appId;
        github.scheduleImport({ changeId: change.id, environmentId: input.environmentId, serviceName: input.name, appId, installationId: repository.installationId, repositoryId: repository.repositoryId, repository: repository.repository, branch, autoDeploy: input.autoDeploy, previews: input.previews, settingsFingerprint: initialSettingsFingerprint }, key, sha, fingerprint);
        if (change.status === "validated") change = changes.act(change.id, "apply", change.specHash);
        store.db.exec("RELEASE SAVEPOINT github_app_import_route");
      } catch (failure) {
        store.db.exec("ROLLBACK TO SAVEPOINT github_app_import_route; RELEASE SAVEPOINT github_app_import_route");
        throw failure;
      }
      const serviceId = change.status === "awaiting_approval" ? undefined : store.state().services.find((service) => service.environmentId === input.environmentId && service.name === input.name)?.id;
      if (change.status !== "awaiting_approval") void reconciler.reconcileOne();
      return context.json({ change, repository: repository.repository, branch, sha, ...(serviceId ? { serviceId } : {}) }, 201);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not import GitHub App repository", 409);
    }
  });
  app.post("/api/v1/webhooks/github-app", async (context) => {
    const secret = githubApp.webhookSecret();
    if (!secret) return error("GitHub App is not configured", 404);
    return github.appWebhook(context.req.raw, secret);
  });
  app.post("/api/v1/services", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) {
      return error("Cross-origin request rejected", 403);
    }
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    const environmentId = stringField(
      body.environmentId,
      "environmentId",
      /^[0-9a-f-]{36}$/,
    );
    const name = stringField(body.name, "name");
    const spec = serviceSpec(body);
    if (!environmentId || !name || !spec) {
      return error("A valid service spec is required");
    }
    const writeDenied = directWriteDenied(store, environmentId);
    if (writeDenied) return writeDenied;
    const key = context.req.header("idempotency-key")?.slice(0, 128) ?? null;
    try {
      const result = store.createService(environmentId, name, spec, key);
      void reconciler.reconcileOne();
      return context.json(result, 202);
    } catch (failure) {
      return error(
        failure instanceof Error ? failure.message : "Could not create service",
        409,
      );
    }
  });
  app.post("/api/v1/resources", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) {
      return error("Cross-origin request rejected", 403);
    }
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    const environmentId = stringField(
      body.environmentId,
      "environmentId",
      /^[0-9a-f-]{36}$/,
    );
    const name = stringField(body.name, "name", /^[a-z][a-z0-9-]{0,62}$/);
    const type = body.type === "postgresql" || body.type === "valkey"
      ? body.type
      : null;
    if (!environmentId || !name || !type) {
      return error(
        "A valid environmentId, resource name and type are required",
      );
    }
    const writeDenied = directWriteDenied(store, environmentId);
    if (writeDenied) return writeDenied;
    try {
      const result = resources.createResource(
        environmentId,
        name,
        type as ResourceType,
      );
      void resourceReconciler.reconcileOne();
      return context.json(result, 202);
    } catch (failure) {
      return error(
        failure instanceof Error
          ? failure.message
          : "Could not create resource",
        409,
      );
    }
  });
  app.post("/api/v1/services/:id/deploy", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) {
      return error("Cross-origin request rejected", 403);
    }
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    const spec = serviceSpec(body);
    if (!spec) return error("A valid deployment spec is required");
    const writeDenied = serviceDirectWriteDenied(store, context.req.param("id"));
    if (writeDenied) return writeDenied;
    const key = context.req.header("idempotency-key")?.slice(0, 128) ?? null;
    try {
      const result = store.deploy(
        context.req.param("id"),
        spec,
        key,
        body.variables === undefined,
        body.bindings === undefined,
        body.links === undefined,
        body.preDeploy === undefined,
        body.rpc === undefined,
        body.rpcBindings === undefined,
      );
      void reconciler.reconcileOne();
      return context.json(result, 202);
    } catch (failure) {
      return error(
        failure instanceof Error ? failure.message : "Could not deploy service",
        404,
      );
    }
  });
  app.post("/api/v1/services/:id/rollback", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) {
      return error("Cross-origin request rejected", 403);
    }
    const key = context.req.header("idempotency-key")?.slice(0, 128) ?? null;
    try {
      const writeDenied = serviceDirectWriteDenied(store, context.req.param("id"));
      if (writeDenied) return writeDenied;
      const result = store.rollback(context.req.param("id"), key);
      void reconciler.reconcileOne();
      return context.json(result, 202);
    } catch (failure) {
      return error(
        failure instanceof Error
          ? failure.message
          : "Could not roll back service",
        409,
      );
    }
  });
  app.get("/api/v1/services/:id/logs", (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    const tail = Number.parseInt(context.req.query("tail") ?? "100", 10);
    if (!Number.isInteger(tail) || tail < 1 || tail > 1_000) {
      return error("tail must be between 1 and 1000");
    }
    const serviceId = context.req.param("id");
    const scope = store.logScopeFor(serviceId);
    if (!scope) return error("Service not found", 404);
    return agent
      .logs({ ...scope, tail })
      .then((result) =>
        context.json({
          logs: redactLogs(result.logs, store.sensitiveValuesFor(serviceId)),
        })
      )
      .catch((failure: unknown) =>
        error(
          failure instanceof Error ? failure.message : "Could not fetch logs",
          502,
        )
      );
  });
  app.get("/api/v1/services/:id/rpc/usage", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    const serviceId = context.req.param("id");
    const scope = store.logScopeFor(serviceId);
    if (!scope) return error("Service not found", 404);
    try {
      // RPC audit records are receiver-authenticated, but Agent logs are not
      // an authority by themselves. The collector verifies HMACs and accepts
      // only this receiver/environment before durable de-duplication.
      await collectRpcUsage(store, agent, true);
      return context.json({ items: rpcUsage(store, serviceId) });
    } catch (failure) {
      return error(
        failure instanceof Error ? failure.message : "Could not collect RPC usage",
        502,
      );
    }
  });
  app.post("/api/v1/services/:id/rpc/plan", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    if (Object.keys(body).some((key) => key !== "rpc" && key !== "rpcBindings"))
      return error("Only rpc and rpcBindings can be changed by this endpoint");
    const serviceId = context.req.param("id");
    if (!store.logScopeFor(serviceId)) return error("Service not found", 404);
    try {
      // The helper is intentionally the only RPC mutation path. It snapshots
      // the rest of the current spec and passes through ordinary Change
      // approval instead of allowing protected environments to be updated
      // directly.
      return context.json(changes.planServiceRpc(serviceId, {
        ...(Object.hasOwn(body, "rpc") ? { rpc: body.rpc } : {}),
        ...(Object.hasOwn(body, "rpcBindings") ? { rpcBindings: body.rpcBindings } : {}),
      }), 201);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not plan RPC changes", 409);
    }
  });
  app.post("/api/v1/services/:id/desired", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) {
      return error("Cross-origin request rejected", 403);
    }
    const body = await jsonBody(context.req.raw);
    const desired = body?.desired;
    if (desired !== "running" && desired !== "stopped") {
      return error("desired must be running or stopped");
    }
    const writeDenied = serviceDirectWriteDenied(store, context.req.param("id"));
    if (writeDenied) return writeDenied;
    const key = context.req.header("idempotency-key")?.slice(0, 128) ?? null;
    try {
      const result = store.setDesired(
        context.req.param("id"),
        desired as DesiredState,
        key,
      );
      void reconciler.reconcileOne();
      return context.json(result, 202);
    } catch (failure) {
      return error(
        failure instanceof Error ? failure.message : "Could not update service",
        404,
      );
    }
  });
  app.get("/api/v1/operations/:id", (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    const operation = store.getOperation(context.req.param("id"));
    if (operation) return context.json(operation);
    const resourceOperation = store.db
      .prepare(
        "SELECT id, resource_id, state, error, attempts, next_attempt_at, created_at, updated_at FROM resource_operations WHERE id = ?",
      )
      .get(context.req.param("id")) as Record<string, unknown> | undefined;
    return resourceOperation
      ? context.json({
        id: String(resourceOperation.id),
        resourceId: String(resourceOperation.resource_id),
        state: String(resourceOperation.state),
        error: resourceOperation.error as string | null,
        attempts: Number(resourceOperation.attempts),
        nextAttemptAt: Number(resourceOperation.next_attempt_at),
        createdAt: Number(resourceOperation.created_at),
        updatedAt: Number(resourceOperation.updated_at),
      })
      : error("Operation not found", 404);
  });
  app.get("/*", async (context) => {
    const requested = context.req.path;
    const directAsset = await staticAsset(publicDir, requested);
    if (directAsset) return directAsset;
    if (requested.startsWith("/api/") || requested.startsWith("/assets/") || extname(requested)) return error("Not found", 404);
    if (!spaRoute(requested)) return error("Not found", 404);
    const response = await asset(publicDir, "index.html", "text/html; charset=utf-8");
    response.headers.set("cache-control", "no-store");
    return response;
  });
  app.notFound(() => error("Not found", 404));
  return app;
}

function redactLogs(logs: string, values: string[]): string {
  let redacted = logs;
  for (const value of values) {
    redacted = redacted.split(value).join("[REDACTED]");
  }
  return redacted.replace(
    /(authorization|cookie|set-cookie|x-api-key)\s*[:=]\s*[^\s]+/gi,
    "$1=[REDACTED]",
  );
}
