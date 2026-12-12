import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";

const apiVersion = "knotplane.platform/v1";
const identifier = /^[a-z][a-z0-9-]{0,62}$/;
const pluginVersion =
  /^(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}(?:-[0-9A-Za-z.-]+)?$/;
const uuid = /^[0-9a-f-]{36}$/;
const maxManifestBytes = 16 * 1024;
const maxConnectionBytes = 16 * 1024;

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
  state: "connected" | "detached";
  created_at: number;
  updated_at: number;
};
type Manifest = {
  apiVersion: typeof apiVersion;
  operations: string[];
  tools: string[];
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

function bytes(value: unknown, label: string, maximum: number): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined || Buffer.byteLength(encoded) > maximum)
    throw new Error(`${label} exceeds its size limit`);
  return encoded;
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
  const parsed: Manifest = {
    apiVersion,
    operations: [...new Set(operations)].sort(),
    tools: [...new Set(tools)].sort(),
  };
  bytes(parsed, "Plugin manifest", maxManifestBytes);
  return parsed;
}

function parseManifest(value: string): Manifest {
  try {
    return manifest(JSON.parse(value));
  } catch {
    throw new Error("Stored plugin manifest is invalid");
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
      config_secret TEXT,
      state TEXT NOT NULL CHECK(state IN ('connected','detached')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(plugin_id, name)
    );
    CREATE INDEX IF NOT EXISTS platform_plugins_scope ON platform_plugins(environment_id, group_id);
    CREATE INDEX IF NOT EXISTS platform_plugin_connections_scope ON platform_plugin_connections(environment_id, group_id);
  `);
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
      "SELECT id,plugin_id,environment_id,group_id,name,external_ref,state,created_at,updated_at FROM platform_plugin_connections WHERE id = ? AND environment_id = ? AND group_id = ?",
    )
    .get(id, ctx.environmentId, ctx.groupId) as ConnectionRow | undefined;
  if (!row) throw new Error("Plugin connection is unavailable in this group");
  return row;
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
          "SELECT id,plugin_id,environment_id,group_id,name,external_ref,state,created_at,updated_at FROM platform_plugin_connections WHERE environment_id = ? AND group_id = ? ORDER BY name",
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
          "INSERT INTO platform_plugin_connections(id,plugin_id,environment_id,group_id,name,external_ref,config_secret,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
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
