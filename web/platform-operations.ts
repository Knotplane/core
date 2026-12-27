/**
 * The dashboard's typed contract for the Platform HTTP gateway.
 *
 * The server deliberately accepts a dynamic `:domain/:action` route.  That
 * makes sense at the transport boundary, but it must not make every caller in
 * the React tree accept arbitrary strings or untyped payloads.  This module
 * is the closed set of operations used by the dashboard.  New controls add an
 * operation here before they can make a gateway request.
 */
import type { PlatformDomain as SdkPlatformDomain } from "@knotplane/sdk";
import type { PlatformItem } from "./platform-value.js";

export type PlatformJsonPrimitive = string | number | boolean | null;
export type PlatformJsonValue =
  | PlatformJsonPrimitive
  | { readonly [key: string]: PlatformJsonValue }
  | readonly PlatformJsonValue[];

export type PlatformApproval = Readonly<{
  id: string;
  specHash: string;
  expiresAt: number;
}>;

export type PlatformApprovalRequired = Readonly<{
  approvalRequired: true;
  approval: PlatformApproval;
}>;

/** A display row returned by a dynamic platform operation. */
export type PlatformOperationItem = PlatformItem;
export type PlatformNamedItem = PlatformItem & Readonly<{ id: string; name: string }>;
export type PlatformGroupItem = PlatformNamedItem & Readonly<{ expiresAt: number | null }>;
export type PlatformGrantItem = PlatformItem & Readonly<{ id: string; expiresAt: number }>;
/** List rows predate the `createdAt` field; create responses must include it. */
export type PlatformQueueListItem = PlatformNamedItem & Readonly<{ createdAt?: number }>;
export type PlatformQueueItem = PlatformNamedItem & Readonly<{ createdAt: number }>;
export type PlatformCronItem = PlatformNamedItem & Readonly<{
  expression: string;
  timezone: string;
  createdAt: number;
}>;
export type PlatformSessionItem = PlatformNamedItem & Readonly<{
  status: "ready" | "running" | "paused" | "completed" | "failed" | "closed" | "expired";
  expiresAt: number;
}>;
export type PlatformS3StoreItem = PlatformNamedItem & Readonly<{
  backend: "local" | "s3";
  quotaBytes: number;
  usedBytes: number;
}>;

export type PlatformMcpTool = Readonly<{
  name: string;
  description: string;
  action: string;
  readOnly: boolean;
}>;

export type PlatformOperationResponse = Readonly<{
  [key: string]: PlatformJsonValue | PlatformOperationItem[] | undefined;
}>;

type NamedInput = Readonly<{ name: string }>;
type IdInput = Readonly<{ id: string }>;
type ServiceInput = Readonly<{ serviceId: string }>;
type ListInput = Readonly<Record<never, never>>;
type JsonInput = Readonly<Record<string, PlatformJsonValue>>;

type ListResponse<Key extends string> = Readonly<{
  [key in Key]: PlatformOperationItem[];
}>;
type TypedListResponse<Key extends string, Item> = Readonly<{
  [key in Key]: Item[];
}>;
type EventsResponse = Readonly<{ events: PlatformOperationItem[] }>;
export type PlatformAnalyticsPoint = Readonly<{
  pipelineId: string;
  bucketAt: number;
  count: number;
}>;
export type PlatformVectorMatch = Readonly<{
  key: string;
  namespace: string;
  metadata: PlatformJsonValue;
  score: number;
  updatedAt: number;
}>;
export type PlatformFlagHistoryEntry = Readonly<{
  version: number;
  enabled: boolean;
  rolloutPercent: number;
  targets: readonly string[];
  createdAt: number;
}>;
type PointsResponse = Readonly<{ points: PlatformAnalyticsPoint[] }>;
type MatchesResponse = Readonly<{ matches: PlatformVectorMatch[] }>;
type PresignedResponse = Readonly<{ method: string; url?: string; urlPath?: string; expiresAt: number }>;
type ItemResponse = PlatformOperationItem;
type EmptyResponse = Readonly<Record<never, never>>;
type Action<Input, Output = PlatformOperationResponse> = Readonly<{
  input: Input;
  output: Output;
}>;

