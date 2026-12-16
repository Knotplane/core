import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { boundedUtf8 } from "./body.ts";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";

const apiVersion = "knotplane.platform/v1";
const identifier = /^[a-z][a-z0-9-]{0,62}$/;
const pluginVersion =
  /^(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}(?:-[0-9A-Za-z.-]+)?$/;
const uuid = /^[0-9a-f-]{36}$/;
const maxManifestBytes = 16 * 1024;
const maxConnectionBytes = 16 * 1024;
const maxPlannerRequestBytes = 4 * 1024;
const maxProviderResponseBytes = 128 * 1024;
const maxPlannerResponseBytes = 128 * 1024;

type Row = Record<string, unknown>;
type PluginRow = {
  id: string;
  environment_id: string;
  group_id: string;
  name: string;
  version: string;
  api_version: string;
  manifest_json: string;
  enabled: number;
  created_at: number;
  updated_at: number;
};
type ConnectionRow = {
  id: string;
  plugin_id: string;
  environment_id: string;
  group_id: string;
  name: string;
  external_ref: string | null;
  ownership: "managed" | "imported";
  state: "connected" | "detached";
  created_at: number;
  updated_at: number;
};
type ProviderIntentRow = {
  id: string;
  plugin_id: string;
  environment_id: string;
  group_id: string;
  name: string;
  content_digest: string;
  idempotency_key: string;
  connection_id: string;
  request_secret: string;
  state: "pending" | "completed";
  external_ref: string | null;
  created_at: number;
  updated_at: number;
};
type ProviderDeleteIntentRow = {
  id: string;
  plugin_id: string;
  environment_id: string;
  group_id: string;
  connection_id: string;
  name: string;
  external_ref: string;
  payload_digest: string;
  idempotency_key: string;
  request_secret: string;
  state: "pending" | "completed";
  created_at: number;
  updated_at: number;
};
type Manifest = {
  apiVersion: typeof apiVersion;
  operations: string[];
  tools: string[];
  provider: { inspect: boolean; manage: boolean };
};

type ProviderConnectionConfig = {
  endpoint: string;
  token?: string;
};

/**
 * Plugins are declarative integration descriptors. They do not load code into
 * the control plane, install arbitrary UI, or open a transport by themselves.
 */
const pluginOperationModules: Record<string, string> = {
  "documents.get": "data-plane",
  "documents.listRecords": "data-plane",
  "documents.put": "data-plane",
  "buckets.get": "data-plane",
  "buckets.listRecords": "data-plane",
  "queues.send": "automation",
};
const prohibitedManifestKeys = new Set([
  "code",
  "command",
  "entrypoint",
  "html",
  "javascript",
  "script",
  "transport",
  "url",
]);

function object(value: unknown, label = "input"): Row {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} must be an object`);
  return value as Row;
}

function text(value: unknown, label: string, pattern = identifier): string {
  if (typeof value !== "string" || !pattern.test(value))
    throw new Error(`${label} is invalid`);
  return value;
}

function optionalText(
  value: unknown,
  label: string,
  maximum: number,
): string | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > maximum
  )
    throw new Error(`${label} is invalid`);
  return value.trim();
}

function nonEmptyText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum)
    throw new Error(`${label} is invalid`);
  return value.trim();
}

function bytes(value: unknown, label: string, maximum: number): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined || Buffer.byteLength(encoded) > maximum)
    throw new Error(`${label} exceeds its size limit`);
  return encoded;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Provider request contains an invalid number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (!value || typeof value !== "object") throw new Error("Provider request is not JSON");
  return `{${Object.entries(value as Row)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`)
    .join(",")}}`;
}

function audit(
  db: DatabaseSync,
  action: string,
  target: string,
  detail: Row,
): void {
  db.prepare(
    "INSERT INTO audit_events(id, actor, action, target_id, detail, created_at) VALUES (?, 'platform', ?, ?, ?, ?)",
  ).run(randomUUID(), action, target, JSON.stringify(detail), Date.now());
}

function rejectExecutableFields(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) rejectExecutableFields(item);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value as Row)) {
    if (prohibitedManifestKeys.has(key.toLowerCase()))
      throw new Error(`Plugin manifests cannot contain ${key}`);
    rejectExecutableFields(nested);
  }
}

function manifest(value: unknown): Manifest {
  const input = object(value, "manifest");
  rejectExecutableFields(input);
  if (input.apiVersion !== apiVersion)
    throw new Error(`Plugin apiVersion must be ${apiVersion}`);
  const operations = input.operations;
  if (
    !Array.isArray(operations) ||
    operations.length < 1 ||
    operations.length > 16
  )
    throw new Error("Plugin manifest operations are invalid");
  if (
    operations.some(
      (entry) =>
        typeof entry !== "string" || !(entry in pluginOperationModules),
    )
  )
    throw new Error("Plugin manifest requests an unsupported operation");
  const tools = input.tools === undefined ? [] : input.tools;
  if (
    !Array.isArray(tools) ||
    tools.length > 32 ||
    tools.some((entry) => typeof entry !== "string" || !identifier.test(entry))
  )
    throw new Error("Plugin manifest tools are invalid");
  const providerInput = input.provider === undefined ? {} : object(input.provider, "provider");
  if (Object.keys(providerInput).some((key) => key !== "inspect" && key !== "manage"))
    throw new Error("Plugin provider capabilities are invalid");
  if (
    providerInput.inspect !== undefined &&
    providerInput.inspect !== true &&
    providerInput.inspect !== false
  )
    throw new Error("Plugin provider inspect capability is invalid");
  if (
    providerInput.manage !== undefined &&
    providerInput.manage !== true &&
    providerInput.manage !== false
  )
    throw new Error("Plugin provider manage capability is invalid");
  const parsed: Manifest = {
    apiVersion,
    operations: [...new Set(operations)].sort(),
    tools: [...new Set(tools)].sort(),
    provider: { inspect: providerInput.inspect === true, manage: providerInput.manage === true },
  };
  bytes(parsed, "Plugin manifest", maxManifestBytes);
  return parsed;
}

