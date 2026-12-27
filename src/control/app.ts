import { Hono } from "hono";
import { readFile } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import {
  expirePasskeyChallengeCookie,
  expireSessionCookie,
  hashPassword,
  setupPasskeyCookie,
  expireSetupPasskeyCookie,
  parseCookies,
  passkeyChallengeCookie,
  sessionCookie,
  verifyPassword,
} from "./auth.ts";
import type { AgentClient } from "./agent-client.ts";
import type { Reconciler } from "./reconciler.ts";
import type { ResourceReconciler } from "./resource-reconciler.ts";
import type { SessionPrincipal, Store, TeamRole } from "./store.ts";
import type { ResourceStore, ResourceType } from "./resources.ts";
import type { DesiredState } from "./types.ts";
import { serviceSpec } from "./service-spec.ts";
import { Changes } from "./changes.ts";
import { GitHub } from "./github.ts";
import { GitHubApp } from "./github-app.ts";
import { gitHubAppImportFingerprint, gitHubAppImportRequest } from "./github-import.ts";
import { Backups } from "./backups.ts";
import { PreviewDatabases } from "./preview-databases.ts";
import { ServiceVolumeBackups } from "./service-volume-backups.ts";
import { ApprovalRequired, Platform } from "./platform.ts";
import { collectRpcUsage, rpcUsage } from "./rpc-runtime.ts";
import { PasskeyError, PasskeyManager } from "./passkeys.ts";
import { receiveInboundWebhook, receiveProviderWebhook } from "./automation.ts";
import { auditMetadata, exportOtlpMetrics, prometheusMetrics } from "./observability.ts";
import { Observability, ObservabilityError } from "./observability-projects.ts";
import { AppAuth, AppAuthError, mountAppAuthRoutes } from "./app-auth.ts";
import { ObservabilityGitHub } from "./observability-github.ts";
import { mountObservabilityGitHubRoutes } from "./observability-github-routes.ts";
import { ObservabilityAlerts } from "./observability-alerts.ts";
import type { TrafficCollector } from "./traffic.ts";
import { boundedUtf8, jsonContentType } from "./body.ts";
import { handleSignedRequest } from "./s3-storage.ts";
import { executeConsole, openConsoleTunnel } from "./console.ts";
import { adminDomain as normalizedAdminDomain, adminBootstrapFromEnvironment, type AdminBootstrap } from "./admin-bootstrap.ts";
import { StatusPages } from "./status-page.ts";
import { statusHeaders, statusHtml } from "../status/public.ts";
import { CloudflareReconciler } from "./cloudflare.ts";
import { applyComposeImport, composeImportTargets, ComposeImportError, planComposeImport } from "./compose-import.ts";
import { HostUpdateControl, HostUpdateError } from "./host-update.ts";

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
  previewDatabases?: PreviewDatabases;
  serviceVolumeBackups?: ServiceVolumeBackups;
  platform?: Platform;
  passkeys?: PasskeyManager | null;
  adminBootstrap?: AdminBootstrap;
  passkeyAdminDomain?: string;
  /** Only for isolated in-process fixture apps. Production never sets this. */
  allowPasswordSetupForTests?: true;
  traffic?: TrafficCollector;
  observability?: Observability;
  observabilityAlerts?: ObservabilityAlerts;
  hostUpdate?: HostUpdateControl | null;
}

const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,79}$/;
const rateLimits = new Map<string, { count: number; resetAt: number }>();
type RequestAdminContext = { store?: Store; adminBootstrap?: AdminBootstrap; passkeyAdminDomain?: string };
const requestAdminContexts = new WeakMap<Request, RequestAdminContext>();
const requestClientAddresses = new WeakMap<Request, string>();