type ListAction<Key extends string, Input = ListInput> = Action<
  Input,
  ListResponse<Key>
>;
type BareListAction<Input = ListInput> = Action<
  Input,
  readonly PlatformOperationItem[]
>;
type LegacyListResponse<Key extends string, Item> =
  | readonly Item[]
  | Readonly<{ [key in Key]: readonly Item[] }>;

/** The dashboard accepts exactly the public SDK's platform domains. */
export type PlatformDomain = SdkPlatformDomain;

/**
 * Inputs model the dashboard forms.  A few operations accept user-authored
 * JSON, whose values retain their JSON shape at the UI boundary.
 */
export type PlatformOperationMap = {
  groups: {
    list: Action<ListInput, TypedListResponse<"groups", PlatformGroupItem>>;
    create: Action<NamedInput & { expiresAt: number | null }, PlatformGroupItem>;
    delete: Action<IdInput, EmptyResponse>;
  };
  grants: {
    list: Action<ListInput, TypedListResponse<"capabilities", PlatformGrantItem>>;
    issue: Action<
      Readonly<{ audience: string; operations: readonly string[]; expiresAt: number }>,
      PlatformGrantItem
    >;
    revoke: Action<IdInput, EmptyResponse>;
  };
  databases: {
    list: BareListAction;
    create: Action<NamedInput & { engine?: string }, ItemResponse>;
    insert: Action<Readonly<{ resourceId: string; id: string; kind: string; value: PlatformJsonValue; expectedRevision: number }>, ItemResponse>;
  };
  documents: {
    list: BareListAction;
    create: Action<NamedInput, ItemResponse>;
    put: Action<Readonly<{ resourceId: string; key: string; value: PlatformJsonValue; expectedRevision: number }>, ItemResponse>;
  };
  buckets: {
    list: BareListAction;
    create: Action<NamedInput, ItemResponse>;
    put: Action<Readonly<{ resourceId: string; key: string; base64: string; contentType: string; expectedRevision: number }>, ItemResponse>;
  };
  sites: {
    list: BareListAction;
    create: Action<NamedInput, ItemResponse>;
    publish: Action<Readonly<{ resourceId: string; expectedRevision: number; files: Readonly<Record<string, string>> }>, ItemResponse>;
  };
  snapshots: {
    list: BareListAction;
    create: Action<Readonly<{ ttlMs: number }>, ItemResponse>;
    restore: Action<Readonly<{ snapshotId: string; targetGroupId: string }>, ItemResponse>;
  };
  queues: {
    list: Action<ListInput, LegacyListResponse<"queues", PlatformQueueListItem>>;
    create: Action<NamedInput, PlatformQueueItem>;
    send: Action<Readonly<{ queueId: string; body: PlatformJsonValue }>, ItemResponse>;
    receive: Action<Readonly<{ queueId: string; limit?: number }>, readonly PlatformOperationItem[]>;
    configureConsumer: Action<Readonly<{ queueId: string; minConcurrency: number; maxConcurrency: number; targetBacklogPerConsumer: number; maxOldestAgeSeconds: number; cooldownSeconds?: number }>, ItemResponse>;
    consumerStatus: Action<Readonly<{ queueId: string }>, ItemResponse>;
    removeConsumer: Action<Readonly<{ queueId: string }>, ItemResponse>;
    ack: Action<Readonly<{ queueId: string; messageId: string; leaseToken: string }>, ItemResponse>;
    nack: Action<Readonly<{ queueId: string; messageId: string; leaseToken: string }>, ItemResponse>;
  };
  cron: {
    list: Action<ListInput, LegacyListResponse<"cron", PlatformNamedItem>>;
    create: Action<Readonly<{ name: string; queueId: string; expression: string; timezone?: string; body?: PlatformJsonValue }>, PlatformCronItem>;
  };
  mail: { list: BareListAction; create: Action<NamedInput & Readonly<{ allowedFrom: readonly string[]; inboundToken: string }>, ItemResponse> };
  actors: { list: BareListAction; call: Action<Readonly<{ name: string; key: string; state: PlatformJsonValue }>, ItemResponse> };
  workflows: { list: BareListAction; start: Action<Readonly<{ name: string; input: PlatformJsonValue; steps: readonly PlatformJsonValue[] }>, ItemResponse> };
  templates: { list: BareListAction; create: Action<NamedInput & Readonly<{ payload: PlatformJsonValue }>, ItemResponse> };
  policies: {
    list: BareListAction;
    upsert: Action<Readonly<{
      resourceId: string;
      intervalMinutes: number;
      retainCount: number;
      offsiteCopy: boolean;
      enabled?: boolean;
    }>, ItemResponse>;
  };
  pitr: {
    list: Action<ListInput, Readonly<{ baselines: PlatformOperationItem[]; restores: PlatformOperationItem[] }>>;
    "create-baseline": Action<Readonly<{ resourceId: string }>, ItemResponse>;
    restore: Action<Readonly<{ baselineId: string; targetTime: string; environmentName: string }>, ItemResponse>;
  };
  alerts: { list: BareListAction };
  workers: {
    list: BareListAction;
    create: Action<Readonly<{ name: string; trusted: true; language: "javascript" | "typescript"; code: string; expiresInSeconds: number }>, ItemResponse>;
    stop: Action<Readonly<{ workerId: string }>, ItemResponse>;
    run: Action<Readonly<{ workerId: string; input: PlatformJsonValue; idempotencyKey: string }>, ItemResponse>;
  };
  sessions: {
    list: Action<ListInput, LegacyListResponse<"sessions", PlatformSessionItem>>;
    create: Action<Readonly<{ name: string; workerId?: string }>, PlatformSessionItem>;
    start: Action<Readonly<{ sessionId: string }>, PlatformSessionItem>;
    pause: Action<Readonly<{ sessionId: string }>, PlatformSessionItem>;
    resume: Action<Readonly<{ sessionId: string }>, PlatformSessionItem>;
    close: Action<Readonly<{ sessionId: string }>, PlatformSessionItem>;
    preview: Action<Readonly<{ sessionId: string; html?: string; paths?: readonly string[] }>, ItemResponse>;
    publishDynamic: Action<Readonly<{ sessionId: string; timeoutMs: number; maxConcurrent: number }>, ItemResponse>;
    files: Action<Readonly<{ sessionId: string; fileAction: "write"; path: string; content: string; expectedRevision: number }>, ItemResponse>;
    sandbox: Action<Readonly<{ sessionId: string; command: readonly string[]; artifacts?: readonly string[]; timeoutMs: number }>, ItemResponse>;
  };
  functions: { list: BareListAction };
  usage: { list: Action<Readonly<{ detail?: boolean; limit?: number }>, ItemResponse> };
  bindings: {
    list: BareListAction;
    create: Action<Readonly<{ name: string; workerId: string; targetDomain: "documents" | "buckets"; targetAction: string; targetResourceId: string }>, ItemResponse>;
    revoke: Action<Readonly<{ bindingId: string }>, ItemResponse>;
    invoke: Action<Readonly<{ bindingId: string; input?: PlatformJsonValue }>, ItemResponse>;
  };
  "app-tools": {
    list: BareListAction;
    create: Action<Readonly<{
      name: string;
      workerId: string;
      targetDomain: "documents";
      targetAction: "get";
      targetResourceId: string;
      expiresAt: number;
    }>, ItemResponse>;
    revoke: Action<Readonly<{ toolId: string }>, ItemResponse>;
    invoke: Action<Readonly<{ toolId: string; input?: PlatformJsonValue }>, ItemResponse>;
  };
  scale: { list: BareListAction; configure: Action<ServiceInput & Readonly<{ replicas: number; minReplicas: number; maxReplicas: number; idleMs: number; wakeTimeoutMs: number; wakeConcurrency: number; autoscale?: { targetCpuPercent?: number; targetConcurrency?: number; cooldownMs?: number } }>, ItemResponse> };
  plugins: { list: BareListAction };
  mcp: { list: Action<ListInput, readonly PlatformMcpTool[]>; ai_propose: Action<Readonly<{ request: string }>, ItemResponse> };
  s3: {
    list: Action<ListInput, TypedListResponse<"stores", PlatformS3StoreItem>>;
    create: Action<NamedInput & JsonInput, PlatformS3StoreItem>;
    listObjects: Action<Readonly<{ storeId: string }>, ListResponse<"objects">>;
    presign: Action<Readonly<{
      storeId: string;
      key: string;
      operation: "get" | "put" | "delete";
    }>, PresignedResponse>;
  };
  access: {
    list: ListAction<"policies">;
    create: Action<ServiceInput & Readonly<{
      pathPrefix: string;
      mode: string;
      rateLimitId: string | null;
      cachePolicyId: string | null;
      sensitivePathAction: string;
      maxConcurrentRequests: number | null;
    }>, ItemResponse>;
    update: Action<ServiceInput & IdInput & JsonInput, ItemResponse>;
    delete: Action<ServiceInput & IdInput, EmptyResponse>;
    issue: Action<IdInput, ItemResponse>;
  };
  "rate-limits": { list: ListAction<"policies">; create: Action<NamedInput & ServiceInput & JsonInput, ItemResponse>; delete: Action<ServiceInput & IdInput, EmptyResponse> };
  "http-cache": { list: ListAction<"policies">; create: Action<NamedInput & ServiceInput & JsonInput, ItemResponse>; delete: Action<ServiceInput & IdInput, EmptyResponse>; purge: Action<ServiceInput & IdInput, EmptyResponse> };
  streams: {
    list: ListAction<"streams">;
    create: Action<NamedInput & JsonInput, ItemResponse>;
    publish: Action<Readonly<{ streamId: string; sourceId?: string; body: PlatformJsonValue }>, ItemResponse>;
    subscribe: Action<Readonly<{ streamId: string; name: string }>, ItemResponse>;
    consume: Action<Readonly<{ streamId: string; subscriberId: string; limit: number }>, EventsResponse>;
    replay: Action<Readonly<{ streamId: string; subscriberId: string; fromSequence: number }>, ItemResponse>;
    ack: Action<Readonly<{ streamId: string; subscriberId: string; sequence: number }>, ItemResponse>;
  };
  pipelines: { list: ListAction<"pipelines">; create: Action<NamedInput & JsonInput, ItemResponse>; run: Action<Readonly<{ pipelineId: string; limit: number }>, ItemResponse> };
  analytics: { list: ListAction<"items">; query: Action<JsonInput, PointsResponse> };
  secrets: { list: BareListAction; create: Action<NamedInput & JsonInput, ItemResponse>; revoke: Action<Readonly<{ secretId: string }>, EmptyResponse>; rotate: Action<Readonly<{ secretId: string; value: string; expiresInSeconds: number }>, ItemResponse> };
  flags: {
    list: BareListAction;
    create: Action<NamedInput & JsonInput, ItemResponse>;
    update: Action<Readonly<{ flagId: string }> & JsonInput, ItemResponse>;
    history: Action<Readonly<{ flagId: string }>, readonly PlatformFlagHistoryEntry[]>;
    remove: Action<Readonly<{ flagId: string }>, EmptyResponse>;
  };
  "ai-gateway": { list: ListAction<"bindings">; setModel: Action<Readonly<{ bindingId: string; model: string }>, ItemResponse>; usage: Action<Readonly<{ bindingId: string }>, ItemResponse>; configure: Action<NamedInput & JsonInput, ItemResponse> };
  vectors: { list: ListAction<"indexes">; create: Action<NamedInput & JsonInput, ItemResponse>; upsert: Action<Readonly<{ indexId: string; namespace: string; vectors: readonly PlatformJsonValue[] }>, ItemResponse>; query: Action<Readonly<{ indexId: string; namespace: string; values: readonly number[]; filter: PlatformJsonValue; topK: number }>, MatchesResponse> };
  images: {
    transform: Action<Readonly<{
      storeId: string;
      sourceKey: string;
      resultKey: string;
      width: number;
      height: number;
      format: "png" | "jpeg" | "webp" | "avif";
      fit: "inside" | "cover" | "contain";
    }>, ItemResponse>;
  };
  browser: {
    capture: Action<Readonly<{
      storeId: string;
      sourceKey?: string;
      resultKey?: string;
      url: string;
      width: number;
      height: number;
      format: "png" | "jpeg" | "webp";
    }>, ItemResponse>;
    pdf: Action<Readonly<{
      storeId: string;
      sourceKey?: string;
      resultKey?: string;
      url: string;
      width: number;
      height: number;
      format: "pdf";
    }>, ItemResponse>;
  };
};