function parseManifest(value: string): Manifest {
  try {
    return manifest(JSON.parse(value));
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown error";
    throw new Error(`Stored plugin manifest is invalid: ${detail}`);
  }
}

function pluginSummary(row: PluginRow) {
  const parsed = parseManifest(row.manifest_json);
  return {
    id: row.id,
    environmentId: row.environment_id,
    groupId: row.group_id,
    name: row.name,
    version: row.version,
    apiVersion: row.api_version,
    operations: parsed.operations,
    tools: parsed.tools,
    provider: parsed.provider,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function connectionSummary(row: ConnectionRow) {
  return {
    id: row.id,
    pluginId: row.plugin_id,
    environmentId: row.environment_id,
    groupId: row.group_id,
    name: row.name,
    state: row.state,
    hasExternalReference: row.external_ref !== null,
    ownership: row.ownership,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function install(store: PlatformDeps["store"]): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS platform_plugins (
      id TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL REFERENCES environments(id),
      group_id TEXT NOT NULL,
      name TEXT NOT NULL,
      version TEXT NOT NULL,
      api_version TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(environment_id, group_id, name)
    );
    CREATE TABLE IF NOT EXISTS platform_plugin_connections (
      id TEXT PRIMARY KEY,
      plugin_id TEXT NOT NULL REFERENCES platform_plugins(id),
      environment_id TEXT NOT NULL REFERENCES environments(id),
      group_id TEXT NOT NULL,
      name TEXT NOT NULL,
      external_ref TEXT,
      ownership TEXT NOT NULL DEFAULT 'imported' CHECK(ownership IN ('managed','imported')),
      config_secret TEXT,
      state TEXT NOT NULL CHECK(state IN ('connected','detached')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(plugin_id, name)
    );
    CREATE INDEX IF NOT EXISTS platform_plugins_scope ON platform_plugins(environment_id, group_id);
    CREATE INDEX IF NOT EXISTS platform_plugin_connections_scope ON platform_plugin_connections(environment_id, group_id);
    CREATE TABLE IF NOT EXISTS platform_plugin_provider_intents (
      id TEXT PRIMARY KEY,
      plugin_id TEXT NOT NULL REFERENCES platform_plugins(id),
      environment_id TEXT NOT NULL REFERENCES environments(id),
      group_id TEXT NOT NULL,
      name TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      connection_id TEXT NOT NULL UNIQUE,
      request_secret TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','completed')),
      external_ref TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(plugin_id, environment_id, group_id, name)
    );
    CREATE INDEX IF NOT EXISTS platform_plugin_provider_intents_scope ON platform_plugin_provider_intents(environment_id, group_id);
    CREATE TABLE IF NOT EXISTS platform_plugin_provider_delete_intents (
      id TEXT PRIMARY KEY,
      plugin_id TEXT NOT NULL REFERENCES platform_plugins(id),
      environment_id TEXT NOT NULL REFERENCES environments(id),
      group_id TEXT NOT NULL,
      connection_id TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      external_ref TEXT NOT NULL,
      payload_digest TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      request_secret TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','completed')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS platform_plugin_provider_delete_scope ON platform_plugin_provider_delete_intents(plugin_id, environment_id, group_id, name, state);
  `);
  try { store.db.exec("ALTER TABLE platform_plugin_connections ADD COLUMN ownership TEXT NOT NULL DEFAULT 'imported'"); } catch { /* Existing stores already have the column. */ }
  // Recover an older partial delete deterministically. New delete completion is
  // one transaction, but this protects stores created by a previous Control
  // version that had already recorded completion before a local detach.
  store.db.prepare(`UPDATE platform_plugin_connections
    SET state = 'detached', external_ref = NULL, config_secret = NULL, updated_at = ?
    WHERE state = 'connected' AND id IN (
      SELECT connection_id FROM platform_plugin_provider_delete_intents WHERE state = 'completed'
    )`).run(Date.now());
  // request_secret is NOT NULL for backwards-compatible table creation. An
  // empty string is an intentional tombstone: completed intents never decrypt
  // it, while pending intents retain their encrypted replay request.
  store.db.prepare(`UPDATE platform_plugin_provider_delete_intents
    SET request_secret = '', external_ref = '' WHERE state = 'completed' AND (request_secret <> '' OR external_ref <> '')`)
    .run();
}

function plugin(ctx: PlatformContext, id: string): PluginRow {
  if (!uuid.test(id)) throw new Error("Plugin id is invalid");
  const row = ctx.store.db
    .prepare(
      "SELECT * FROM platform_plugins WHERE id = ? AND environment_id = ? AND group_id = ?",
    )
    .get(id, ctx.environmentId, ctx.groupId) as PluginRow | undefined;
  if (!row) throw new Error("Plugin is unavailable in this group");
  return row;
}

function connection(ctx: PlatformContext, id: string): ConnectionRow {
  if (!uuid.test(id)) throw new Error("Connection id is invalid");
  const row = ctx.store.db
    .prepare(
      "SELECT id,plugin_id,environment_id,group_id,name,external_ref,ownership,state,created_at,updated_at FROM platform_plugin_connections WHERE id = ? AND environment_id = ? AND group_id = ?",
    )
    .get(id, ctx.environmentId, ctx.groupId) as ConnectionRow | undefined;
  if (!row) throw new Error("Plugin connection is unavailable in this group");
  return row;
}

function connectionConfig(ctx: PlatformContext, id: string): ProviderConnectionConfig {
  const row = ctx.store.db
    .prepare(
      "SELECT config_secret FROM platform_plugin_connections WHERE id = ? AND environment_id = ? AND group_id = ? AND state = 'connected'",
    )
    .get(id, ctx.environmentId, ctx.groupId) as { config_secret: string | null } | undefined;
  if (!row?.config_secret) throw new Error("Plugin connection is unavailable");
  const value = ctx.store.vault.decrypt<unknown>(row.config_secret);
  const input = object(value, "Stored plugin connection config");
  if (Object.keys(input).some((key) => key !== "endpoint" && key !== "token"))
    throw new Error("Stored provider configuration is invalid");
  const endpoint = nonEmptyText(input.endpoint, "Provider endpoint", 1_024);
  const token = input.token === undefined ? undefined : nonEmptyText(input.token, "Provider token", 8_192);
  return { endpoint, ...(token === undefined ? {} : { token }) };
}

function requireOwner(ctx: PlatformContext, action: string): void {
  if (!ctx.owner) throw new Error(`${action} requires an owner session`);
}

async function invokePlugin(
  ctx: PlatformContext,
  item: PluginRow,
  input: Row,
): Promise<unknown> {
  if (item.enabled !== 1) throw new Error("Plugin is disabled");
  const operation = optionalText(input.operation, "operation", 128);
  const parsed = parseManifest(item.manifest_json);
  if (!operation || !parsed.operations.includes(operation))
    throw new Error("Plugin operation is not declared by this manifest");
  const target = pluginOperationModules[operation];
  if (!target) throw new Error("Plugin operation is not supported");
  const [domain, action] = operation.split(".") as [string, string];
  const argumentsValue = object(input.arguments, "arguments");
  const forcedScope = {
    ...argumentsValue,
    environmentId: ctx.environmentId,
    groupId: ctx.groupId,
  };
  const module = (await import(`./${target}.ts`)) as {
    execute(
      context: PlatformContext,
      domain: string,
      action: string,
      input: Row,
    ): Promise<unknown>;
  };
  const result = await module.execute(ctx, domain, action, forcedScope);
  audit(ctx.store.db, "platform.plugin.invoked", item.id, { operation });
  return result;
}

function safeEnvironment(ctx: PlatformContext) {
  const environment = ctx.store.environment(ctx.environmentId);
  if (!environment || environment.projectId !== ctx.projectId)
    throw new Error("Environment is unavailable");
  return {
    id: environment.id,
    name: environment.name,
    protected: environment.protected,
    preview: environment.preview,
    expiresAt: environment.expiresAt,
  };
}

function safeServices(ctx: PlatformContext) {
  return ctx.store
    .state()
    .services.filter((service) => service.environmentId === ctx.environmentId)
    .map((service) => ({
      id: service.id,
      name: service.name,
      kind: service.kind,
      desired: service.desired,
      state: service.state,
      domains: service.domains,
      lastError: service.lastError,
    }));
}

function safeResources(ctx: PlatformContext) {
  return ctx.store.resources
    .listResources()
    .filter((resource) => resource.environmentId === ctx.environmentId)
    .map((resource) => ({
      id: resource.id,
      name: resource.name,
      type: resource.type,
      state: resource.state,
      lastError: resource.lastError,
    }));
}

function mcpTools() {
  return [
    {
      name: "knotplane_environment_inspect",
      description: "Read metadata for the current Knotplane environment.",
      action: "environment.inspect",
      readOnly: true,
    },
    {
      name: "knotplane_services_list",
      description:
        "List services in the current environment without variables or credentials.",
      action: "services.list",
      readOnly: true,
    },
    {
      name: "knotplane_resources_list",
      description:
        "List managed resources in the current environment without credentials.",
      action: "resources.list",
      readOnly: true,
    },
    {
      name: "knotplane_changes_plan",
      description:
        "Create a draft Change plan. It never approves or applies a deployment.",
      action: "changes.plan",
      readOnly: false,
    },
    {
      name: "knotplane_ai_changes_plan",
      description:
        "Create a draft Change from a bounded request through the configured AI planner. It never approves or applies a deployment.",
      action: "ai.propose",
      readOnly: false,
    },
  ];
}

function rejectProposalSecrets(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) rejectProposalSecrets(item);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value as Row)) {
    if (/secret|password|token|credential|authorization|variable/i.test(key))
      throw new Error("MCP proposals cannot contain secret or variable fields");
    rejectProposalSecrets(nested);
  }
}

function proposal(ctx: PlatformContext, input: Row) {
  requireOwner(ctx, "MCP change proposals");
  const payload = object(input.payload, "payload");
  rejectProposalSecrets(payload);
  const proposed = {
    environmentId: ctx.environmentId,
    resources: payload.resources ?? [],
    services: payload.services ?? [],
    actions: payload.actions ?? [],
  };
  bytes(proposed, "MCP proposal", 128 * 1024);
  const change = ctx.changes.plan(proposed);
  audit(ctx.store.db, "platform.mcp.proposed_change", change.id, {
    environmentId: ctx.environmentId,
    status: change.status,
  });
  return {
    id: change.id,
    environmentId: change.environmentId,
    status: change.status,
    specHash: change.specHash,
    expiresAt: change.expiresAt,
    items: change.items,
  };
}

function plannerPrompt(ctx: PlatformContext, request: string): Record<string, unknown> {
  return {
    version: "knotplane-ai-plan/v1",
    instruction:
      "Return JSON only. Return {payload:{resources:[],services:[],actions:[]}}. Do not include variables, credentials, commands, code, URLs, approval, or extra fields. The result only creates a draft and cannot apply changes.",
    request,
    environment: safeEnvironment(ctx),
    services: safeServices(ctx),
    resources: safeResources(ctx),
  };
}

function rejectPlannerSecrets(request: string): void {
  if (/\b(?:secret|password|token|credential|authorization|api[ _-]?key)\b/i.test(request))
    throw new Error("AI planner requests cannot contain secret material");
}

function plannerPayload(value: unknown): Row {
  const input = object(value, "AI planner response");
  const payload = object(input.payload, "AI planner payload");
  if (Object.keys(input).some((key) => key !== "payload"))
    throw new Error("AI planner response contains unsupported fields");
  rejectProposalSecrets(payload);
  return {
    resources: payload.resources ?? [],
    services: payload.services ?? [],
    actions: payload.actions ?? [],
  };
}

function deterministicPlanner(request: string): Row {
  const web = /^create web ([a-z][a-z0-9-]{0,62}) using image ([a-z0-9./:@_-]{1,255}) on port ([1-9][0-9]{0,4})$/i.exec(request);
  if (web) {
    const port = Number(web[3]);
    if (port > 65_535) throw new Error("AI planner port is invalid");
    return { resources: [], services: [{ name: web[1], kind: "web", image: web[2], port }], actions: [] };
  }
  const resource = /^create (postgresql|valkey) resource ([a-z][a-z0-9-]{0,62})$/i.exec(request);
  if (resource)
    return { resources: [{ type: resource[1].toLowerCase(), name: resource[2] }], services: [], actions: [] };
  throw new Error("Deterministic AI planner supports a web service or PostgreSQL/Valkey resource request");
}

function configuredHost(variable: string, endpoint: URL): void {
  const allowed = (process.env[variable] ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length === 0 || !allowed.includes(endpoint.hostname.toLowerCase()))
    throw new Error("Endpoint host is not allowed by the operator");
}

function endpoint(value: string, label: string, allowlist: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} is invalid`);
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password)
    throw new Error(`${label} must use HTTPS without embedded credentials`);
  configuredHost(allowlist, parsed);
  return parsed;
}

async function responseJson(response: Response, label: string, maximum: number): Promise<unknown> {
  const body = await boundedUtf8(response, maximum, `${label} response`);
  if (!response.ok) throw new Error(`${label} failed with HTTP ${response.status}`);
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${label} response is not valid JSON`);
  }
}

async function aiProposal(ctx: PlatformContext, input: Row) {
  requireOwner(ctx, "AI change proposals");
  const request = nonEmptyText(input.request, "AI planner request", maxPlannerRequestBytes);
  rejectPlannerSecrets(request);
  const prompt = plannerPrompt(ctx, request);
  let payload: Row;
  let adapter: "deterministic" | "remote";
  if (process.env.KNOTPLANE_AI_PLANNER_ADAPTER === "deterministic") {
    payload = deterministicPlanner(request);
    adapter = "deterministic";
  } else {
    const url = endpoint(
      nonEmptyText(process.env.KNOTPLANE_AI_PLANNER_URL, "AI planner endpoint", 1_024),
      "AI planner endpoint",
      "KNOTPLANE_AI_PLANNER_HOSTS",
    );
    const token = nonEmptyText(process.env.KNOTPLANE_AI_PLANNER_TOKEN, "AI planner token", 8_192);
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(prompt),
    });
    payload = plannerPayload(await responseJson(response, "AI planner", maxPlannerResponseBytes));
    adapter = "remote";
  }
  const change = proposal(ctx, { payload });
  audit(ctx.store.db, "platform.ai.proposed_change", change.id, {
    adapter,
    requestHash: createHash("sha256").update(request).digest("hex"),
    requestBytes: Buffer.byteLength(request),
    environmentId: ctx.environmentId,
  });
  return { ...change, planner: { adapter } };
}

function sanitiseProviderValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return value.slice(0, 2_048);
  if (depth >= 4) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, 32).map((item) => sanitiseProviderValue(item, depth + 1));
  if (!value || typeof value !== "object") return null;
  const result: Row = {};
  for (const [key, nested] of Object.entries(value as Row).slice(0, 32)) {
    if (/secret|password|token|credential|authorization|api.?key/i.test(key)) continue;
    result[key.slice(0, 80)] = sanitiseProviderValue(nested, depth + 1);
  }
  return result;
}

async function inspectProvider(ctx: PlatformContext, item: PluginRow, input: Row) {
  requireOwner(ctx, "Provider inspection");
  if (item.enabled !== 1) throw new Error("Plugin is disabled");
  if (!parseManifest(item.manifest_json).provider.inspect)
    throw new Error("Plugin does not declare provider inspection");
  const connectionId = text(input.connectionId, "connectionId", uuid);
  const selected = connection(ctx, connectionId);
  if (selected.plugin_id !== item.id) throw new Error("Plugin connection is unavailable");
  const config = connectionConfig(ctx, selected.id);
  const url = endpoint(config.endpoint, "Provider endpoint", "KNOTPLANE_PROVIDER_INSPECT_HOSTS");
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: {
      "content-type": "application/json",
      ...(config.token ? { authorization: `Bearer ${config.token}` } : {}),
    },
    body: JSON.stringify({ action: "inspect", externalRef: selected.external_ref }),
  });
  const metadata = sanitiseProviderValue(await responseJson(response, "Provider inspection", maxProviderResponseBytes));
  audit(ctx.store.db, "platform.plugin.provider_inspected", selected.id, { pluginId: item.id });
  return { connection: connectionSummary(selected), metadata };
}

function providerResult(value: unknown, label: string): { externalRef?: string; metadata?: unknown } {
  const result = object(value, label);
  const externalRef = result.externalRef === undefined ? undefined : optionalText(result.externalRef, "Provider externalRef", 512);
  if (externalRef === null) throw new Error("Provider externalRef is invalid");
  return { ...(externalRef === undefined ? {} : { externalRef }), ...(result.metadata === undefined ? {} : { metadata: sanitiseProviderValue(result.metadata) }) };
}

function providerManagementAllowed(item: PluginRow): void {
  if (item.enabled !== 1) throw new Error("Plugin is disabled");
  if (!parseManifest(item.manifest_json).provider.manage)
    throw new Error("Plugin does not declare provider lifecycle management");
}

function providerIntent(
  ctx: PlatformContext,
  item: PluginRow,
  name: string,
  contentDigest: string,
  requestSecret: string,
): ProviderIntentRow {
  if (pendingDeleteForName(ctx, item, name))
    throw new Error("Provider deletion is in progress for this connection name");
  const existing = ctx.store.db.prepare(`SELECT * FROM platform_plugin_provider_intents
    WHERE plugin_id = ? AND environment_id = ? AND group_id = ? AND name = ?`)
    .get(item.id, ctx.environmentId, ctx.groupId, name) as ProviderIntentRow | undefined;
  if (existing) {
    if (existing.content_digest !== contentDigest)
      throw new Error("Provider connection name is already being created with different content");
    return existing;
  }
  const previous = ctx.store.db.prepare("SELECT id, state, ownership FROM platform_plugin_connections WHERE plugin_id = ? AND name = ?")
    .get(item.id, name) as { id: string; state: string; ownership: string } | undefined;
  if (previous) {
    if (previous.state !== "detached" || previous.ownership !== "managed")
      throw new Error("Plugin connection name already exists");
    // The prior provider delete completed before this new lifecycle. Removing
    // its detached local record lets the new pending intent own a fresh id.
    ctx.store.db.prepare("DELETE FROM platform_plugin_connections WHERE id = ? AND state = 'detached' AND ownership = 'managed'")
      .run(previous.id);
  }
  const id = randomUUID();
  const idempotencyKey = `kp_plugin_${createHash("sha256")
    // Stored intent identity keeps retries stable. A delete/re-create starts
    // a new intent so it cannot replay a prior, deleted remote object.
    .update(`${id}:${item.id}:${ctx.environmentId}:${ctx.groupId}:${name}:${contentDigest}`)
    .digest("base64url")}`;
  const now = Date.now();
  try {
    ctx.store.db.prepare(`INSERT INTO platform_plugin_provider_intents(
      id,plugin_id,environment_id,group_id,name,content_digest,idempotency_key,connection_id,request_secret,state,external_ref,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,'pending',NULL,?,?)`).run(
      id,
      item.id,
      ctx.environmentId,
      ctx.groupId,
      name,
      contentDigest,
      idempotencyKey,
      randomUUID(),
      requestSecret,
      now,
      now,
    );
  } catch {
    // A concurrent creator won the unique scope/name race. Re-read it and
    // compare the digest before any request can leave this process.
    const raced = ctx.store.db.prepare(`SELECT * FROM platform_plugin_provider_intents
      WHERE plugin_id = ? AND environment_id = ? AND group_id = ? AND name = ?`)
      .get(item.id, ctx.environmentId, ctx.groupId, name) as ProviderIntentRow | undefined;
    if (!raced || raced.content_digest !== contentDigest)
      throw new Error("Provider connection name is already being created with different content");
    return raced;
  }
  return ctx.store.db.prepare("SELECT * FROM platform_plugin_provider_intents WHERE id = ?")
    .get(id) as ProviderIntentRow;
}

function completedProviderConnection(ctx: PlatformContext, intent: ProviderIntentRow): ConnectionRow {
  if (intent.state !== "completed") throw new Error("Provider creation is not complete");
  const selected = connection(ctx, intent.connection_id);
  if (selected.plugin_id !== intent.plugin_id || selected.name !== intent.name || selected.ownership !== "managed")
    throw new Error("Provider creation record is inconsistent");
  return selected;
}

function pendingDeleteForConnection(ctx: PlatformContext, connectionId: string): boolean {
  return Boolean(ctx.store.db.prepare(`SELECT 1 FROM platform_plugin_provider_delete_intents
    WHERE connection_id = ? AND environment_id = ? AND group_id = ? AND state = 'pending'`)
    .get(connectionId, ctx.environmentId, ctx.groupId));
}

function pendingDeleteForName(ctx: PlatformContext, item: PluginRow, name: string): boolean {
  return Boolean(ctx.store.db.prepare(`SELECT 1 FROM platform_plugin_provider_delete_intents
    WHERE plugin_id = ? AND environment_id = ? AND group_id = ? AND name = ? AND state = 'pending'`)
    .get(item.id, ctx.environmentId, ctx.groupId, name));
}

function providerDeleteIntent(
  ctx: PlatformContext,
  item: PluginRow,
  selected: ConnectionRow,
  config: ProviderConnectionConfig,
  payload: unknown,
): ProviderDeleteIntentRow {
  const digest = createHash("sha256").update(canonicalJson({
    pluginId: item.id,
    environmentId: ctx.environmentId,
    groupId: ctx.groupId,
    connectionId: selected.id,
    externalRef: selected.external_ref,
    payload,
  })).digest("hex");
  const existing = ctx.store.db.prepare("SELECT * FROM platform_plugin_provider_delete_intents WHERE connection_id = ?")
    .get(selected.id) as ProviderDeleteIntentRow | undefined;
  if (existing) {
    if (existing.payload_digest !== digest)
      throw new Error("Provider deletion is already pending with different content");
    return existing;
  }
  const id = randomUUID();
  const now = Date.now();
  try {
    ctx.store.db.prepare(`INSERT INTO platform_plugin_provider_delete_intents(
      id,plugin_id,environment_id,group_id,connection_id,name,external_ref,payload_digest,idempotency_key,request_secret,state,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,?)`).run(
      id,
      item.id,
      ctx.environmentId,
      ctx.groupId,
      selected.id,
      selected.name,
      selected.external_ref,
      digest,
      `kp_plugin_delete_${createHash("sha256").update(`${id}:${digest}`).digest("base64url")}`,
      ctx.store.vault.encrypt({ config, payload }),
      now,
      now,
    );
  } catch {
    const raced = ctx.store.db.prepare("SELECT * FROM platform_plugin_provider_delete_intents WHERE connection_id = ?")
      .get(selected.id) as ProviderDeleteIntentRow | undefined;
    if (!raced || raced.payload_digest !== digest)
      throw new Error("Provider deletion is already pending with different content");
    return raced;
  }
  return ctx.store.db.prepare("SELECT * FROM platform_plugin_provider_delete_intents WHERE id = ?")
    .get(id) as ProviderDeleteIntentRow;
}

function completedDeleteSummary(intent: ProviderDeleteIntentRow) {
  return {
    id: intent.connection_id,
    pluginId: intent.plugin_id,
    environmentId: intent.environment_id,
    groupId: intent.group_id,
    name: intent.name,
    state: "detached",
    hasExternalReference: false,
    ownership: "managed" as const,
  };
}

function completeProviderDelete(ctx: PlatformContext, intent: ProviderDeleteIntentRow): ReturnType<typeof completedDeleteSummary> {
  if (intent.state === "completed") return completedDeleteSummary(intent);
  ctx.store.db.exec("SAVEPOINT platform_provider_delete_completion");
  try {
    // This predicate names the original connection. A late response for an
    // old delete can never detach a later connection that reused the name.
    ctx.store.db.prepare(`UPDATE platform_plugin_connections
      SET state = 'detached', external_ref = NULL, config_secret = NULL, updated_at = ?
      WHERE id = ? AND plugin_id = ? AND environment_id = ? AND group_id = ? AND ownership = 'managed'`)
      .run(Date.now(), intent.connection_id, intent.plugin_id, intent.environment_id, intent.group_id);
    ctx.store.db.prepare("DELETE FROM platform_plugin_provider_intents WHERE connection_id = ?")
      .run(intent.connection_id);
    ctx.store.db.prepare(`UPDATE platform_plugin_provider_delete_intents
      SET state = 'completed', request_secret = '', external_ref = '', updated_at = ? WHERE id = ? AND state = 'pending'`)
      .run(Date.now(), intent.id);
    ctx.store.db.exec("RELEASE SAVEPOINT platform_provider_delete_completion");
  } catch (error) {
    ctx.store.db.exec("ROLLBACK TO SAVEPOINT platform_provider_delete_completion; RELEASE SAVEPOINT platform_provider_delete_completion");
    const completed = ctx.store.db.prepare("SELECT * FROM platform_plugin_provider_delete_intents WHERE id = ?")
      .get(intent.id) as ProviderDeleteIntentRow | undefined;
    if (completed?.state === "completed") return completedDeleteSummary(completed);
    throw error;
  }
  return completedDeleteSummary(ctx.store.db.prepare("SELECT * FROM platform_plugin_provider_delete_intents WHERE id = ?")
    .get(intent.id) as ProviderDeleteIntentRow);
}

function completeProviderIntent(
  ctx: PlatformContext,
  item: PluginRow,
  intent: ProviderIntentRow,
  config: ProviderConnectionConfig,
  externalRef: string,
): ConnectionRow {
  const current = ctx.store.db.prepare("SELECT * FROM platform_plugin_provider_intents WHERE id = ?")
    .get(intent.id) as ProviderIntentRow | undefined;
  if (!current) throw new Error("Provider creation intent is unavailable");
  if (current.state === "completed") return completedProviderConnection(ctx, current);
  const now = Date.now();
  ctx.store.db.exec("SAVEPOINT platform_provider_create_completion");
  try {
    ctx.store.db.prepare(`INSERT INTO platform_plugin_connections(
      id,plugin_id,environment_id,group_id,name,external_ref,ownership,config_secret,state,created_at,updated_at
    ) VALUES(?,?,?,?,?,?, 'managed', ?, 'connected', ?, ?)`)
      .run(intent.connection_id, item.id, ctx.environmentId, ctx.groupId, intent.name, externalRef, ctx.store.vault.encrypt(config), now, now);
    ctx.store.db.prepare(`UPDATE platform_plugin_provider_intents
      SET state = 'completed', external_ref = ?, updated_at = ? WHERE id = ? AND state = 'pending'`)
      .run(externalRef, now, intent.id);
    ctx.store.db.exec("RELEASE SAVEPOINT platform_provider_create_completion");
  } catch (error) {
    ctx.store.db.exec("ROLLBACK TO SAVEPOINT platform_provider_create_completion; RELEASE SAVEPOINT platform_provider_create_completion");
    const completed = ctx.store.db.prepare("SELECT * FROM platform_plugin_provider_intents WHERE id = ?")
      .get(intent.id) as ProviderIntentRow | undefined;
    if (completed?.state === "completed") return completedProviderConnection(ctx, completed);
    throw error;
  }
  return completedProviderConnection(
    ctx,
    ctx.store.db.prepare("SELECT * FROM platform_plugin_provider_intents WHERE id = ?")
      .get(intent.id) as ProviderIntentRow,
  );
}

async function providerRequest(
  ctx: PlatformContext,
  item: PluginRow,
  config: ProviderConnectionConfig,
  action: "create" | "update" | "delete",
  externalRef: string | null,
  payload: unknown,
  idempotencyKey?: string,
): Promise<{ externalRef?: string; metadata?: unknown }> {
  providerManagementAllowed(item);
  const url = endpoint(config.endpoint, "Provider endpoint", "KNOTPLANE_PROVIDER_MANAGE_HOSTS");
  bytes(payload, "Provider payload", 64 * 1024);
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: {
      "content-type": "application/json",
      ...(config.token ? { authorization: `Bearer ${config.token}` } : {}),
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body: JSON.stringify({ action, externalRef, payload, environmentId: ctx.environmentId, groupId: ctx.groupId }),
  });
  return providerResult(await responseJson(response, "Provider lifecycle operation", maxProviderResponseBytes), "Provider lifecycle response");
}

async function provisionProvider(ctx: PlatformContext, item: PluginRow, input: Row) {
  requireOwner(ctx, "Provider provisioning");
  const name = text(input.name, "name");
  const config = input.config === undefined ? {} : object(input.config, "config");
  bytes(config, "Plugin connection config", maxConnectionBytes);
  const decoded = (() => {
    const endpointValue = nonEmptyText(config.endpoint, "Provider endpoint", 1_024);
    const token = config.token === undefined ? undefined : nonEmptyText(config.token, "Provider token", 8_192);
    if (Object.keys(config).some((key) => key !== "endpoint" && key !== "token"))
      throw new Error("Provider connection config is invalid");
    return { endpoint: endpointValue, ...(token === undefined ? {} : { token }) };
  })();
  const payload = input.payload ?? {};
  bytes(payload, "Provider payload", 64 * 1024);
  providerManagementAllowed(item);
  endpoint(decoded.endpoint, "Provider endpoint", "KNOTPLANE_PROVIDER_MANAGE_HOSTS");
  const contentDigest = createHash("sha256")
    .update(canonicalJson({
      pluginId: item.id,
      environmentId: ctx.environmentId,
      groupId: ctx.groupId,
      name,
      config: decoded,
      payload,
    }))
    .digest("hex");
  const intent = providerIntent(
    ctx,
    item,
    name,
    contentDigest,
    ctx.store.vault.encrypt({ config: decoded, payload }),
  );
  if (intent.state === "completed")
    return { connection: connectionSummary(completedProviderConnection(ctx, intent)) };
  const request = ctx.store.vault.decrypt<unknown>(intent.request_secret);
  const requestInput = object(request, "Stored provider creation request");
  const requestConfig = object(requestInput.config, "Stored provider connection config") as ProviderConnectionConfig;
  const requestPayload = requestInput.payload ?? {};
  const result = await providerRequest(ctx, item, requestConfig, "create", null, requestPayload, intent.idempotency_key);
  if (!result.externalRef) throw new Error("Provider create response must include externalRef");
  const created = completeProviderIntent(ctx, item, intent, requestConfig, result.externalRef);
  audit(ctx.store.db, "platform.plugin.provider_created", created.id, { pluginId: item.id });
  return { connection: connectionSummary(created), ...(result.metadata === undefined ? {} : { metadata: result.metadata }) };
}

async function updateProvider(ctx: PlatformContext, item: PluginRow, input: Row) {
  requireOwner(ctx, "Provider update");
  const selected = connection(ctx, text(input.connectionId, "connectionId", uuid));
  if (selected.plugin_id !== item.id || selected.state !== "connected" || selected.ownership !== "managed")
    throw new Error("Only a managed provider resource can be updated");
  if (pendingDeleteForConnection(ctx, selected.id))
    throw new Error("Provider deletion is in progress");
  const result = await providerRequest(ctx, item, connectionConfig(ctx, selected.id), "update", selected.external_ref, input.payload ?? {});
  const externalRef = result.externalRef ?? selected.external_ref;
  ctx.store.db.prepare("UPDATE platform_plugin_connections SET external_ref = ?, updated_at = ? WHERE id = ?").run(externalRef, Date.now(), selected.id);
  audit(ctx.store.db, "platform.plugin.provider_updated", selected.id, { pluginId: item.id });
  return { connection: connectionSummary(connection(ctx, selected.id)), ...(result.metadata === undefined ? {} : { metadata: result.metadata }) };
}

async function deleteProvider(ctx: PlatformContext, item: PluginRow, input: Row) {
  requireOwner(ctx, "Provider delete");
  const connectionId = text(input.connectionId, "connectionId", uuid);
  const existingIntent = ctx.store.db.prepare(`SELECT * FROM platform_plugin_provider_delete_intents
    WHERE connection_id = ? AND environment_id = ? AND group_id = ?`)
    .get(connectionId, ctx.environmentId, ctx.groupId) as ProviderDeleteIntentRow | undefined;
  if (existingIntent?.state === "completed") {
    if (existingIntent.plugin_id !== item.id) throw new Error("Plugin connection is unavailable in this group");
    return completedDeleteSummary(existingIntent);
  }
  const selected = connection(ctx, connectionId);
  if (selected.plugin_id !== item.id || selected.state !== "connected" || selected.ownership !== "managed")
    throw new Error("Imported provider resources cannot be deleted by Knotplane");
  const payload = input.payload ?? {};
  bytes(payload, "Provider payload", 64 * 1024);
  const intent = providerDeleteIntent(ctx, item, selected, connectionConfig(ctx, selected.id), payload);
  if (intent.state === "completed") return completedDeleteSummary(intent);
  const request = object(ctx.store.vault.decrypt<unknown>(intent.request_secret), "Stored provider deletion request");
  const config = object(request.config, "Stored provider connection config") as ProviderConnectionConfig;
  await providerRequest(ctx, item, config, "delete", intent.external_ref, request.payload ?? {}, intent.idempotency_key);
  const result = completeProviderDelete(ctx, intent);
  audit(ctx.store.db, "platform.plugin.provider_deleted", selected.id, { pluginId: item.id });
  return result;
}

function inspect(ctx: PlatformContext, input: Row) {
  const tool = optionalText(input.tool, "tool", 96);
  if (!tool) throw new Error("MCP tool is required");
  if (tool === "environment.inspect") return safeEnvironment(ctx);
  if (tool === "services.list") return safeServices(ctx);
  if (tool === "resources.list") return safeResources(ctx);
  throw new Error("MCP tool is not read-only or is unsupported");
}

async function plugins(
  ctx: PlatformContext,
  action: string,
  input: Row,
): Promise<unknown> {
  if (action === "list") {
    return (
      ctx.store.db
        .prepare(
          "SELECT * FROM platform_plugins WHERE environment_id = ? AND group_id = ? ORDER BY name",
        )
        .all(ctx.environmentId, ctx.groupId) as PluginRow[]
    ).map(pluginSummary);
  }
  if (action === "connections") {
    return (
      ctx.store.db
        .prepare(
          "SELECT id,plugin_id,environment_id,group_id,name,external_ref,ownership,state,created_at,updated_at FROM platform_plugin_connections WHERE environment_id = ? AND group_id = ? ORDER BY name",
        )
        .all(ctx.environmentId, ctx.groupId) as ConnectionRow[]
    ).map(connectionSummary);
  }
  if (action === "invoke")
    return invokePlugin(
      ctx,
      plugin(ctx, text(input.pluginId, "pluginId", uuid)),
      input,
    );
  if (action === "inspect")
    return inspectProvider(
      ctx,
      plugin(ctx, text(input.pluginId, "pluginId", uuid)),
      input,
    );
  if (action === "provision")
    return provisionProvider(ctx, plugin(ctx, text(input.pluginId, "pluginId", uuid)), input);
  if (action === "providerUpdate")
    return updateProvider(ctx, plugin(ctx, text(input.pluginId, "pluginId", uuid)), input);
  if (action === "providerDelete")
    return deleteProvider(ctx, plugin(ctx, text(input.pluginId, "pluginId", uuid)), input);
  requireOwner(ctx, `Plugin ${action}`);
  if (action === "install") {
    const name = text(input.name, "name");
    const version = optionalText(input.version, "version", 100);
    if (!version || !pluginVersion.test(version))
      throw new Error("Plugin version is invalid");
    const parsed = manifest(input.manifest);
    const now = Date.now();
    const id = randomUUID();
    try {
      ctx.store.db
        .prepare(
          "INSERT INTO platform_plugins(id,environment_id,group_id,name,version,api_version,manifest_json,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?)",
        )
        .run(
          id,
          ctx.environmentId,
          ctx.groupId,
          name,
          version,
          apiVersion,
          JSON.stringify(parsed),
          now,
          now,
        );
    } catch {
      throw new Error("Plugin name is already installed in this group");
    }
    const item = plugin(ctx, id);
    audit(ctx.store.db, "platform.plugin.installed", id, {
      name,
      version,
      operations: parsed.operations,
    });
    return pluginSummary(item);
  }
  if (action === "upgrade") {
    const item = plugin(ctx, text(input.pluginId, "pluginId", uuid));
    const version = optionalText(input.version, "version", 100);
    if (!version || !pluginVersion.test(version))
      throw new Error("Plugin version is invalid");
    const parsed = manifest(input.manifest);
    ctx.store.db
      .prepare(
        "UPDATE platform_plugins SET version = ?, api_version = ?, manifest_json = ?, updated_at = ? WHERE id = ?",
      )
      .run(version, apiVersion, JSON.stringify(parsed), Date.now(), item.id);
    audit(ctx.store.db, "platform.plugin.upgraded", item.id, {
      version,
      operations: parsed.operations,
    });
    return pluginSummary(plugin(ctx, item.id));
  }
  if (action === "enable" || action === "disable") {
    const item = plugin(ctx, text(input.pluginId, "pluginId", uuid));
    ctx.store.db
      .prepare(
        "UPDATE platform_plugins SET enabled = ?, updated_at = ? WHERE id = ?",
      )
      .run(action === "enable" ? 1 : 0, Date.now(), item.id);
    audit(ctx.store.db, `platform.plugin.${action}d`, item.id, {});
    return pluginSummary(plugin(ctx, item.id));
  }
  if (action === "connect") {
    const item = plugin(ctx, text(input.pluginId, "pluginId", uuid));
    const name = text(input.name, "name");
    const externalRef = optionalText(input.externalRef, "externalRef", 512);
    const config =
      input.config === undefined ? {} : object(input.config, "config");
    bytes(config, "Plugin connection config", maxConnectionBytes);
    const now = Date.now();
    const id = randomUUID();
    try {
      ctx.store.db
        .prepare(
          "INSERT INTO platform_plugin_connections(id,plugin_id,environment_id,group_id,name,external_ref,ownership,config_secret,state,created_at,updated_at) VALUES(?,?,?,?,?,?,'imported',?,?,?,?)",
        )
        .run(
          id,
          item.id,
          ctx.environmentId,
          ctx.groupId,
          name,
          externalRef,
          ctx.store.vault.encrypt(config),
          "connected",
          now,
          now,
        );
    } catch {
      throw new Error("Plugin connection name already exists");
    }
    audit(ctx.store.db, "platform.plugin.connection_imported", id, {
      pluginId: item.id,
      name,
    });
    return connectionSummary(connection(ctx, id));
  }
  if (action === "detach") {
    const item = connection(
      ctx,
      text(input.connectionId, "connectionId", uuid),
    );
    ctx.store.db
      .prepare(
        "UPDATE platform_plugin_connections SET state = 'detached', external_ref = NULL, config_secret = NULL, updated_at = ? WHERE id = ?",
      )
      .run(Date.now(), item.id);
    audit(ctx.store.db, "platform.plugin.connection_detached", item.id, {
      pluginId: item.plugin_id,
    });
    return connectionSummary(connection(ctx, item.id));
  }
  throw new Error("Plugin action is unsupported");
}

async function mcp(
  ctx: PlatformContext,
  action: string,
  input: Row,
): Promise<unknown> {
  if (action === "list") return mcpTools();
  if (action === "inspect") return inspect(ctx, input);
  if (action === "propose") return proposal(ctx, input);
  if (action === "ai_propose") return aiProposal(ctx, input);
  throw new Error("MCP action is unsupported");
}

export async function execute(
  ctx: PlatformContext,
  domain: string,
  action: string,
  input: Row,
): Promise<unknown> {
  install(ctx.store);
  if (domain === "plugins") return plugins(ctx, action, object(input));
  if (domain === "mcp") return mcp(ctx, action, object(input));
  throw new Error("Extensions domain is unsupported");
}

export async function tick(_deps: PlatformDeps): Promise<void> {
  // Plugin descriptors have no executable process. Their lifecycle is driven
  // by the owning group and explicit enable/disable actions.
}

/**
 * Called by Platform after a Group is deleted or expires. Connection secrets
 * live only on the plugin connection rows, so deleting those first guarantees
 * a plugin descriptor can never retain a recoverable provider configuration.
 * The operation is intentionally repeat-safe because lifecycle recovery can
 * replay cleanup after a control-plane restart.
 */
export function removeGroup(
  store: PlatformDeps["store"],
  groupId: string,
): void {
  if (!uuid.test(groupId)) throw new Error("Group id is invalid");
  install(store);
  store.db.exec("SAVEPOINT platform_extensions_group_cleanup");
  try {
    store.db
      .prepare("DELETE FROM platform_plugin_provider_delete_intents WHERE group_id = ?")
      .run(groupId);
    store.db
      .prepare("DELETE FROM platform_plugin_provider_intents WHERE group_id = ?")
      .run(groupId);
    store.db
      .prepare("DELETE FROM platform_plugin_connections WHERE group_id = ?")
      .run(groupId);
    store.db
      .prepare("DELETE FROM platform_plugins WHERE group_id = ?")
      .run(groupId);
    store.db.exec("RELEASE SAVEPOINT platform_extensions_group_cleanup");
    audit(store.db, "platform.extensions.group_removed", groupId, {});
  } catch (error) {
    store.db.exec(
      "ROLLBACK TO SAVEPOINT platform_extensions_group_cleanup; RELEASE SAVEPOINT platform_extensions_group_cleanup",
    );
    throw error;
  }
}
