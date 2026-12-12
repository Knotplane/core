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
import type { DesiredState, ServiceSpec } from "./types.ts";
import {
  validateP0GitRef,
  validateP0GitUrl,
  validateP0ImageReference,
  validateP0Subdirectory,
} from "../source-validation.ts";

interface AppDependencies {
  store: Store;
  agent: AgentClient;
  reconciler: Reconciler;
  publicDir: string;
  sessionTtlMs: number;
  resources: ResourceStore;
  resourceReconciler: ResourceReconciler;
}

const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,79}$/;
const domainPattern =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const rateLimits = new Map<string, { count: number; resetAt: number }>();

function error(message: string, status = 400): Response {
  return Response.json({ error: message }, { status });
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
function serviceSpec(body: Record<string, unknown>): ServiceSpec | null {
  const kind = body.kind === undefined ? "bot" : body.kind;
  if (kind !== "web" && kind !== "bot") return null;
  let image: string | undefined;
  if (body.image !== undefined) {
    try {
      image = validateP0ImageReference(body.image);
    } catch {
      return null;
    }
  }
  const gitValue = body.git;
  const git =
    gitValue && typeof gitValue === "object" && !Array.isArray(gitValue)
      ? (gitValue as Record<string, unknown>)
      : null;
  if (
    (body.image === undefined ? 0 : 1) + (body.git === undefined ? 0 : 1) !== 1
  ) {
    return null;
  }
  if (body.git !== undefined && !git) return null;
  let source: ServiceSpec["source"];
  if (image) source = { kind: "image", image };
  else {
    try {
      const url = validateP0GitUrl(git?.url);
      const ref = validateP0GitRef(git?.ref);
      const subdirectory = validateP0Subdirectory(git?.subdirectory);
      source = {
        kind: "git",
        url,
        ...(ref === undefined ? {} : { ref }),
        ...(subdirectory === undefined ? {} : { subdirectory }),
      };
    } catch {
      return null;
    }
  }
  const port = body.port === undefined ? undefined : body.port;
  if (
    port !== undefined &&
    (!Number.isInteger(port) ||
      (port as number) < 1 ||
      (port as number) > 65_535)
  ) {
    return null;
  }
  if (kind === "web" && port === undefined) return null;
  if (kind === "bot" && (port !== undefined || body.domains !== undefined)) {
    return null;
  }
  const domains = body.domains === undefined
    ? []
    : Array.isArray(body.domains)
    ? body.domains
    : null;
  if (!domains || domains.length > 20) return null;
  const validatedDomains = domains.map((domain) =>
    typeof domain === "string" ? domain.toLowerCase() : ""
  );
  if (
    validatedDomains.some((domain) => !domainPattern.test(domain)) ||
    new Set(validatedDomains).size !== validatedDomains.length
  ) {
    return null;
  }
  const variables = objectOfStrings(body.variables, 100, 8_192);
  const bindings = objectOfStrings(body.bindings, 100, 36);
  if (!variables || !bindings) return null;
  if (
    "KNOTPLANE_BINDINGS" in variables ||
    "KNOTPLANE_BINDINGS" in bindings ||
    Object.keys(bindings).some((name) => name in variables)
  ) {
    return null;
  }
  if (Object.values(bindings).some((id) => !/^[0-9a-f-]{36}$/.test(id))) {
    return null;
  }
  const limitsValue = body.limits === undefined ? {} : body.limits;
  if (
    !limitsValue ||
    typeof limitsValue !== "object" ||
    Array.isArray(limitsValue)
  ) {
    return null;
  }
  const limitsInput = limitsValue as Record<string, unknown>;
  const limits: ServiceSpec["limits"] = {};
  if (
    limitsInput.cpu !== undefined &&
    (typeof limitsInput.cpu !== "number" ||
      !Number.isFinite(limitsInput.cpu) ||
      limitsInput.cpu <= 0 ||
      limitsInput.cpu > 64)
  ) {
    return null;
  }
  if (
    limitsInput.memoryMB !== undefined &&
    (!Number.isInteger(limitsInput.memoryMB) ||
      (limitsInput.memoryMB as number) < 16 ||
      (limitsInput.memoryMB as number) > 1_048_576)
  ) {
    return null;
  }
  if (
    limitsInput.pids !== undefined &&
    (!Number.isInteger(limitsInput.pids) ||
      (limitsInput.pids as number) < 16 ||
      (limitsInput.pids as number) > 1_000_000)
  ) {
    return null;
  }
  if (typeof limitsInput.cpu === "number") limits.cpu = limitsInput.cpu;
  if (typeof limitsInput.memoryMB === "number") {
    limits.memoryMB = limitsInput.memoryMB;
  }
  if (typeof limitsInput.pids === "number") limits.pids = limitsInput.pids;
  return {
    source,
    kind,
    ...(port === undefined ? {} : { port: port as number }),
    domains: validatedDomains,
    variables,
    bindings,
    limits,
  };
}
function objectOfStrings(
  value: unknown,
  maximumEntries: number,
  maximumLength: number,
): Record<string, string> | null {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > maximumEntries) return null;
  const output: Record<string, string> = {};
  for (const [key, item] of entries) {
    if (
      !/^[A-Z][A-Z0-9_]{0,62}$/.test(key) ||
      typeof item !== "string" ||
      item.length > maximumLength ||
      item.includes("\0")
    ) {
      return null;
    }
    output[key] = item;
  }
  return output;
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
      ...store.state(),
      resources: resources.listResources(),
    });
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
      return context.json(store.createEnvironment(projectId, name), 201);
    } catch (failure) {
      return error(
        failure instanceof Error
          ? failure.message
          : "Could not create environment",
        409,
      );
    }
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
    const key = context.req.header("idempotency-key")?.slice(0, 128) ?? null;
    try {
      const result = store.deploy(
        context.req.param("id"),
        spec,
        key,
        body.variables === undefined,
        body.bindings === undefined,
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