type Assert<Condition extends true> = Condition;
type _OperationsCoverEveryPublicSdkDomain = Assert<
  PlatformOperationMap extends Record<PlatformDomain, unknown> ? true : false
>;
type _OperationsHaveNoNonSdkDomain = Assert<
  keyof PlatformOperationMap extends PlatformDomain ? true : false
>;

export type PlatformAction<Domain extends PlatformDomain> =
  keyof PlatformOperationMap[Domain] & string;
export type PlatformListDomain = {
  [Domain in PlatformDomain]: "list" extends PlatformAction<Domain>
    ? Domain
    : never;
}[PlatformDomain];
export type PlatformOperationInput<
  Domain extends PlatformDomain,
  Name extends PlatformAction<Domain>,
> = PlatformOperationMap[Domain][Name] extends Action<infer Input, unknown>
  ? Input
  : never;
export type PlatformOperationOutput<
  Domain extends PlatformDomain,
  Name extends PlatformAction<Domain>,
> = PlatformOperationMap[Domain][Name] extends Action<unknown, infer Output>
  ? Output
  : never;
/** Response property names used when a tab stores the result of `list`. */
export type PlatformListKey<Domain extends PlatformListDomain> =
  PlatformOperationOutput<Domain, "list"> extends readonly unknown[]
    ? null
    : Extract<keyof PlatformOperationOutput<Domain, "list">, string>;
