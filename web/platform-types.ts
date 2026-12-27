import type { ProjectState } from "@knotplane/core";
import type { ResourceSummary } from "../src/control/resources.ts";
import type { EnvironmentSummary, ServiceSummary } from "../src/control/types.ts";

/**
 * HTTP payloads used by the operations drawer.  The control API has a large
 * number of resource-specific operations, so the dashboard keeps the common
 * envelope here and models every value that crosses the UI boundary as JSON.
 *
 * `unknown` is deliberately retained at the outer HTTP boundary. Operation
 * responses are validated by `platformOperationOutput` before the dashboard
 * receives them, so newly added server fields do not silently acquire an
 * unchecked type inside a React component.
 */
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };
export type PlatformInput = Record<string, unknown>;

export type PlatformApproval = {
  id: string;
  specHash: string;
  expiresAt: number;
};

export type PlatformItem = {
  id?: string;
  name?: string;
  status?: string;
  state?: string;
  kind?: string;
  type?: string;
  projectId?: string;
  environmentId?: string;
  groupId?: string;
  serviceId?: string;
  service_id?: string;
  workerId?: string;
  sessionId?: string;
  queueId?: string;
  bindingId?: string;
  storeId?: string;
  resourceId?: string;
  snapshotId?: string;
  baselineId?: string;
  toolId?: string;
  path_prefix?: string;
  mode?: string;
  desired?: string;
  target?: string;
  targetDomain?: string;
  targetAction?: string;
  targetResourceId?: string;
  url?: string;
  urlPath?: string;
  token?: string;
  email?: string;
  displayName?: string;
  role?: string;
  domain?: string;
  backend?: string;
  region?: string;
  key?: string;
  key_kind?: string;
  contentType?: string;
  checksum?: string;
  error?: string;
  reason?: string;
  action?: string;
  method?: string;
  operationId?: string;
  audience?: string;
  expiresAt?: number | null;
  createdAt?: number;
  completedAt?: number | null;
  closedAt?: number | null;
  revision?: number;
  sequence?: number;
  nextSequence?: number;
  size?: number;
  bytes?: number;
  usedBytes?: number;
  quotaBytes?: number;
  count?: number;
  ready?: number;
  leased?: number;
  currentConcurrency?: number;
  availableDeliverySlots?: number;
  score?: number;
  attempts?: number;
  runs?: number;
  succeeded?: number;
  failed?: number;
  durationMs?: number;
  storedBytes?: number;
  startedAt?: number;
  aggregation?: string;
  limit_count?: number;
  window_seconds?: number;
  ttl_seconds?: number;
  epoch?: number;
  reads?: number;
  rolloutPercent?: number;
  version?: number;
  offset?: number;
  sink?: PlatformItem;
  sink_domain?: string;
  bucketAt?: number;
  pipelineId?: string;
  actualMicroUsd?: number;
  model?: string;
  usedVectors?: number;
  maxVectors?: number;
  max_concurrent_requests?: number | null;
  rate_limit_id?: string | null;
  cache_policy_id?: string | null;
  sensitive_path_action?: string;
  versioning?: boolean;
  protected?: boolean;
  published?: boolean;
  enabled?: boolean;
  readOnly?: boolean;
  verified?: boolean;
  available?: boolean;
  removed?: boolean;
  domains?: string[];
  volumes?: Array<{ name: string; mountPath?: string; readOnly?: boolean }>;
  operations?: string[];
  artifacts?: string[];
  leaseToken?: string;
  body?: JsonValue;
  value?: JsonValue;
  output?: PlatformItem;
  input?: JsonValue;
  metadata?: JsonObject;
  capabilities?: PlatformItem[];
  members?: PlatformItem[];
  invitations?: PlatformItem[];
  groups?: PlatformItem[];
  stores?: PlatformItem[];
  databases?: PlatformItem[];
  documents?: PlatformItem[];
  buckets?: PlatformItem[];
  sites?: PlatformItem[];
  snapshots?: PlatformItem[];
  queues?: PlatformItem[];
  cron?: PlatformItem[];
  mail?: PlatformItem[];
  actors?: PlatformItem[];
  workflows?: PlatformItem[];
  templates?: PlatformItem[];
  plugins?: PlatformItem[];
  workers?: PlatformItem[];
  sessions?: PlatformItem[];
  usage?: PlatformItem[];
  scale?: PlatformItem[];
  streams?: PlatformItem[];
  pipelines?: PlatformItem[];
  flags?: PlatformItem[];
  secrets?: PlatformItem[];
  objects?: PlatformItem[];
  items?: PlatformItem[];
  policies?: PlatformItem[];
  bindings?: PlatformItem[];
  indexes?: PlatformItem[];
  events?: PlatformItem[];
  points?: PlatformItem[];
  matches?: PlatformItem[];
  recentRuns?: PlatformItem[];
  measurements?: Record<string, PlatformItem>;
  baselines?: PlatformItem[];
  restores?: PlatformItem[];
  resources?: PlatformItem[];
  services?: PlatformItem[];
  environments?: PlatformItem[];
  projects?: PlatformItem[];
  approvalRequired?: boolean;
  approval?: PlatformApproval;
  exported?: number;
  sitesUrl?: string;
};

/**
 * The redacted `/state` response intentionally exposes only dashboard-safe
 * fields, but every shared field stays tied to the public SDK contract.
 */
type SdkProject = ProjectState["projects"][number];
type SdkEnvironment = ProjectState["environments"][number];
type SdkResource = ProjectState["resources"][number];
type SdkService = ProjectState["services"][number];

