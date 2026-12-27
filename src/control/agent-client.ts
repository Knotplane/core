import { DeployFailure, parseDeployDiagnostic } from "../shared/deploy-diagnostics.ts";
import { request } from "node:http";
import type { DesiredState, ServiceExposure, ServiceSpec } from "./types.ts";
import type { ResourceCredentials, ResourceType } from "./resources.ts";
import type { ConsoleCommandInput, ConsoleCommandResult, ConsoleTunnelInput, ConsoleTunnelResult } from "../agent/console.ts";
import type { IngressTrafficBatch } from "../shared/ingress-traffic.ts";

export interface GitHubArchiveInput { id: string; sha256: string; }

interface ReconcileInput {
  instanceId: string;
  projectId: string;
  environmentId: string;
  serviceId: string;
  revisionId: string;
  serviceName?: string;
  source: ServiceSpec["source"];
  kind: ServiceSpec["kind"];
  port?: number;
  domains: string[];
  exposure?: ServiceExposure;
  cloudflareTunnel?: { tunnelId: string; token: string };
  env: Record<string, string>;
  limits: ServiceSpec["limits"];
  preDeploy?: string[];
  command?: string[];
  volumes?: ServiceSpec["volumes"];
  publicRouteTarget?: string;
  /** A short-lived Control-owned archive. No token or remote URL reaches Agent. */
  githubArchive?: GitHubArchiveInput;
  desired: DesiredState;
}
interface RestartInput extends ReconcileInput {
  containerId: string;
}

interface ReconcileResult {
  containerId: string | null;
  state: "running" | "stopped";
  privateAlias?: boolean;
}
interface ResourceReconcileInput {
  instanceId: string;
  projectId: string;
  environmentId: string;
  resourceId: string;
  revisionId: string;
  type: ResourceType;
  name: string;
  credentials: ResourceCredentials;
  pitrEnabled?: boolean;
  poolEnabled?: boolean;
  desired: DesiredState;
}
export interface PostgresBackupInput {
  resource: ResourceReconcileInput;
  containerId: string;
  backupId: string;
  sourceResourceId: string;
  checksum?: string;
}
export interface PostgresBackupResult { bytes: number; checksum: string }

function unixRequest<T>(
  socketPath: string,
  method: string,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        socketPath,
        method,
        path,
        headers: encoded
          ? {
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(encoded)),
            }
          : undefined,
        timeout: timeoutMs,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            reject(new Error("Agent returned invalid JSON"));
            return;
          }
          if ((response.statusCode ?? 500) >= 300) {
            const message =
              typeof parsed === "object" && parsed && "error" in parsed
                ? String((parsed as { error: unknown }).error)
                : `Agent returned HTTP ${response.statusCode}`;
            const diagnostic = path === "/reconcile" && parsed && typeof parsed === "object" && "diagnostic" in parsed
              ? parseDeployDiagnostic(parsed.diagnostic)
              : undefined;
            reject(diagnostic ? new DeployFailure(message, diagnostic) : new Error(message));
            return;
          }
          resolve(parsed as T);
        });
      },
    );
    req.once("timeout", () =>
      req.destroy(new Error("Agent request timed out")),
    );
    req.once("error", reject);
    if (encoded) req.write(encoded);
    req.end();
  });
}

export class AgentClient {
  private readonly socketPath: string;
  private readonly timeoutMs: number;
  constructor(socketPath: string, timeoutMs: number) {
    this.socketPath = socketPath;
    this.timeoutMs = timeoutMs;
  }
  async healthy(): Promise<boolean> {
    try {
      await unixRequest<{ ok: boolean }>(
        this.socketPath,
        "GET",
        "/health",
        undefined,
        this.timeoutMs,
      );
      return true;
    } catch {
      return false;
    }
  }
  reconcile(input: ReconcileInput): Promise<ReconcileResult> {
    return unixRequest<ReconcileResult>(
      this.socketPath,
      "POST",
      "/reconcile",
      input,
      this.timeoutMs,
    );
  }
  restart(input: RestartInput): Promise<ReconcileResult> {
    return unixRequest<ReconcileResult>(
      this.socketPath,
      "POST",
      "/restart",
      input,
      this.timeoutMs,
    );
  }
  ensureCloudflareConnector(input: { tunnelId: string; token: string }): Promise<void> {
    return unixRequest(this.socketPath, "POST", "/cloudflare/connector", input, this.timeoutMs).then(() => undefined);
  }
  reconcileResource(input: ResourceReconcileInput): Promise<ReconcileResult> {
    return unixRequest<ReconcileResult>(
      this.socketPath,
      "POST",
      "/resources/reconcile",
      input,
      this.timeoutMs,
    );
  }
  deleteResource(input: ResourceReconcileInput): Promise<void> {
    return unixRequest<{ deleted: true }>(this.socketPath, "POST", "/resources/delete", input, this.timeoutMs).then(() => undefined);
  }
  backupPostgres(input: PostgresBackupInput): Promise<PostgresBackupResult> {
    return unixRequest<PostgresBackupResult>(
      this.socketPath,
      "POST",
      "/postgres/backup",
      input,
      this.timeoutMs,
    );
  }
  restorePostgres(input: PostgresBackupInput): Promise<PostgresBackupResult> {
    return unixRequest<PostgresBackupResult>(
      this.socketPath,
      "POST",
      "/postgres/restore",
      input,
      this.timeoutMs,
    );
  }
  deletePostgresBackup(backupId: string): Promise<void> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(backupId)) return Promise.reject(new Error("PostgreSQL backup ID is invalid"));
    return unixRequest<{ deleted: true }>(this.socketPath, "POST", "/postgres/backup/delete", { backupId }, this.timeoutMs).then(() => undefined);
  }
  platform(domain: string, action: string, input: Record<string, unknown>): Promise<unknown> {
    if (!/^[a-z][a-z0-9-]{0,62}$/.test(domain) || !/^[a-z][A-Za-z0-9-]{0,62}$/.test(action)) return Promise.reject(new Error("Platform agent route is invalid"));
    return unixRequest<unknown>(this.socketPath, "POST", "/platform/" + domain + "/" + action, input, this.timeoutMs);
  }
  logs(input: {
    instanceId: string;
    projectId: string;
    environmentId: string;
    serviceId: string;
    tail: number;
  }): Promise<{ logs: string }> {
    const query = new URLSearchParams({
      instanceId: input.instanceId,
      projectId: input.projectId,
      environmentId: input.environmentId,
      serviceId: input.serviceId,
      tail: String(input.tail),
    });
    return unixRequest<{ logs: string }>(
      this.socketPath,
      "GET",
      `/logs?${query}`,
      undefined,
      this.timeoutMs,
    );
  }
  ingressTraffic(since: number): Promise<IngressTrafficBatch> {
    if (!Number.isSafeInteger(since) || since < 0) return Promise.reject(new Error("Ingress traffic since must be a non-negative epoch timestamp"));
    return unixRequest<IngressTrafficBatch>(this.socketPath, "GET", `/ingress-traffic?since=${encodeURIComponent(String(since))}`, undefined, this.timeoutMs);
  }
  console(input: ConsoleCommandInput): Promise<ConsoleCommandResult> {
    return unixRequest<ConsoleCommandResult>(this.socketPath, "POST", "/console", input, this.timeoutMs);
  }
  tunnel(input: ConsoleTunnelInput): Promise<ConsoleTunnelResult> {
    return unixRequest<ConsoleTunnelResult>(this.socketPath, "POST", "/console/tunnel", input, this.timeoutMs);
  }
}