export type PlatformOperationResult<
  Domain extends PlatformDomain,
  Name extends PlatformAction<Domain>,
> = PlatformOperationOutput<Domain, Name> | PlatformApprovalRequired;

export type PlatformInvoke = <
  Domain extends PlatformDomain,
  Name extends PlatformAction<Domain>,
>(
  domain: Domain,
  action: Name,
  input: PlatformOperationInput<Domain, Name>,
  includeGroup?: boolean,
) => Promise<PlatformOperationOutput<Domain, Name>>;

export function isPlatformApprovalRequired(
  result: unknown,
): result is PlatformApprovalRequired {
  if (!record(result) || result.approvalRequired !== true || !record(result.approval)) {
    return false;
  }
  return typeof result.approval.id === "string" &&
    typeof result.approval.specHash === "string" &&
    typeof result.approval.expiresAt === "number";
}

const bareListDomains = new Set<PlatformListDomain>([
  "databases", "documents", "buckets", "sites", "snapshots", "queues",
  "cron", "mail", "actors", "workflows", "templates", "policies",
  "alerts", "workers", "sessions", "functions", "bindings", "app-tools",
  "scale", "plugins", "mcp", "secrets", "flags",
]);

/**
 * Older gateway deployments wrapped otherwise-bare resource lists.  Keep
 * accepting those responses while the server's current bare-array form is
 * preferred.  The key is domain-specific so an unrelated envelope cannot be
 * silently displayed in the wrong drawer.
 */