function error(message: string, status = 400): Response {
  return Response.json({ error: message }, { status });
}
function publicStatusNotFound(): Response {
  const response = error("Not found", 404);
  response.headers.set("cache-control", "no-store");
  response.headers.set("x-content-type-options", "nosniff");
  response.headers.set("referrer-policy", "no-referrer");
  return response;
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
function requestAdminContext(request: Request, store?: Store, adminBootstrap?: AdminBootstrap): RequestAdminContext {
  return requestAdminContexts.get(request) ?? { store, adminBootstrap };
}
function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.hostname === "localhost" || url.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}
function publicAdminOrigin(request: Request, origin: string, store?: Store, adminBootstrap?: AdminBootstrap): boolean {
  const context = requestAdminContext(request, store, adminBootstrap);
  if (!context.store || !context.adminBootstrap?.enabled) return false;
  const expected = configuredBrowserOrigins(null, context.store, context.adminBootstrap);
  const configuredDomain = Boolean(context.passkeyAdminDomain) && origin === `https://${context.passkeyAdminDomain}`;
  return (expected.has(origin) || configuredDomain) && origin.startsWith("https://") && request.headers.get("x-knotplane-admin-origin") === origin;
}
function sameOrigin(request: Request, passkeys: PasskeyManager | null = null, store?: Store, adminBootstrap?: AdminBootstrap): boolean {
  const origin = request.headers.get("origin");
  const context = requestAdminContext(request, store, adminBootstrap);
  if (context.adminBootstrap?.enabled) {
    if (origin) return publicAdminOrigin(request, origin, context.store, context.adminBootstrap) || isLoopbackOrigin(origin) && origin === requestOrigin(request);
    const marker = request.headers.get("x-knotplane-admin-origin");
    if (marker && publicAdminOrigin(request, marker, context.store, context.adminBootstrap)) return true;
    return isLoopbackOrigin(requestOrigin(request));
  }
  if (origin) {
    if (origin === requestOrigin(request)) return true;
    return configuredBrowserOrigins(passkeys).has(origin);
  }
  return true;
}
function samePasskeyOrigin(request: Request, passkeys: PasskeyManager | null): boolean {
  const origin = request.headers.get("origin");
  const context = requestAdminContext(request);
  if (context.adminBootstrap?.enabled && origin && !publicAdminOrigin(request, origin) && !(origin === passkeys?.config.origin && isLoopbackOrigin(origin))) return false;
  return Boolean(passkeys && origin === passkeys.config.origin);
}
function configuredBrowserOrigins(passkeys: PasskeyManager | null, store?: Store, adminBootstrap?: AdminBootstrap): Set<string> {
  const origins = new Set<string>();
  for (const value of [passkeys?.config.origin, process.env.KNOTPLANE_PUBLIC_ORIGIN]) {
    if (!value) continue;
    try {
      const parsed = new URL(value);
      const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
      if (parsed.origin === value && (parsed.protocol === "https:" || (local && parsed.protocol === "http:"))) origins.add(parsed.origin);
    } catch { /* an invalid optional deployment setting must not become trusted */ }
  }
  if (adminBootstrap?.enabled && store) {
    origins.add(`https://${adminBootstrap.publicIp}`);
    const domain = store.adminDomain();
    if (domain && normalizedAdminDomain(domain) === domain) origins.add(`https://${domain}`);
  }
  return origins;
}
function githubAppOriginAllowed(request: Request, passkeys: PasskeyManager | null): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  if (origin === requestOrigin(request) || publicAdminOrigin(request, origin)) return true;
  return !requestAdminContext(request).adminBootstrap?.enabled && configuredBrowserOrigins(passkeys).has(origin);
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
function secureCookie(request: Request, passkeys: PasskeyManager | null, store?: Store, adminBootstrap?: AdminBootstrap): boolean {
  const context = requestAdminContext(request, store, adminBootstrap);
  const origin = request.headers.get("origin");
  if (context.adminBootstrap?.enabled) {
    if (origin) return publicAdminOrigin(request, origin, context.store, context.adminBootstrap);
    const marker = request.headers.get("x-knotplane-admin-origin");
    return Boolean(marker && publicAdminOrigin(request, marker, context.store, context.adminBootstrap));
  }
  return new URL(request.url).protocol === "https:" || [...configuredBrowserOrigins(passkeys)].some((value) => value.startsWith("https://"));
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
function currentPrincipal(request: Request, store: Store): SessionPrincipal | null {
  return store.sessionPrincipal(sessionId(request));
}
function requireOwner(request: Request, store: Store): Response | null {
  const principal = currentPrincipal(request, store);
  if (!principal) return error("Authentication required", 401);
  return principal.owner ? null : error("Owner access is required", 403);
}
function requireScope(
  request: Request,
  store: Store,
  minimum: TeamRole | "owner",
  projectId: string | null | undefined,
  environmentId?: string | null,
): Response | null {
  const principal = currentPrincipal(request, store);
  if (!principal) return error("Authentication required", 401);
  if (!projectId || !store.canAccess(principal, minimum, projectId, environmentId))
    return error("You do not have permission for this scope", 403);
  return null;
}
function requireEnvironmentScope(
  request: Request,
  store: Store,
  minimum: TeamRole | "owner",
  environmentId: string,
): Response | null {
  const principal = currentPrincipal(request, store);
  if (!principal) return error("Authentication required", 401);
  return store.canAccessEnvironment(principal, minimum, environmentId)
    ? null
    : error("You do not have permission for this environment", 403);
}
function requireServiceScope(
  request: Request,
  store: Store,
  minimum: TeamRole | "owner",
  serviceId: string,
): Response | null {
  const environmentId = store.serviceEnvironmentId(serviceId);
  return environmentId ? requireEnvironmentScope(request, store, minimum, environmentId) : error("Service not found", 404);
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
  const previewDatabases = dependencies.previewDatabases ?? new PreviewDatabases(store, resources, backups, agent);
  changes.setResourceCreationHook((changeId, environmentId, name, resourceId) =>
    previewDatabases.prepareResource(changeId, environmentId, name, resourceId));
  const serviceVolumeBackups = dependencies.serviceVolumeBackups ?? new ServiceVolumeBackups(store, agent);
  const platform = dependencies.platform ?? new Platform({ store, agent, backups, changes });
  const statusPages = new StatusPages(store);
  const cloudflare = new CloudflareReconciler(store);
  const observability = dependencies.observability ?? new Observability(store);
  const appAuth = new AppAuth(store);
  const observabilityAlerts = dependencies.observabilityAlerts ?? new ObservabilityAlerts(store);
  observabilityAlerts.migrateLegacy(observability.list());
  observability.setIssueObserver((issue) => {
    const project = observability.project(issue.projectId);
    if (project) observabilityAlerts.queue({ ...issue, observabilityProjectId: project.id, projectId: project.projectId });
  });
  const observabilityGitHub = new ObservabilityGitHub(store, githubApp);
  github.addAppWebhookListener(observabilityGitHub);
  const presentObservabilityIssue = (issue: ReturnType<Observability["issue"]>) => {
    if (!issue) return null;
    const git = observabilityGitHub.detail(issue.id);
    const release = issue.lastRelease
      ? observability.releases(issue.projectId).find((item) => item.version === issue.lastRelease)
      : undefined;
    const nativeServiceId = typeof release?.nativeServiceId === "string" ? release.nativeServiceId : undefined;
    const nativeService = nativeServiceId ? store.state().services.find((service) => service.id === nativeServiceId) : undefined;
    const repository = typeof release?.repository === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(release.repository)
      ? release.repository
      : undefined;
    const commitSha = typeof release?.commitSha === "string" && /^[0-9a-f]{7,64}$/i.test(release.commitSha)
      ? release.commitSha
      : undefined;
    return {
      ...issue,
      githubIssue: git.githubIssue,
      pullRequests: git.pullRequests.map((pull) => ({ number: pull.pullNumber, url: pull.pullUrl, title: null, mergedAt: pull.merged ? issue.lastSeen : null })),
      ...(nativeService && release ? {
        nativeDeployment: {
          serviceId: nativeService.id,
          environmentId: nativeService.environmentId,
          revisionId: typeof release.deploymentId === "string" ? release.deploymentId : nativeService.revisionId,
          ...(commitSha ? { commitSha } : {}),
          ...(repository && commitSha ? { commitUrl: `https://github.com/${repository}/commit/${commitSha}` } : {}),
        },
      } : {}),
    };
  };
  const passkeys = dependencies.passkeys ?? null;
  const hostUpdate = dependencies.hostUpdate ?? null;
  const adminBootstrap = dependencies.adminBootstrap ?? adminBootstrapFromEnvironment();
  const passkeyAdminDomain = dependencies.passkeyAdminDomain;
  const app = new Hono();
  app.use("*", async (context, next) => {
    requestAdminContexts.set(context.req.raw, { store, adminBootstrap, passkeyAdminDomain });
    const incoming = (context.env ?? {}) as { incoming?: { socket?: { remoteAddress?: unknown } } };
    const remoteAddress = incoming.incoming?.socket?.remoteAddress;
    // This comes from Node's accepted socket. Do not accept X-Forwarded-For
    // here because the Control Plane does not configure a trusted proxy list.
    requestClientAddresses.set(context.req.raw, typeof remoteAddress === "string" && remoteAddress.length <= 128 ? remoteAddress : "unavailable");
    try {
      await next();
    } finally {
      requestAdminContexts.delete(context.req.raw);
      requestClientAddresses.delete(context.req.raw);
    }
  });
  mountAppAuthRoutes(app, {
    auth: appAuth,
    store,
    currentPrincipal: (request) => currentPrincipal(request, store),
    requireScope: (request, minimum, projectId, environmentId) =>
      requireScope(request, store, minimum, projectId, environmentId),
    sameOrigin: (request) => sameOrigin(request, passkeys, store, adminBootstrap),
    audit: (actor, type, target, detail) => store.auditEvent(actor, type, target, detail),
    applyServiceBinding: (config, apiOrigin) => {
      if (!config.serviceId) throw new AppAuthError("Choose a target service before applying the authentication binding", 409);
      const denied = serviceDirectWriteDenied(store, config.serviceId);
      if (denied) throw new AppAuthError("The target service accepts changes through an approved change set", 409);
      return store.applyAppAuthBinding(config.serviceId, config.id, apiOrigin);
    },
    clientAddress: (request) => requestClientAddresses.get(request) ?? "unavailable",
  });

  const githubAppLanding = async () => {
    const response = await asset(publicDir, "index.html", "text/html; charset=utf-8");
    response.headers.set("cache-control", "no-store");
    response.headers.set("referrer-policy", "no-referrer");
    return response;
  };
  app.get("/github-app/callback", githubAppLanding);
  app.get("/github-app/installed", githubAppLanding);

  app.get("/status/:publicId/snapshot.json", (context) => {
    const snapshot = statusPages.snapshot(context.req.param("publicId"));
    if (!snapshot) return publicStatusNotFound();
    return new Response(JSON.stringify(snapshot), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    });
  });
  app.get("/status/:publicId", (context) => {
    const snapshot = statusPages.snapshot(context.req.param("publicId"));
    if (!snapshot) return publicStatusNotFound();
    return new Response(statusHtml(snapshot), { headers: statusHeaders() });
  });

  app.get("/api/v1/session", (context) =>
    context.json({
      initialized: store.initialized(),
      authenticated: store.validSession(sessionId(context.req.raw)),
      passkeysAvailable: Boolean(passkeys && (!adminBootstrap.enabled || requestOrigin(context.req.raw) === passkeys.config.origin || publicAdminOrigin(context.req.raw, passkeys.config.origin))),
      ...(adminBootstrap.enabled ? { adminDomainEnabled: true } : {}),
      ...(!store.initialized() && passkeys ? { passkeySetupOrigin: passkeys.config.origin } : {}),
    }));
  app.post("/api/v1/setup", async (context) => {
    if (!dependencies.allowPasswordSetupForTests) return error("First-owner setup now requires a passkey", 410);
    if (!sameOrigin(context.req.raw, passkeys, store, adminBootstrap)) {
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
    const requestedDomain = typeof body?.adminDomain === "string" ? body.adminDomain.trim() : "";
    if (requestedDomain && !adminBootstrap.enabled) return error("Admin domains are not enabled", 400);
    const domain = requestedDomain ? await adminBootstrap.validateDomain(requestedDomain) : undefined;
    if (requestedDomain && !domain) return error("Admin domain must resolve directly to this server IP", 400);
    const passwordHash = await hashPassword(password);
    if (store.initialized() || store.setupToken() !== token) return error("Knotplane is already initialized", 409);
    try {
      adminBootstrap.publish(domain ?? undefined);
    } catch {
      return error("Admin route could not be configured", 503);
    }
    const ownerId = store.completeSetup(passwordHash, domain ?? undefined);
    const session = store.createSession(ownerId, sessionTtlMs);
    context.header(
      "set-cookie",
      sessionCookie(session, secureCookie(context.req.raw, passkeys, store, adminBootstrap)),
    );
    return context.json({ initialized: true }, 201);
  });
  app.post("/api/v1/setup/passkey/options", async (context) => {
    const request = context.req.raw;
    if (!passkeys || !samePasskeyOrigin(request, passkeys)) return error("Cross-origin request rejected", 403);
    if (store.initialized()) return error("Knotplane is already initialized", 409);
    if (limited(request)) return error("Too many setup attempts", 429);
    const body = await passkeyJsonBody(request);
    if (!body) return error("A valid JSON request body is required", 400);
    const token = store.setupToken();
    if (!token || body.token !== token) return error("Invalid setup token", 401);
    const ceremony = await passkeys.setupRegistrationOptions(token);
    // An overlapping setup can finish while options are being generated.
    if (store.initialized() || store.setupToken() !== token) return error("Knotplane is already initialized", 409);
    context.header("cache-control", "no-store");
    context.header("set-cookie", setupPasskeyCookie(ceremony.challengeId, ceremony.browserToken, secureCookie(request, passkeys)));
    return context.json({ publicKey: ceremony.options });
  });
  app.post("/api/v1/setup/passkey/verify", async (context) => {
    const request = context.req.raw;
    if (!passkeys || !samePasskeyOrigin(request, passkeys)) return error("Cross-origin request rejected", 403);
    if (store.initialized()) return error("Knotplane is already initialized", 409);
    if (limited(request)) return error("Too many setup attempts", 429);
    const body = await passkeyJsonBody(request);
    if (!body || !body.response) return error("A valid passkey response is required", 400);
    const token = store.setupToken();
    if (!token || body.token !== token) return error("Invalid setup token", 401);
    if (typeof body.recoveryKey !== "string" || !/^kp-recovery-[A-Za-z0-9_-]{32}$/.test(body.recoveryKey)) {
      return error("A valid recovery key is required", 400);
    }
    // Do not enroll a credential on one RP and then move the console to another.
    if ("adminDomain" in body) return error("Configure the admin domain on the host before setup", 400);
    const secure = secureCookie(request, passkeys);
    let credential: Awaited<ReturnType<PasskeyManager["verifySetupRegistration"]>>;
    try {
      credential = await passkeys.verifySetupRegistration(token, parseCookies(context.req.header("cookie")).kp_setup_passkey, body.response);
    } catch {
      context.header("set-cookie", expireSetupPasskeyCookie(secure));
      return context.json({ error: "Passkey registration failed" }, 400);
    }
    const passwordHash = await hashPassword(body.recoveryKey);
    if (store.initialized() || store.setupToken() !== token) return error("Knotplane is already initialized", 409);
    try {
      const ownerId = store.completeSetup(passwordHash, passkeyAdminDomain, credential);
      const session = store.createSession(ownerId, sessionTtlMs);
      context.header("cache-control", "no-store");
      context.header("set-cookie", sessionCookie(session, secure));
      context.header("set-cookie", expireSetupPasskeyCookie(secure), { append: true });
      return context.json({ initialized: true }, 201);
    } catch {
      return error("Passkey setup could not be completed", 503);
    }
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
  app.post("/api/v1/team/login", async (context) => {
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    if (limited(context.req.raw)) return error("Too many login attempts", 429);
    const body = await jsonBody(context.req.raw);
    const email = typeof body?.email === "string" ? body.email : "";
    const password = typeof body?.password === "string" ? body.password : "";
    const principal = await store.authenticateTeam(email, (stored) => verifyPassword(password, stored));
    if (!principal) return error("Invalid credentials", 401);
    const session = store.createSession(principal.userId, sessionTtlMs);
    context.header("set-cookie", sessionCookie(session, secureCookie(context.req.raw, passkeys)));
    return context.json({ authenticated: true, user: { email: principal.email, displayName: principal.displayName } });
  });
  app.post("/api/v1/team/invitations/redeem", async (context) => {
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    if (limited(context.req.raw)) return error("Too many invitation attempts", 429);
    const body = await jsonBody(context.req.raw);
    const token = typeof body?.token === "string" ? body.token : "";
    const password = typeof body?.password === "string" ? body.password : "";
    const displayName = typeof body?.displayName === "string" ? body.displayName : undefined;
    if (password.length < 12 || password.length > 1024) return error("Password must be between 12 and 1024 characters");
    try {
      const activeInvitation = store.activeInvitation(token);
      if (!activeInvitation) return error("Invitation is invalid or expired", 409);
      const sessionPrincipal = currentPrincipal(context.req.raw, store);
      let verifiedExistingUserId: string | undefined;
      if (store.teamUserExists(activeInvitation.email)) {
        const sameMember = sessionPrincipal?.email?.toLowerCase() === activeInvitation.email;
        const passwordMember = sameMember ? sessionPrincipal : await store.authenticateTeam(activeInvitation.email, (stored) => verifyPassword(password, stored));
        if (!passwordMember) return error("Existing member authentication is required", 401);
        verifiedExistingUserId = passwordMember.userId;
      }
      const redeemed = store.redeemInvitation(token, await hashPassword(password), displayName, verifiedExistingUserId);
      const session = store.createSession(redeemed.user.userId, sessionTtlMs);
      context.header("set-cookie", sessionCookie(session, secureCookie(context.req.raw, passkeys)));
      return context.json({ authenticated: true, invitation: redeemed.invitation }, 201);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Invitation could not be redeemed", 409);
    }
  });
  app.post("/api/v1/logout", async (context) => {
    if (!sameOrigin(context.req.raw, passkeys)) {
      return error("Cross-origin request rejected", 403);
    }
    store.removeSession(sessionId(context.req.raw));
    context.header("set-cookie", expireSessionCookie(secureCookie(context.req.raw, passkeys)));
    return context.body(null, 204);
  });
  app.get("/api/v1/host-update", async (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    if (!hostUpdate) return context.json({ available: false, status: null, reason: "このホストでは管理画面から更新できません" }, 200, { "cache-control": "no-store" });
    return context.json(await hostUpdate.status(), 200, { "cache-control": "no-store" });
  });
  app.post("/api/v1/host-update", async (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    if (!hostUpdate) return error("このホストでは管理画面から更新できません", 503);
    const principal = currentPrincipal(context.req.raw, store)!;
    try {
      const status = await hostUpdate.request(principal.userId);
      store.auditEvent(principal.userId, "host.update.requested", status.requestId ?? null, null);
      return context.json(status, 202, { "cache-control": "no-store" });
    } catch (failure) {
      const updateError = failure instanceof HostUpdateError ? failure : null;
      return error(updateError?.message ?? "更新を要求できませんでした", updateError?.status ?? 500);
    }
  });
  app.get("/api/v1/networking/cloudflare", async (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    const network = store.cloudflareNetwork();
    if (!network) return error("Cloudflare networking is not configured", 404);
    return context.json({ ...network, connection: await cloudflare.status() });
  });
  app.put("/api/v1/networking/cloudflare", async (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body || typeof body.accountId !== "string" || typeof body.zoneId !== "string" || typeof body.zoneName !== "string" || typeof body.tunnelName !== "string" || (body.apiToken !== undefined && typeof body.apiToken !== "string")) {
      return error("Cloudflare network settings are invalid");
    }
    try {
      const network = store.configureCloudflareNetwork({ accountId: body.accountId, zoneId: body.zoneId, zoneName: body.zoneName, tunnelName: body.tunnelName, ...(typeof body.apiToken === "string" ? { apiToken: body.apiToken } : {}) });
      void reconciler.reconcileOne();
      return context.json(network, 200);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Cloudflare network settings are invalid", 409);
    }
  });
  app.get("/api/v1/team", (context) => {
    const principal = currentPrincipal(context.req.raw, store);
    if (!principal) return error("Authentication required", 401);
    if (!principal.owner) return error("Team administration requires the owner", 403);
    return context.json({ members: store.memberships(), invitations: store.invitations() });
  });
  app.post("/api/v1/team/invitations", async (context) => {
    const principal = currentPrincipal(context.req.raw, store);
    if (!principal) return error("Authentication required", 401);
    if (!principal.owner) return error("Team administration requires the owner", 403);
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    const email = typeof body?.email === "string" ? body.email : "";
    const role = body?.role;
    const projectId = typeof body?.projectId === "string" ? body.projectId : null;
    const environmentId = typeof body?.environmentId === "string" ? body.environmentId : null;
    const expiresAt = typeof body?.expiresAt === "number" ? body.expiresAt : undefined;
    if (role !== "admin" && role !== "developer" && role !== "viewer") return error("Invitation role is invalid");
    try {
      const result = store.createInvitation({ email, role, projectId, environmentId, expiresAt });
      // The plaintext token is intentionally returned exactly once. It is not
      // persisted, included in state, or written to audit records.
      return context.json(result, 201);
    } catch (failure) { return error(failure instanceof Error ? failure.message : "Invitation could not be created", 409); }
  });
  app.delete("/api/v1/team/invitations/:id", (context) => {
    const principal = currentPrincipal(context.req.raw, store);
    if (!principal) return error("Authentication required", 401);
    if (!principal.owner) return error("Team administration requires the owner", 403);
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    return store.revokeInvitation(context.req.param("id")) ? context.body(null, 204) : error("Invitation not found", 404);
  });
  app.delete("/api/v1/team/members/:userId", async (context) => {
    const principal = currentPrincipal(context.req.raw, store);
    if (!principal) return error("Authentication required", 401);
    if (!principal.owner) return error("Team administration requires the owner", 403);
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    const projectId = typeof body?.projectId === "string" ? body.projectId : "";
    const environmentId = typeof body?.environmentId === "string" ? body.environmentId : null;
    return store.revokeMembership(context.req.param("userId"), projectId, environmentId) ? context.body(null, 204) : error("Membership not found", 404);
  });
  app.get("/api/v1/passkeys", (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    if (!passkeys) return error("Passkeys are not configured", 503);
    const owner = store.owner();
    if (!owner) return error("Authentication required", 401);
    return context.json({ passkeys: passkeys.list(owner.id) });
  });
  app.post("/api/v1/passkeys/registration/options", async (context) => {
    const denied = requireOwner(context.req.raw, store);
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
    const denied = requireOwner(context.req.raw, store);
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
    const denied = requireOwner(context.req.raw, store);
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
    const principal = currentPrincipal(context.req.raw, store);
    if (!principal) return error("Authentication required", 401);
    const visible = store.visibleEnvironmentIds(principal);
    const visibleProjects = store.visibleProjectIds(principal);
    const state = store.state();
    return context.json({
      agentOnline: await agent.healthy(),
      localHttpsPort: Number.parseInt(process.env.KNOTPLANE_HTTPS_PORT ?? "8443", 10),
      sitesUrl: process.env.KNOTPLANE_SITES_URL ?? "http://sites.localhost:4311",
      projectCreationAllowed: principal.owner,
      projects: principal.owner
        ? state.projects
        : state.projects.filter((project) => visibleProjects.has(project.id)),
      environments: state.environments.filter((environment) => visible.has(environment.id)),
      services: state.services.filter((service) => visible.has(service.environmentId)),
      activityEvents: state.activityEvents.filter((event) => visible.has(event.environmentId)),
      resources: resources.listResources().filter((resource) => visible.has(resource.environmentId)),
      previewDatabaseBranches: previewDatabases.listBranches().filter((branch) => {
        const source = resources.resourceRuntime(branch.sourceResourceId);
        const template = resources.resourceRuntime(branch.templateResourceId);
        return Boolean(source && template && visible.has(branch.previewEnvironmentId) &&
          store.canAccess(principal, "viewer", source.projectId, source.environmentId) &&
          store.canAccess(principal, "viewer", template.projectId, template.environmentId));
      }),
      // Change, provider-connection and backup records can contain an
      // unrelated environment identifier in their metadata. Do not expose
      // them to a scoped account until each model has a scope-aware query.
      changes: principal.owner ? changes.list() : [],
      gitConnections: principal.owner ? github.list() : [],
      backups: principal.owner ? backups.list() : [],
    });
  });
  app.get("/api/v1/observability/metrics", (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    return new Response(prometheusMetrics(store), { headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" } });
  });
  app.get("/api/v1/observability/audit", (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    const requested = Number.parseInt(context.req.query("limit") ?? "100", 10);
    return context.json({ events: auditMetadata(store, Number.isInteger(requested) ? requested : 100) });
  });
  app.get("/api/v1/observability/traffic", (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    const serviceId = context.req.query("serviceId") ?? "";
    const rawMinutes = context.req.query("minutes") ?? "";
    const minutes = rawMinutes === "60" ? 60 : rawMinutes === "1440" ? 1440 : null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(serviceId) || minutes === null)
      return error("Traffic query is invalid", 400);
    if (!dependencies.traffic) return error("Traffic collection is unavailable", 503);
    const traffic = dependencies.traffic.read(serviceId, minutes);
    if (!traffic) return error("Service not found", 404);
    return context.json(traffic, 200, { "cache-control": "no-store" });
  });
  app.get("/api/v1/observability/projects", (context) => {
    const principal = currentPrincipal(context.req.raw, store);
    if (!principal) return error("Authentication required", 401);
    return context.json({ projects: observability.list(store.visibleProjectIds(principal)) }, 200, { "cache-control": "no-store" });
  });
  app.post("/api/v1/observability/projects", async (context) => {
    const principal = currentPrincipal(context.req.raw, store);
    if (!principal) return error("Authentication required", 401);
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    const projectId = typeof body?.projectId === "string" ? body.projectId : "";
    const environmentId = typeof body?.environmentId === "string" ? body.environmentId : null;
    if (!store.canAccess(principal, "developer", projectId, environmentId)) return error("You do not have permission for this scope", 403);
    try {
      const project = observability.createProject({ name: typeof body?.name === "string" ? body.name : "", projectId, environmentId, nativeServiceId: typeof body?.nativeServiceId === "string" ? body.nativeServiceId : null, retentionDays: typeof body?.retentionDays === "number" ? body.retentionDays : undefined });
      store.auditEvent(principal.owner ? "owner" : principal.userId, "observability.project.created", project.id, project.name);
      return context.json(project, 201);
    } catch (failure) { return error(platformError(failure)); }
  });
  app.get("/api/v1/observability/projects/:id", (context) => {
    const project = observability.project(context.req.param("id"));
    if (!project) return error("Observability project not found", 404);
    const denied = requireScope(context.req.raw, store, "viewer", project.projectId, project.environmentId);
    return denied ?? context.json(project, 200, { "cache-control": "no-store" });
  });
  app.patch("/api/v1/observability/projects/:id", async (context) => {
    const project = observability.project(context.req.param("id"));
    if (!project) return error("Observability project not found", 404);
    const denied = requireScope(context.req.raw, store, "developer", project.projectId, project.environmentId);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    try { return context.json(observability.updateProject(project.id, { name: typeof body?.name === "string" ? body.name : undefined, retentionDays: typeof body?.retentionDays === "number" ? body.retentionDays : undefined, status: body?.status === "active" || body?.status === "disabled" ? body.status : undefined })); }
    catch (failure) { return error(platformError(failure)); }
  });
  app.post("/api/v1/observability/projects/:id/keys", async (context) => {
    const project = observability.project(context.req.param("id"));
    if (!project) return error("Observability project not found", 404);
    const denied = requireScope(context.req.raw, store, "admin", project.projectId, project.environmentId);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    let key;
    try { key = observability.createKey(project.id, { browser: body?.browser === true, allowedOrigins: body?.allowedOrigins }); }
    catch (failure) { return error(platformError(failure)); }
    store.auditEvent(currentPrincipal(context.req.raw, store)?.userId ?? "owner", "observability.key.created", key.id, project.id);
    return context.json({ key }, 201, { "cache-control": "no-store" });
  });
  app.delete("/api/v1/observability/projects/:id/keys/:keyId", (context) => {
    const project = observability.project(context.req.param("id"));
    if (!project) return error("Observability project not found", 404);
    const denied = requireScope(context.req.raw, store, "admin", project.projectId, project.environmentId);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    return observability.revokeKey(project.id, context.req.param("keyId")) ? context.body(null, 204) : error("Ingest key not found", 404);
  });
  app.get("/api/v1/observability/projects/:id/issues", (context) => {
    const project = observability.project(context.req.param("id"));
    if (!project) return error("Observability project not found", 404);
    const denied = requireScope(context.req.raw, store, "viewer", project.projectId, project.environmentId);
    if (denied) return denied;
    const rawLimit = Number.parseInt(context.req.query("limit") ?? "100", 10);
    return context.json({ issues: observability.issues(project.id, { status: context.req.query("status"), environment: context.req.query("environment"), query: context.req.query("query"), limit: Number.isSafeInteger(rawLimit) ? rawLimit : 100 }).map((issue) => presentObservabilityIssue(issue)) }, 200, { "cache-control": "no-store" });
  });
  app.get("/api/v1/observability/projects/:id/issues/:issueId", (context) => {
    const project = observability.project(context.req.param("id"));
    if (!project) return error("Observability project not found", 404);
    const denied = requireScope(context.req.raw, store, "viewer", project.projectId, project.environmentId);
    if (denied) return denied;
    const issue = observability.issue(project.id, context.req.param("issueId"));
    return issue ? context.json(presentObservabilityIssue(issue), 200, { "cache-control": "no-store" }) : error("Issue not found", 404);
  });
  app.post("/api/v1/observability/projects/:id/issues/:issueId/actions", async (context) => {
    const project = observability.project(context.req.param("id"));
    if (!project) return error("Observability project not found", 404);
    const denied = requireScope(context.req.raw, store, "developer", project.projectId, project.environmentId);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    const action = body?.action;
    if (action !== "resolve" && action !== "ignore" && action !== "reopen" && action !== "assign") return error("Issue action is invalid");
    const issue = observability.actOnIssue(project.id, context.req.param("issueId"), { action, assignee: typeof body?.assignee === "string" ? body.assignee : undefined });
    return issue ? context.json(presentObservabilityIssue(issue)) : error("Issue not found", 404);
  });
  app.get("/api/v1/observability/projects/:id/releases", (context) => {
    const project = observability.project(context.req.param("id"));
    if (!project) return error("Observability project not found", 404);
    const denied = requireScope(context.req.raw, store, "viewer", project.projectId, project.environmentId);
    return denied ?? context.json({ releases: observability.releases(project.id) }, 200, { "cache-control": "no-store" });
  });
  app.post("/api/v1/observability/projects/:id/releases", async (context) => {
    const project = observability.project(context.req.param("id"));
    if (!project) return error("Observability project not found", 404);
    const denied = requireScope(context.req.raw, store, "developer", project.projectId, project.environmentId);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    try {
      const commitSha = typeof body?.commitSha === "string" ? body.commitSha : undefined;
      const repository = typeof body?.repository === "string" ? body.repository : undefined;
      const release = observability.createRelease(project.id, { version: typeof body?.version === "string" ? body.version : "", environment: typeof body?.environment === "string" ? body.environment : undefined, commitSha, repository, pullNumber: typeof body?.pullNumber === "number" ? body.pullNumber : undefined, deploymentId: typeof body?.deploymentId === "string" ? body.deploymentId : undefined, nativeServiceId: typeof body?.nativeServiceId === "string" ? body.nativeServiceId : undefined });
      if (commitSha) for (const enabled of observabilityGitHub.repositories(project.id)) {
        if (!repository || enabled.repository === repository) void observabilityGitHub.observeRelease(enabled, commitSha).catch(() => undefined);
      }
      return context.json(release, 201);
    }
    catch (failure) { return error(platformError(failure)); }
  });
  app.post("/api/v1/observability/projects/:id/source-maps", async (context) => {
    const project = observability.project(context.req.param("id"));
    if (!project) return error("Observability project not found", 404);
    const denied = requireScope(context.req.raw, store, "developer", project.projectId, project.environmentId);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    let body: Record<string, unknown> | null = null;
    try { const text = await boundedUtf8(context.req.raw, 5 * 1024 * 1024 + 32 * 1024, "Source map"); body = JSON.parse(text) as Record<string, unknown>; } catch { return error("Source map is invalid", 413); }
    try { return context.json(observability.putSourceMap(project.id, { releaseId: typeof body?.releaseId === "string" ? body.releaseId : "", artifact: typeof body?.artifact === "string" ? body.artifact : "", content: typeof body?.content === "string" ? body.content : "" }), 201); }
    catch (failure) { return error(platformError(failure)); }
  });
  app.get("/api/v1/observability/projects/:id/alerts", (context) => {
    const project = observability.project(context.req.param("id"));
    if (!project) return error("Observability project not found", 404);
    const denied = requireScope(context.req.raw, store, "viewer", project.projectId, project.environmentId);
    return denied ?? context.json(observabilityAlerts.route(project.id), 200, { "cache-control": "no-store" });
  });
  app.put("/api/v1/observability/projects/:id/alerts", async (context) => {
    const project = observability.project(context.req.param("id"));
    if (!project) return error("Observability project not found", 404);
    const denied = requireScope(context.req.raw, store, "admin", project.projectId, project.environmentId);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    try { return context.json(observabilityAlerts.configure(project.id, project.projectId, typeof body?.endpoint === "string" ? body.endpoint : "", body?.enabled !== false)); }
    catch (failure) { return error(platformError(failure)); }
  });
  app.delete("/api/v1/observability/projects/:id/alerts", (context) => {
    const project = observability.project(context.req.param("id"));
    if (!project) return error("Observability project not found", 404);
    const denied = requireScope(context.req.raw, store, "admin", project.projectId, project.environmentId);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    return observabilityAlerts.remove(project.id) ? context.body(null, 204) : error("Alert route not found", 404);
  });
  app.options("/api/v1/ingest/v1/projects/:publicKey/events", (context) => {
    const origin = observability.browserOrigin(context.req.param("publicKey"), context.req.header("origin") ?? null);
    if (!origin) return error("Ingest origin is not allowed", 403);
    return new Response(null, { status: 204, headers: { "access-control-allow-origin": origin, "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type", "access-control-max-age": "600", "vary": "Origin" } });
  });
  app.post("/api/v1/ingest/v1/projects/:publicKey/events", async (context) => {
    const authorization = context.req.header("authorization") ?? "";
    const secret = /^Ingest ([A-Za-z0-9_-]{20,})$/.exec(authorization)?.[1] ?? null;
    const origin = context.req.header("origin") ?? null;
    const allowedOrigin = observability.browserOrigin(context.req.param("publicKey"), origin);
    if (!secret && !allowedOrigin) return error("Ingest credentials are required", 401);
    if (!jsonContentType(context.req.raw)) return error("A JSON event is required", 415);
    let text: string;
    try { text = await boundedUtf8(context.req.raw, 64 * 1024, "Event"); } catch { return error("Event exceeds size limit", 413); }
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(text) as Record<string, unknown>; } catch { return error("Event is invalid", 400); }
    try {
      const accepted = await observability.enqueue(context.req.param("publicKey"), secret, payload as import("./observability-projects.ts").IngestPayload, Buffer.byteLength(text, "utf8"), allowedOrigin);
      const response = context.json(accepted, 202, { "cache-control": "no-store" });
      if (allowedOrigin) { response.headers.set("access-control-allow-origin", allowedOrigin); response.headers.set("vary", "Origin"); }
      return response;
    }
    catch (failure) { if (failure instanceof ObservabilityError) return Response.json({ error: failure.message, retryable: failure.retryable }, { status: failure.status, headers: { "cache-control": "no-store" } }); return error("Event could not be accepted", 503); }
  });
  mountObservabilityGitHubRoutes(app, {
    githubApp,
    integration: observabilityGitHub,
    issueById: (issueId) => observability.issueById(issueId),
    project: (projectId) => observability.project(projectId),
    requireProjectDeveloper: (request, project) => requireScope(request, store, "developer", project.projectId, project.environmentId),
    requireProjectViewer: (request, project) => requireScope(request, store, "viewer", project.projectId, project.environmentId),
    requireOwner: (request) => requireOwner(request, store),
    sameOrigin: (request) => sameOrigin(request, passkeys),
  });
  app.post("/api/v1/observability/metrics/export", async (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    try { return context.json(await exportOtlpMetrics(store)); }
    catch { return error("Metrics export failed", 502); }
  });
  // Exchange an authenticated Knotplane/team session for a deliberately
  // short-lived route token. This is the trusted-login/SSO boundary: no
  // dashboard cookie is ever forwarded through public service ingress.
  app.post("/api/v1/route-access/token", async (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    const policyId = typeof body?.policyId === "string" ? body.policyId : "";
    if (!/^[0-9a-f-]{36}$/i.test(policyId)) return error("Route policy is invalid", 400);
    const policy = store.db.prepare("SELECT environment_id,group_id FROM route_access_policies WHERE id=? AND mode='member'").get(policyId) as { environment_id: string; group_id: string } | undefined;
    if (!policy) return error("Route policy not found", 404);
    const principal = currentPrincipal(context.req.raw, store);
    if (!principal || !store.canAccessEnvironment(principal, "viewer", policy.environment_id)) return error("You do not have permission for this environment", 403);
    try {
      return context.json(await platform.executeOwner("access", "issue", {
        environmentId: policy.environment_id, groupId: policy.group_id, policyId,
        userId: principal.userId, ...(body?.ttlSeconds === undefined ? {} : { ttlSeconds: body.ttlSeconds }),
      }));
    } catch (failure) { return error(platformError(failure), 409); }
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
      const principal = currentPrincipal(context.req.raw, store);
      if (!principal?.owner) return error("Platform administration requires the owner", 403);
      if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
      return context.json(await platform.executeOwner(domain, action, body));
    } catch (failure) {
      if (failure instanceof ApprovalRequired) return context.json({ approvalRequired: true, approval: failure.plan }, 202);
      return error(platformError(failure), 409);
    }
  });
  app.post("/api/v1/projects", async (context) => {
    const principal = currentPrincipal(context.req.raw, store);
    if (!principal) return error("Authentication required", 401);
    if (!principal.owner) return error("Only the owner can create projects", 403);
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
  app.get("/api/v1/projects/:id/status-page", (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    const settings = statusPages.settings(context.req.param("id"));
    return settings ? context.json(settings) : error("Project not found", 404);
  });
  app.put("/api/v1/projects/:id/status-page", async (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body || Object.keys(body).some((key) => !["title", "environmentId", "serviceIds", "displayNames", "published"].includes(key))) {
      return error("Status page settings are invalid");
    }
    const { title, environmentId, serviceIds, displayNames, published } = body;
    if (typeof title !== "string" ||
      (environmentId !== null && environmentId !== undefined && typeof environmentId !== "string") ||
      !Array.isArray(serviceIds) || !serviceIds.every((item) => typeof item === "string") ||
      (displayNames !== undefined && (displayNames === null || typeof displayNames !== "object" || Array.isArray(displayNames))) ||
      typeof published !== "boolean") return error("Status page settings are invalid");
    try {
      return context.json(statusPages.update(context.req.param("id"), {
        title,
        environmentId: environmentId as string | null | undefined,
        serviceIds: serviceIds as string[],
        ...(displayNames === undefined ? {} : { displayNames: displayNames as Record<string, string> }),
        published,
      }));
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not update status page", 409);
    }
  });
  app.get("/api/v1/projects/:id/variables", (context) => {
    const denied = requireScope(context.req.raw, store, "viewer", context.req.param("id"));
    if (denied) return denied;
    try { return context.json(store.sharedVariables.metadata("project", context.req.param("id"))); }
    catch { return error("Project variables were not found", 404); }
  });
  app.post("/api/v1/projects/:id/variables", async (context) => {
    const denied = requireScope(context.req.raw, store, "admin", context.req.param("id"));
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    try { return context.json(store.sharedVariables.update("project", context.req.param("id"), body)); }
    catch (failure) { return error(failure instanceof Error ? failure.message : "Could not update project variables", 409); }
  });
  app.post("/api/v1/environments", async (context) => {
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
    const denied = requireScope(context.req.raw, store, "admin", projectId);
    if (denied) return denied;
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
    const denied = requireEnvironmentScope(context.req.raw, store, "viewer", context.req.param("id"));
    if (denied) return denied;
    try { return context.json(store.sharedVariables.metadata("environment", context.req.param("id"))); }
    catch { return error("Environment variables were not found", 404); }
  });
  app.post("/api/v1/environments/:id/variables", async (context) => {
    const denied = requireEnvironmentScope(context.req.raw, store, "admin", context.req.param("id"));
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    try { return context.json(store.sharedVariables.update("environment", context.req.param("id"), body)); }
    catch (failure) { return error(failure instanceof Error ? failure.message : "Could not update environment variables", 409); }
  });
  app.post("/api/v1/changes", async (context) => {
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    const environmentId = typeof body.environmentId === "string" ? body.environmentId : "";
    const denied = requireEnvironmentScope(context.req.raw, store, "developer", environmentId);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    try {
      return context.json(changes.plan(body), 201);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not plan changes", 409);
    }
  });
  app.post("/api/v1/changes/sync", async (context) => {
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    const target = typeof body.environmentId === "string" ? body.environmentId : "";
    const source = typeof body.sourceEnvironmentId === "string" ? body.sourceEnvironmentId : "";
    const denied = requireEnvironmentScope(context.req.raw, store, "developer", target) ?? requireEnvironmentScope(context.req.raw, store, "viewer", source);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw)) return error("Cross-origin request rejected", 403);
    try {
      return context.json(changes.planSelectedSync(body), 201);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not plan selected sync", 409);
    }
  });
  app.get("/api/v1/changes/:id", (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    const change = changes.get(context.req.param("id"));
    return change ? context.json(change) : error("Change not found", 404);
  });
  app.post("/api/v1/changes/:id/:action", async (context) => {
    const denied = requireOwner(context.req.raw, store);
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
    const denied = requireOwner(context.req.raw, store);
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
  app.get("/api/v1/service-volume-backups", (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    const serviceId = context.req.query("serviceId") ?? "";
    if (!/^[0-9a-f-]{36}$/i.test(serviceId)) return error("A serviceId is required");
    const scopeDenied = requireServiceScope(context.req.raw, store, "owner", serviceId);
    if (scopeDenied) return scopeDenied;
    try { return context.json({ items: serviceVolumeBackups.list(serviceId), policies: serviceVolumeBackups.policies(serviceId) }); }
    catch (failure) { return error(failure instanceof Error ? failure.message : "Could not list service volume backups", 409); }
  });
  app.get("/api/v1/service-volume-backups/:id", (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    const job = serviceVolumeBackups.get(context.req.param("id"));
    return job ? context.json(job) : error("Service volume backup not found", 404);
  });
  app.delete("/api/v1/service-volume-backups/:id", async (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const job = serviceVolumeBackups.get(context.req.param("id"));
    if (!job) return error("Service volume backup not found", 404);
    try {
      await serviceVolumeBackups.delete(job.id);
      return context.json({ deleted: true });
    } catch (failure) { return error(failure instanceof Error ? failure.message : "Could not delete service volume backup", 409); }
  });
  app.post("/api/v1/service-volume-backups/:id/verify", async (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const job = serviceVolumeBackups.get(context.req.param("id"));
    if (!job) return error("Service volume backup not found", 404);
    try { return context.json(await serviceVolumeBackups.verify(job.id)); }
    catch (failure) { return error(failure instanceof Error ? failure.message : "Could not verify service volume backup", 409); }
  });
  app.post("/api/v1/service-volume-backups", async (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    const serviceId = stringField(body?.serviceId, "serviceId", /^[0-9a-f-]{36}$/i);
    const volumeName = stringField(body?.volumeName, "volumeName", /^[a-z][a-z0-9-]{0,62}$/);
    if (!serviceId || !volumeName) return error("A serviceId and named volumeName are required");
    const scopeDenied = requireServiceScope(context.req.raw, store, "owner", serviceId);
    if (scopeDenied) return scopeDenied;
    try {
      const job = serviceVolumeBackups.create(serviceId, volumeName, context.req.header("idempotency-key")?.slice(0, 160));
      void serviceVolumeBackups.tick();
      return context.json(job, 202);
    } catch (failure) { return error(failure instanceof Error ? failure.message : "Could not create service volume backup", 409); }
  });
  app.post("/api/v1/service-volume-backups/:id/restore", async (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    const targetServiceId = stringField(body?.targetServiceId, "targetServiceId", /^[0-9a-f-]{36}$/i);
    const targetVolumeName = stringField(body?.targetVolumeName, "targetVolumeName", /^[a-z][a-z0-9-]{0,62}$/);
    if (!targetServiceId || !targetVolumeName) return error("A targetServiceId and named targetVolumeName are required");
    const job = serviceVolumeBackups.get(context.req.param("id"));
    if (!job) return error("Service volume backup not found", 404);
    const targetDenied = requireServiceScope(context.req.raw, store, "owner", targetServiceId);
    const directDenied = serviceDirectWriteDenied(store, targetServiceId);
    if (targetDenied || directDenied) return targetDenied ?? directDenied!;
    try {
      const restore = serviceVolumeBackups.restore(job.id, targetServiceId, targetVolumeName, context.req.header("idempotency-key")?.slice(0, 160));
      void serviceVolumeBackups.tick();
      return context.json(restore, 202);
    } catch (failure) { return error(failure instanceof Error ? failure.message : "Could not restore service volume backup", 409); }
  });
  app.post("/api/v1/service-volume-backups/policies", async (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    const serviceId = stringField(body?.serviceId, "serviceId", /^[0-9a-f-]{36}$/i);
    const volumeName = stringField(body?.volumeName, "volumeName", /^[a-z][a-z0-9-]{0,62}$/);
    const intervalMinutes = body?.intervalMinutes;
    const retainCount = body?.retainCount;
    if (!serviceId || !volumeName || !Number.isInteger(intervalMinutes) || !Number.isInteger(retainCount)) return error("A serviceId, volumeName, intervalMinutes, and retainCount are required");
    const scopeDenied = requireServiceScope(context.req.raw, store, "owner", serviceId);
    if (scopeDenied) return scopeDenied;
    try {
      const policy = serviceVolumeBackups.createPolicy(serviceId, volumeName, intervalMinutes as number, retainCount as number);
      void serviceVolumeBackups.tick();
      return context.json(policy, 201);
    } catch (failure) { return error(failure instanceof Error ? failure.message : "Could not create service volume backup policy", 409); }
  });
  app.delete("/api/v1/service-volume-backups/policies/:id", (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const policy = serviceVolumeBackups.policy(context.req.param("id"));
    if (!policy) return error("Service volume backup policy not found", 404);
    const scopeDenied = requireServiceScope(context.req.raw, store, "owner", policy.serviceId);
    if (scopeDenied) return scopeDenied;
    return serviceVolumeBackups.deletePolicy(policy.id) ? context.json({ deleted: true }) : error("Service volume backup policy not found", 404);
  });
  app.get("/api/v1/backups/:id", (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    const job = backups.get(context.req.param("id"));
    return job ? context.json(job) : error("Backup not found", 404);
  });
  app.post("/api/v1/backups/:id/restore", async (context) => {
    const denied = requireOwner(context.req.raw, store);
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
    const denied = requireOwner(context.req.raw, store);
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
    const denied = requireOwner(context.req.raw, store);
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
  app.get("/api/v1/preview-databases/templates", (context) => {
    const principal = currentPrincipal(context.req.raw, store);
    if (!principal) return error("Authentication required", 401);
    const visibleProjects = store.visibleProjectIds(principal);
    const requested = context.req.query("projectId");
    if (requested && !visibleProjects.has(requested)) return error("You do not have permission for this project", 403);
    const templates = previewDatabases.listTemplates(requested).filter((item) => {
      const source = resources.resourceRuntime(item.sourceResourceId);
      const template = resources.resourceRuntime(item.templateResourceId);
      return Boolean(source && template && visibleProjects.has(item.projectId) &&
        store.canAccess(principal, "viewer", source.projectId, source.environmentId) &&
        store.canAccess(principal, "viewer", template.projectId, template.environmentId));
    });
    return context.json({ templates }, 200, { "cache-control": "no-store" });
  });
  app.post("/api/v1/preview-databases/templates", async (context) => {
    const body = await jsonBody(context.req.raw);
    const sourceResourceId = typeof body?.sourceResourceId === "string" ? body.sourceResourceId : "";
    const templateResourceId = typeof body?.templateResourceId === "string" ? body.templateResourceId : "";
    if (body?.sanitized !== true) return error("Confirm that the template contains sanitized test data", 400);
    const source = resources.resourceRuntime(sourceResourceId);
    if (!source) return error("Source database was not found", 404);
    const template = resources.resourceRuntime(templateResourceId);
    if (!template) return error("Template database was not found", 404);
    const denied = requireScope(context.req.raw, store, "admin", source.projectId, source.environmentId) ??
      requireScope(context.req.raw, store, "admin", template.projectId, template.environmentId);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    try { return context.json(previewDatabases.configure(sourceResourceId, templateResourceId), 201); }
    catch (failure) { return error(platformError(failure), 409); }
  });
  app.delete("/api/v1/preview-databases/templates/:sourceResourceId", (context) => {
    const source = resources.resourceRuntime(context.req.param("sourceResourceId"));
    if (!source) return error("Source database was not found", 404);
    const mapping = previewDatabases.listTemplates(source.projectId).find((item) => item.sourceResourceId === source.id);
    if (!mapping) return error("Preview database template was not found", 404);
    const template = resources.resourceRuntime(mapping.templateResourceId);
    if (!template) return error("Template database was not found", 404);
    const denied = requireScope(context.req.raw, store, "admin", source.projectId, source.environmentId) ??
      requireScope(context.req.raw, store, "admin", template.projectId, template.environmentId);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    try { return previewDatabases.removeTemplate(source.id) ? context.body(null, 204) : error("Preview database template was not found", 404); }
    catch (failure) { return error(platformError(failure), 409); }
  });
  app.get("/api/v1/preview-databases/branches", (context) => {
    const principal = currentPrincipal(context.req.raw, store);
    if (!principal) return error("Authentication required", 401);
    const environmentId = context.req.query("environmentId");
    if (environmentId) {
      const denied = requireEnvironmentScope(context.req.raw, store, "viewer", environmentId);
      if (denied) return denied;
    }
    const branches = previewDatabases.listBranches(environmentId).filter((item) => {
      const source = resources.resourceRuntime(item.sourceResourceId);
      const template = resources.resourceRuntime(item.templateResourceId);
      const preview = store.environment(item.previewEnvironmentId);
      return Boolean(source && template && preview &&
        store.canAccess(principal, "viewer", source.projectId, source.environmentId) &&
        store.canAccess(principal, "viewer", template.projectId, template.environmentId) &&
        store.canAccess(principal, "viewer", preview.projectId, preview.id));
    });
    return context.json({ branches }, 200, { "cache-control": "no-store" });
  });
  app.post("/api/v1/git/connections", async (context) => {
    const denied = requireOwner(context.req.raw, store);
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
    const denied = requireOwner(context.req.raw, store);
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
    const denied = requireOwner(context.req.raw, store);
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
  // These routes deliberately receive the exact request bytes. Provider
  // signatures protect the public boundary, so no browser session or Origin
  // header is involved and failures remain deliberately generic.
  app.post("/api/v1/webhooks/mail/provider", async (context) => {
    try {
      if (!jsonContentType(context.req.raw))
        return error("Mail webhook rejected", 401);
      const raw = await boundedUtf8(context.req.raw, 256 * 1024, "Mail webhook");
      receiveProviderWebhook(store, raw, context.req.header("x-knotplane-signature"));
      return context.body(null, 204);
    } catch { return error("Mail webhook rejected", 401); }
  });
  app.post("/api/v1/webhooks/mail/inbound", async (context) => {
    try {
      if (!jsonContentType(context.req.raw))
        return error("Mail webhook rejected", 401);
      const raw = await boundedUtf8(context.req.raw, 256 * 1024, "Mail webhook");
      receiveInboundWebhook(store, raw, context.req.header("x-knotplane-signature"));
      return context.body(null, 204);
    } catch { return error("Mail webhook rejected", 401); }
  });
  // Object uploads intentionally have no cookie or Origin requirement: the
  // short-lived URL signature is the caller's sole capability. The storage
  // module binds that signature to method, store, object key and multipart
  // identifiers before it ever reads the request body.
  app.get("/api/v1/s3/:store", (context) =>
    handleSignedRequest(store, context.req.raw, context.req.param("store")),
  );
  app.all("/api/v1/s3/:store/*", (context) => {
    const storeId = context.req.param("store");
    const pathname = new URL(context.req.raw.url).pathname;
    const prefix = `/api/v1/s3/${storeId}/`;
    return handleSignedRequest(store, context.req.raw, storeId, pathname.startsWith(prefix) ? pathname.slice(prefix.length) : "");
  });
  app.post("/api/v1/webhooks/github/:id", (context) => github.webhook(context.req.param("id"), context.req.raw));
  app.get("/api/v1/github-app", (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    return context.json(githubApp.status());
  });
  app.post("/api/v1/github-app/manifest", async (context) => {
    const denied = requireOwner(context.req.raw, store);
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
    const denied = requireOwner(context.req.raw, store);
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
    const denied = requireOwner(context.req.raw, store);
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
    const denied = requireOwner(context.req.raw, store);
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
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    try {
      return context.json({ repositories: await githubApp.repositories() });
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not list GitHub App repositories", 409);
    }
  });
  app.post("/api/v1/github-app/connections", async (context) => {
    const denied = requireOwner(context.req.raw, store);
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
    const denied = requireOwner(context.req.raw, store);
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
  app.post("/api/v1/compose-import/plan", async (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys, store, adminBootstrap)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body || typeof body.compose !== "string") return error("compose.yaml text is required");
    try {
      return context.json(planComposeImport(body.compose, {
        ...(typeof body.projectName === "string" ? { projectName: body.projectName } : {}),
        ...(typeof body.environmentName === "string" ? { environmentName: body.environmentName } : {}),
      }));
    } catch (failure) {
      return error(failure instanceof ComposeImportError ? failure.message : "Could not read compose.yaml");
    }
  });
  app.post("/api/v1/compose-import/apply", async (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    if (!sameOrigin(context.req.raw, passkeys, store, adminBootstrap)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body || typeof body.compose !== "string" || typeof body.fingerprint !== "string" || body.confirm !== true) return error("The reviewed compose plan must be confirmed");
    try {
      const plan = planComposeImport(body.compose, {
        ...(typeof body.projectName === "string" ? { projectName: body.projectName } : {}),
        ...(typeof body.environmentName === "string" ? { environmentName: body.environmentName } : {}),
      });
      if (plan.fingerprint !== body.fingerprint) return error("The Compose plan changed. Review it again.", 409);
      if (plan.unsupported.length && body.acceptUnsupported !== true) return error("Unsupported Compose fields require explicit confirmation", 409);
      const imported = applyComposeImport(plan, store, resources, composeImportTargets(body.targets, plan));
      void reconciler.reconcileOne();
      void resourceReconciler.reconcileOne();
      return context.json({ ...imported, plan }, 201);
    } catch (failure) {
      return error(failure instanceof Error ? failure.message : "Could not import compose.yaml", 409);
    }
  });
  app.post("/api/v1/services", async (context) => {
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
    const denied = requireEnvironmentScope(context.req.raw, store, "developer", environmentId);
    if (denied) return denied;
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
    const type = body.type === "postgresql" || body.type === "mysql" || body.type === "mariadb" || body.type === "valkey"
      ? body.type
      : null;
    const pool = body.pool === undefined ? undefined : body.pool === "pgbouncer" && type === "postgresql" ? "pgbouncer" : null;
    if (!environmentId || !name || !type || pool === null) {
      return error(
        "A valid environmentId, resource name and type are required",
      );
    }
    const denied = requireEnvironmentScope(context.req.raw, store, "admin", environmentId);
    if (denied) return denied;
    const writeDenied = directWriteDenied(store, environmentId);
    if (writeDenied) return writeDenied;
    try {
      const result = resources.createResource(
        environmentId,
        name,
        type as ResourceType,
        pool ? { pool } : {},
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
    const denied = requireServiceScope(context.req.raw, store, "developer", context.req.param("id"));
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
    const denied = requireServiceScope(context.req.raw, store, "developer", context.req.param("id"));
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
  app.get("/api/v1/services/:id/deploy-diagnostics", (context) => {
    const serviceId = context.req.param("id");
    const denied = requireServiceScope(context.req.raw, store, "viewer", serviceId);
    if (denied) return denied;
    if (!store.logScopeFor(serviceId)) return error("Service not found", 404);
    context.header("Cache-Control", "no-store");
    return context.json({ diagnostics: store.recentDeploymentDiagnostics(serviceId) });
  });
  app.get("/api/v1/services/:id/logs", (context) => {
    const denied = requireServiceScope(context.req.raw, store, "viewer", context.req.param("id"));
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
  app.post("/api/v1/services/:id/console", async (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    const writeDenied = serviceDirectWriteDenied(store, context.req.param("id"));
    if (writeDenied) return writeDenied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    try {
      const actor = currentPrincipal(context.req.raw, store);
      return context.json(await executeConsole(store, agent, context.req.param("id"), body, actor ? `owner:${actor.userId}` : "owner"));
    } catch (failure) {
      store.auditEvent("owner", "console.failed", context.req.param("id"), null);
      return error(failure instanceof Error ? failure.message : "Console command failed", 409);
    }
  });
  app.post("/api/v1/services/:id/tunnel", async (context) => {
    const denied = requireOwner(context.req.raw, store);
    if (denied) return denied;
    const writeDenied = serviceDirectWriteDenied(store, context.req.param("id"));
    if (writeDenied) return writeDenied;
    if (!sameOrigin(context.req.raw, passkeys)) return error("Cross-origin request rejected", 403);
    const body = await jsonBody(context.req.raw);
    if (!body) return error("A JSON request body is required");
    try {
      const actor = currentPrincipal(context.req.raw, store);
      return context.json(await openConsoleTunnel(store, agent, context.req.param("id"), body, actor ? `owner:${actor.userId}` : "owner"));
    } catch (failure) {
      store.auditEvent("owner", "console.tunnel_failed", context.req.param("id"), null);
      return error(failure instanceof Error ? failure.message : "Console tunnel failed", 409);
    }
  });
  app.get("/api/v1/services/:id/rpc/usage", async (context) => {
    const denied = requireServiceScope(context.req.raw, store, "viewer", context.req.param("id"));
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
    const denied = requireServiceScope(context.req.raw, store, "developer", context.req.param("id"));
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
    const denied = requireServiceScope(context.req.raw, store, "developer", context.req.param("id"));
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
  app.get("/api/v1/operations/:id/diagnostics", (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    const operation = store.getOperation(context.req.param("id"));
    if (!operation) return error("Operation not found", 404);
    const scopeDenied = requireServiceScope(context.req.raw, store, "viewer", operation.serviceId);
    if (scopeDenied) return scopeDenied;
    context.header("Cache-Control", "no-store");
    return context.json({ diagnostics: store.deploymentDiagnostics(operation.id) });
  });
  app.get("/api/v1/operations/:id", (context) => {
    const denied = requireAuth(context.req.raw, store);
    if (denied) return denied;
    const operation = store.getOperation(context.req.param("id"));
    if (operation) {
      const scopeDenied = requireServiceScope(context.req.raw, store, "viewer", operation.serviceId);
      return scopeDenied ?? context.json(operation);
    }
    const resourceOperation = store.db
      .prepare(
        `SELECT o.id, o.resource_id, o.state, o.error, o.attempts, o.next_attempt_at, o.created_at, o.updated_at,
          r.environment_id
         FROM resource_operations o JOIN resources r ON r.id = o.resource_id WHERE o.id = ?`,
      )
      .get(context.req.param("id")) as Record<string, unknown> | undefined;
    if (!resourceOperation) return error("Operation not found", 404);
    const scopeDenied = requireEnvironmentScope(
      context.req.raw,
      store,
      "viewer",
      String(resourceOperation.environment_id),
    );
    return scopeDenied ?? context.json({
        id: String(resourceOperation.id),
        resourceId: String(resourceOperation.resource_id),
        state: String(resourceOperation.state),
        error: resourceOperation.error as string | null,
        attempts: Number(resourceOperation.attempts),
        nextAttemptAt: Number(resourceOperation.next_attempt_at),
        createdAt: Number(resourceOperation.created_at),
        updatedAt: Number(resourceOperation.updated_at),
      });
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