export type DashboardProject = Pick<SdkProject, "id" | "name">;
export type DashboardEnvironment = Pick<
  SdkEnvironment,
  "id" | "projectId" | "name" | "protected" | "preview" | "sourceEnvironmentId" | "expiresAt" | "closedAt"
>;
export type DashboardResource = Pick<
  SdkResource,
  "id" | "environmentId" | "name" | "type" | "pool" | "state" | "lastError"
>;
export type DashboardService = Pick<
  SdkService,
  "id" | "environmentId" | "name" | "kind" | "desired" | "state" | "volumes" | "lastError"
> & Pick<ServiceSummary, "domains">;
export type PlatformState = Pick<ProjectState, "agentOnline"> & {
  sitesUrl: string;
  projects: DashboardProject[];
  environments: DashboardEnvironment[];
  resources: DashboardResource[];
  services: DashboardService[];
};

type ControlDashboardEnvironment = Pick<
  EnvironmentSummary,
  "id" | "projectId" | "name" | "protected" | "preview" | "sourceEnvironmentId" | "expiresAt" | "closedAt"
>;
type ControlDashboardResource = Pick<
  ResourceSummary,
  "id" | "environmentId" | "name" | "type" | "pool" | "state" | "lastError"
>;
type ControlDashboardService = Pick<
  ServiceSummary,
  "id" | "environmentId" | "name" | "kind" | "desired" | "state" | "volumes" | "lastError" | "domains"
>;
type Assert<Condition extends true> = Condition;
type _ControlEnvironmentConformsToPublicSdk = Assert<
  ControlDashboardEnvironment extends DashboardEnvironment ? true : false
>;
type _ControlResourceConformsToPublicSdk = Assert<
  ControlDashboardResource extends DashboardResource ? true : false
>;
type _ControlServiceConformsToPublicSdk = Assert<
  ControlDashboardService extends DashboardService ? true : false
>;

function objectValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown, field: string): string {
  if (typeof value !== "string" || !value) throw new Error(`${field} の応答が不正です`);
  return value;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Validates `/state` before its data enters React state. */
export function platformState(value: unknown): PlatformState {
  if (!objectValue(value)) throw new Error("状態の応答が不正です");
  const response = value;
  const records = (field: string) => {
    const items = response[field];
    if (!Array.isArray(items)) throw new Error(`${field} の応答が不正です`);
    return items.map((item) => {
      if (!objectValue(item)) throw new Error(`${field} の項目が不正です`);
      return item;
    });
  };
  return {
    agentOnline: response.agentOnline === true,
    sitesUrl: typeof response.sitesUrl === "string" ? response.sitesUrl : "",
    projects: records("projects").map((item) => ({
      id: stringValue(item.id, "projects.id"),
      name: stringValue(item.name, "projects.name"),
    })),
    environments: records("environments").map((item) => ({
      id: stringValue(item.id, "environments.id"),
      projectId: stringValue(item.projectId, "environments.projectId"),
      name: stringValue(item.name, "environments.name"),
      protected: item.protected === true,
      preview: item.preview === true,
      sourceEnvironmentId: typeof item.sourceEnvironmentId === "string" ? item.sourceEnvironmentId : null,
      expiresAt: optionalNumber(item.expiresAt),
      closedAt: optionalNumber(item.closedAt),
    })),
    resources: records("resources").map((item) => ({
      id: stringValue(item.id, "resources.id"),
      environmentId: stringValue(item.environmentId, "resources.environmentId"),
      name: stringValue(item.name, "resources.name"),
      type: resourceType(item.type),
      ...(item.pool === "pgbouncer" ? { pool: "pgbouncer" } : {}),
      state: resourceState(item.state),
      lastError: typeof item.lastError === "string" ? item.lastError : null,
    })),
    services: records("services").map((item) => ({
      id: stringValue(item.id, "services.id"),
      environmentId: stringValue(item.environmentId, "services.environmentId"),
      name: stringValue(item.name, "services.name"),
      ...(item.kind === undefined ? {} : { kind: serviceKind(item.kind) }),
      domains: stringValues(item.domains),
      desired: item.desired === "stopped" ? "stopped" : "running",
      state: serviceState(item.state),
      volumes: volumes(item.volumes),
      lastError: typeof item.lastError === "string" ? item.lastError : null,
    })),
  };
}

function resourceType(value: unknown): DashboardResource["type"] {
  if (value === "postgresql" || value === "mysql" || value === "mariadb" || value === "valkey") return value;
  throw new Error("resources.type の応答が不正です");
}

function serviceKind(value: unknown): DashboardService["kind"] {
  if (value === "web" || value === "bot" || value === "job") return value;
  throw new Error("services.kind の応答が不正です");
}

function resourceState(value: unknown): ResourceSummary["state"] {
  if (value === "pending" || value === "running" || value === "stopped" || value === "failed" || value === "unknown") return value;
  return "unknown";
}

function serviceState(value: unknown): ServiceSummary["state"] {
  if (value === "pending" || value === "running" || value === "stopped" || value === "failed" || value === "unknown") return value;
  return "unknown";
}

function volumes(value: unknown): DashboardService["volumes"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    return objectValue(item) && typeof item.name === "string" && typeof item.mountPath === "string"
      ? [{ name: item.name, mountPath: item.mountPath, ...(item.readOnly === true ? { readOnly: true } : {}) }]
      : [];
  });
}

export type PlatformItems = Record<string, PlatformItem[]>;
export type PlatformResponse = PlatformItem;
export type { PlatformInvoke } from "./platform-operations.js";
export type PlatformDone = (message?: string, error?: boolean) => Promise<void>;

export function stringValues(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

