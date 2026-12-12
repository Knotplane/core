import { Hono } from "hono";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  expireSessionCookie,
  hashPassword,
  parseCookies,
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
import { Backups } from "./backups.ts";
import { ApprovalRequired, Platform } from "./platform.ts";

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
  backups?: Backups;
  platform?: Platform;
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
function requestOrigin(request: Request): string {
  return new URL(request.url).origin;
}
function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  return !origin || origin === requestOrigin(request);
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
  const backups = dependencies.backups ?? new Backups(store, resources, agent);
  const platform = dependencies.platform ?? new Platform({ store, agent, backups, changes });
  const app = new Hono();

  app.get(
    "/",
    () => asset(publicDir, "index.html", "text/html; charset=utf-8"),
  );
  app.get(
    "/app.js",
    () => asset(publicDir, "app.js", "text/javascript; charset=utf-8"),
  );
  app.get(
    "/styles.css",
    () => asset(publicDir, "styles.css", "text/css; charset=utf-8"),
  );
  app.get(
    "/canvas.js",
    () => asset(publicDir, "canvas.js", "text/javascript; charset=utf-8"),
  );
  app.get(
    "/canvas.css",
    () => asset(publicDir, "canvas.css", "text/css; charset=utf-8"),
  );
  app.get("/platform.js", () => asset(publicDir, "platform.js", "text/javascript; charset=utf-8"));
  app.get("/platform.css", () => asset(publicDir, "platform.css", "text/css; charset=utf-8"));

  app.get("/api/v1/session", (context) =>
    context.json({
      initialized: store.initialized(),
      authenticated: store.validSession(sessionId(context.req.raw)),
    }));
  app.post("/api/v1/setup", async (context) => {
    if (!sameOrigin(context.req.raw)) {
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
      sessionCookie(session, new URL(context.req.url).protocol === "https:"),
    );
    return context.json({ initialized: true }, 201);
  });
  app.post("/api/v1/login", async (context) => {
    if (!sameOrigin(context.req.raw)) {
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
      sessionCookie(session, new URL(context.req.url).protocol === "https:"),
    );
    return context.json({ authenticated: true });
  });
  app.post("/api/v1/logout", async (context) => {
    if (!sameOrigin(context.req.raw)) {
      return error("Cross-origin request rejected", 403);
    }
    store.removeSession(sessionId(context.req.raw));
    context.header("set-cookie", expireSessionCookie());
    return context.body(null, 204);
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
    if (!/^[a-z][a-z0-9-]{0,62}$/.test(domain) || !/^[a-z][A-Za-z0-9-]{0,62}$/.test(action)) return error("Platform route is invalid", 404);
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
  app.post("/api/v1/webhooks/github/:id", (context) => github.webhook(context.req.param("id"), context.req.raw));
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