const bareListEnvelopeKey: Partial<Record<PlatformListDomain, string>> = {
  databases: "databases", documents: "documents", buckets: "buckets",
  sites: "sites", snapshots: "snapshots", queues: "queues", cron: "cron",
  mail: "mail", actors: "actors", workflows: "workflows", templates: "templates",
  policies: "policies", alerts: "alerts", workers: "workers", sessions: "sessions",
  functions: "functions", bindings: "bindings", "app-tools": "app-tools",
  scale: "scale", plugins: "plugins", mcp: "tools", secrets: "secrets", flags: "flags",
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function item(value: unknown): value is PlatformOperationItem {
  return record(value) && typeof value.id === "string";
}

function namedItem(value: unknown): value is PlatformNamedItem {
  return item(value) && typeof value.name === "string";
}

function queueItem(value: unknown): value is PlatformQueueItem {
  return namedItem(value) && typeof value.createdAt === "number";
}

function queueListItem(value: unknown): value is PlatformQueueListItem {
  return namedItem(value) && (value.createdAt === undefined || typeof value.createdAt === "number");
}

function cronItem(value: unknown): value is PlatformCronItem {
  return record(value) && typeof value.expression === "string" &&
    typeof value.timezone === "string" && typeof value.createdAt === "number" && namedItem(value);
}

function sessionItem(value: unknown): value is PlatformSessionItem {
  return namedItem(value) && typeof value.expiresAt === "number" &&
    (value.status === "ready" || value.status === "running" ||
      value.status === "paused" || value.status === "completed" ||
      value.status === "failed" || value.status === "closed" ||
      value.status === "expired");
}

function groupItem(value: unknown): value is PlatformGroupItem {
  return namedItem(value) && (typeof value.expiresAt === "number" || value.expiresAt === null);
}

function grantItem(value: unknown): value is PlatformGrantItem {
  return item(value) && typeof value.expiresAt === "number";
}

function storeItem(value: unknown): value is PlatformS3StoreItem {
  return namedItem(value) && (value.backend === "local" || value.backend === "s3") &&
    typeof value.quotaBytes === "number" && typeof value.usedBytes === "number";
}

function itemList(value: unknown, label: string): asserts value is PlatformOperationItem[] {
  if (!Array.isArray(value) || !value.every(item)) {
    throw new Error(`Platform operation returned an invalid ${label} list`);
  }
}

function typedList<Item>(
  value: unknown,
  label: string,
  guard: (entry: unknown) => entry is Item,
): asserts value is Item[] {
  if (!Array.isArray(value) || !value.every(guard)) {
    throw new Error(`Platform operation returned an invalid ${label} list`);
  }
}

function bareListValue(domain: PlatformListDomain, value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!record(value)) return null;
  const key = bareListEnvelopeKey[domain];
  const entries = key === undefined ? undefined : value[key];
  return Array.isArray(entries) ? entries : null;
}

