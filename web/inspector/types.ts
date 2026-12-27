export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export interface Resource {
  id: string;
  environmentId: string;
  name: string;
  type: string;
  state: string;
}

export interface RpcMethod {
  input?: Json[];
  output?: Json;
  timeoutMs?: number;
  maxConcurrent?: number;
  mutation?: boolean;
  idempotency?: "required";
  routing?: string[];
}

export interface RpcConfig {
  port?: number;
  versions?: Record<string, Record<string, RpcMethod>>;
}

export interface RpcBinding {
  service: string;
  version: string;
  methods: string[];
}

export interface GitSource {
  url: string;
  ref?: string;
  subdirectory?: string;
}

export interface ServiceVolume {
  name: string;
  mountPath: string;
  readOnly?: boolean;
}

export type ServiceExposure =
  | { kind: "traefik" }
  | { kind: "cloudflare" }
  | { kind: "direct"; hostPort: number; bindAddress?: string };

export interface Service {
  id: string;
  environmentId: string;
  name: string;
  kind: string;
  state: string;
  desired?: string;
  image?: string;
  port?: number;
  domains?: string[];
  exposure?: ServiceExposure;
  bindings?: Record<string, string>;
  links?: Record<string, string>;
  rpcBindings?: Record<string, RpcBinding>;
  rpc?: RpcConfig;
  git?: GitSource;
  limits?: { cpu?: number; memoryMB?: number };
  variableNames?: string[];
  preDeploy?: string[];
  command?: string[];
  volumes?: ServiceVolume[];
}

export interface Environment {
  id: string;
  projectId: string;
  name: string;
  protected?: boolean;
  preview?: boolean;
  sourceEnvironmentId?: string;
}

export interface Backup {
  id: string;
  resourceId?: string;
  targetResourceId?: string;
  targetEnvironmentId?: string;
  targetEnvironmentName?: string;
  backupId?: string;
  kind: "backup" | "restore";
  status: string;
  bytes?: number;
  createdAt?: number;
  completedAt?: number;
  error?: string;
}

export interface GitConnection {
  id: string;
  serviceId: string;
  repositoryId?: number;
  branch?: string;
  watchPaths?: string[];
  autoDeploy?: boolean;
  previews?: boolean;
}

export interface DashboardState {
  services: Service[];
  resources: Resource[];
  backups?: Backup[];
  gitConnections?: GitConnection[];
  localHttpsPort?: number;
}

export interface ServiceDraft {
  bindings: Record<string, string>;
  links: Record<string, string>;
  rpcBindings: Record<string, RpcBinding>;
}
