export type DesiredState = "running" | "stopped";
export type ServiceState =
  | "pending"
  | "running"
  | "stopped"
  | "failed"
  | "unknown";
export type OperationState =
  | "blocked"
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";
export type OperationKind = "reconcile" | "restart" | "rollback";
export type ServiceKind = "web" | "bot" | "job";
/** Selects the externally reachable path for a Web service. */
export type ServiceExposure =
  | { kind: "traefik" }
  | { kind: "cloudflare" }
  | { kind: "direct"; hostPort: number; bindAddress: string };

/** One Cloudflare account and zone owned by this Knotplane host. */
export interface CloudflareNetwork {
  accountId: string;
  zoneId: string;
  zoneName: string;
  tunnelName: string;
  tunnelId: string | null;
  updatedAt: number;
}
export interface CloudflareTunnelStatus {
  state: "healthy" | "degraded" | "unknown";
  connections: number | null;
  checkedAt: number;
}
/** A named volume managed by Knotplane and scoped to one service. */
export interface ServiceVolume {
  name: string;
  mountPath: string;
  readOnly?: boolean;
}
export type RpcSchema = "string" | "number" | "boolean" | "null" | { object: Record<string, RpcSchema> } | { array: RpcSchema } | { nullable: RpcSchema };
export interface RpcMethod {
  input: RpcSchema[];
  output: RpcSchema;
  timeoutMs?: number;
  maxConcurrent?: number;
  mutation?: boolean;
  idempotency?: "required";
  routing?: Array<"shard" | "route" | "broadcast">;
}
export interface RpcContract {
  port: number;
  versions: Record<string, Record<string, RpcMethod>>;
}
export interface RpcBinding {
  service: string;
  version: string;
  methods: string[];
}
export type ServiceSource =
  | { kind: "image"; image: string }
  | { kind: "git"; url: string; ref?: string; subdirectory?: string };
export interface ServiceSpec {
  source: ServiceSource;
  kind: ServiceKind;
  port?: number;
  domains: string[];
  /** Undefined preserves the historical domain-based Traefik behaviour. */
  exposure?: ServiceExposure;
  variables: Record<string, string>;
  bindings: Record<string, string>;
  /** Optional environment-local HTTP URLs injected into this service's runtime. */
  links?: Record<string, string>;
  /** Optional argv executed once for a new revision before it can receive traffic. */
  preDeploy?: string[];
  /** Required argv for a one-shot Job. The Agent preserves its terminal logs. */
  command?: string[];
  rpc?: RpcContract;
  rpcBindings?: Record<string, RpcBinding>;
  volumes?: ServiceVolume[];
  limits: { cpu?: number; memoryMB?: number; pids?: number };
}

export interface ControlOptions {
  dataDir: string;
  agentSocket: string;
  sessionTtlMs?: number;
  agentTimeoutMs?: number;
}

export interface ServiceSummary {
  id: string;
  environmentId: string;
  name: string;
  image: string;
  desired: DesiredState;
  state: ServiceState;
  containerId: string | null;
  lastError: string | null;
  operationId: string | null;
  revisionId: string;
  kind: ServiceKind;
  port?: number;
  domains: string[];
  exposure?: ServiceExposure;
  git: { url: string; ref?: string; subdirectory?: string } | null;
  bindings: Record<string, string>;
  links: Record<string, string>;
  preDeploy?: string[];
  command?: string[];
  rpc?: RpcContract;
  rpcBindings: Record<string, RpcBinding>;
  volumes: ServiceVolume[];
  limits: { cpu?: number; memoryMB?: number; pids?: number };
  variableNames: string[];
}

export interface EnvironmentSummary {
  id: string;
  projectId: string;
  name: string;
  protected: boolean;
  preview: boolean;
  sourceEnvironmentId: string | null;
  expiresAt: number | null;
  closedAt: number | null;
}