function listField(value: Record<string, unknown>, key: string, label: string): void {
  itemList(value[key], label);
}

function analyticsPoint(value: unknown): value is PlatformAnalyticsPoint {
  return record(value) && typeof value.pipelineId === "string" &&
    typeof value.bucketAt === "number" && typeof value.count === "number";
}

function vectorMatch(value: unknown): value is PlatformVectorMatch {
  return record(value) && typeof value.key === "string" &&
    typeof value.namespace === "string" && typeof value.score === "number" &&
    typeof value.updatedAt === "number" && "metadata" in value;
}

function flagHistoryEntry(value: unknown): value is PlatformFlagHistoryEntry {
  return record(value) && typeof value.version === "number" &&
    typeof value.enabled === "boolean" && typeof value.rolloutPercent === "number" &&
    typeof value.createdAt === "number" && Array.isArray(value.targets) &&
    value.targets.every((target) => typeof target === "string");
}

const listEnvelopeKey: Partial<Record<PlatformListDomain, string>> = {
  groups: "groups", grants: "capabilities", s3: "stores", access: "policies",
  "rate-limits": "policies", "http-cache": "policies", streams: "streams",
  pipelines: "pipelines", "ai-gateway": "bindings", vectors: "indexes",
};

/**
 * Produces the display rows used by the drawer from an already-validated
 * `list` result.  The API uses both bare lists and named envelopes.  Keeping
 * that normalization next to the contract prevents a tab from guessing at
 * response property names.
 */
export function platformOperationList<Domain extends PlatformListDomain>(
  domain: Domain,
  value: PlatformOperationOutput<Domain, "list">,
): PlatformItem[] {
  if (bareListDomains.has(domain)) {
    return (bareListValue(domain, value) ?? []).filter(item);
  }
  if (!record(value)) return [];
  // These tabs need the grouped envelope, not a flattened display list.
  if (domain === "grants" || domain === "pitr") return [value as PlatformItem];
  if (domain === "usage") return [value as PlatformItem];
  const key = listEnvelopeKey[domain];
  return key && Array.isArray(value[key]) ? value[key].filter(item) : [];
}

/**
 * Validates an untrusted HTTP success body before it enters a typed UI call.
 * Approval responses are intentionally handled separately because the dialog
 * resolves the original invocation after confirmation.
 */
export function platformOperationOutput<
  Domain extends PlatformDomain,
  Name extends PlatformAction<Domain>,
>(
  domain: Domain,
  action: Name,
  value: unknown,
): PlatformOperationOutput<Domain, Name> {
  if (record(value) && value.approvalRequired === true) {
    if (isPlatformApprovalRequired(value)) {
      throw new Error("Approval responses must be handled before parsing an operation result");
    }
    throw new Error("Platform operation returned an invalid approval response");
  }
  if (action === "list" && bareListDomains.has(domain as PlatformListDomain)) {
    const entries = bareListValue(domain as PlatformListDomain, value);
    if (domain === "mcp") {
      if (!entries || !entries.every((entry) => record(entry) && typeof entry.name === "string")) {
        throw new Error("Platform operation returned an invalid MCP tool list");
      }
    } else if (domain === "queues") {
      typedList(entries, "queue", queueListItem);
    } else if (domain === "sessions") {
      typedList(entries, "session", sessionItem);
    } else {
      itemList(entries, String(domain));
    }
    return value as PlatformOperationOutput<Domain, Name>;
  }
  if (action === "list") {
    if (!record(value)) {
      throw new Error(`Platform operation returned an invalid ${domain} list response`);
    }
    const key = listEnvelopeKey[domain as PlatformListDomain];
    if (domain === "groups") typedList(value.groups, "group", groupItem);
    else if (domain === "grants") typedList(value.capabilities, "grant", grantItem);
    else if (domain === "s3") typedList(value.stores, "S3 store", storeItem);
    else if (key) listField(value, key, `${domain}.${key}`);
    else if (domain === "pitr") {
      listField(value, "baselines", "PITR baseline");
      listField(value, "restores", "PITR restore");
    } else if (domain === "usage") {
      if (!Array.isArray(value.recentRuns) || !record(value.measurements)) {
        throw new Error("Platform operation returned an invalid usage report");
      }
    }
    return value as PlatformOperationOutput<Domain, Name>;
  }
  if (domain === "queues" && action === "receive") {
    itemList(value, `${domain}.${action}`);
    return value as PlatformOperationOutput<Domain, Name>;
  }
  if (domain === "flags" && action === "history") {
    if (!Array.isArray(value) || !value.every(flagHistoryEntry)) {
      throw new Error("Platform operation returned an invalid flag history");
    }
    return value as PlatformOperationOutput<Domain, Name>;
  }
  if (!record(value)) {
    throw new Error(`Platform operation returned an invalid ${domain}.${action} response`);
  }
  if (domain === "groups" && action === "create" && !groupItem(value)) {
    throw new Error("Platform operation returned an invalid group");
  }
  if (domain === "grants" && action === "issue" && !grantItem(value)) {
    throw new Error("Platform operation returned an invalid capability");
  }
  if (domain === "queues" && action === "create" && !queueItem(value)) {
    throw new Error("Platform operation returned an invalid queue");
  }
  if (domain === "cron" && action === "create" && !cronItem(value)) {
    throw new Error("Platform operation returned an invalid cron");
  }
  if (domain === "sessions" &&
    (action === "create" || action === "start" || action === "pause" || action === "resume" || action === "close") &&
    !sessionItem(value)) {
    throw new Error("Platform operation returned an invalid session");
  }
  if (domain === "s3" && action === "create" && !storeItem(value)) {
    throw new Error("Platform operation returned an invalid S3 store");
  }
  if (domain === "streams" && action === "consume") listField(value, "events", "stream events");
  if (domain === "streams" && action === "subscribe" && typeof value.id !== "string") {
    throw new Error("Platform operation returned an invalid subscriber");
  }
  if (domain === "analytics" && action === "query") {
    if (!Array.isArray(value.points) || !value.points.every(analyticsPoint)) {
      throw new Error("Platform operation returned invalid analytics points");
    }
  }
  if (domain === "vectors" && action === "query") {
    if (!Array.isArray(value.matches) || !value.matches.every(vectorMatch)) {
      throw new Error("Platform operation returned invalid vector matches");
    }
  }
  if (domain === "s3" && action === "presign") {
    const hasUrl = typeof value.url === "string" || typeof value.urlPath === "string";
    if (typeof value.method !== "string" || typeof value.expiresAt !== "number" || !hasUrl) {
      throw new Error("Platform operation returned an invalid presigned URL");
    }
  }
  return value as PlatformOperationOutput<Domain, Name>;
}
