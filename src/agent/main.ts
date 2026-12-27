import { DeployFailure } from "../shared/deploy-diagnostics.ts";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { UnixDockerTransport } from "./docker.ts";
import { Reconciler, validateCloudflareConnector, validateReconcileRequest, validateRestartRequest } from "./reconciler.ts";
import { ResourceReconciler, validatePostgresBackupRequest, validateResourceReconcileRequest } from "./resources.ts";
import { execute as runtimeExecute } from "./runtime.ts";
import { execute as recoveryExecute } from "./recovery.ts";
import { execute as scalingExecute } from "./scaling.ts";
import { execute as routePoliciesExecute } from "./route-policies.ts";
import { ServiceConsole, consoleTunnelPort } from "./console.ts";
import { executeMedia } from "./media.ts";
import { execute as serviceVolumeBackupsExecute } from "./service-volume-backups.ts";
import { PreviewResourceCleanup } from "./preview-resource-cleanup.ts";

const maximumBodyBytes = 64 * 1024;
const maximumPlatformBodyBytes = 2 * 1024 * 1024;

async function readJson(request: http.IncomingMessage, maximumBytes = maximumBodyBytes): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk as Buffer);
    size += buffer.length;
    if (size > maximumBytes) throw new Error("Request body exceeds configured limit");
    chunks.push(buffer);
  }
  if (size === 0) throw new Error("Request body is required");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new Error("Request body must be valid JSON");
  }
}

function respond(response: http.ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

type PlatformExecute = (domain: string, action: string, input: Record<string, unknown>) => Promise<unknown>;

export function platformExecutor(docker: UnixDockerTransport, options: { dataDirectory?: string; backupDirectory?: string } = {}): PlatformExecute {
  return async (domain, action, input) => {
    if (domain === "runtime") return runtimeExecute(docker, action, input);
    if (domain === "recovery") return recoveryExecute(docker, action, input);
    if (domain === "scaling") return scalingExecute(docker, action, input);
    if (domain === "media") return executeMedia(docker, action, input);
    if (domain === "route-policies") return routePoliciesExecute(docker, action, input);
    if (domain === "service-volume-backups") return serviceVolumeBackupsExecute(docker, action, input, options);
    throw new Error("Unsupported platform agent domain");
  };
}

export function createAgentServer(reconciler: Reconciler, resources?: ResourceReconciler, platform?: PlatformExecute, console?: ServiceConsole, previewCleanup?: PreviewResourceCleanup): http.Server {
  return http.createServer(async (request, response) => {
    try {
      const method = request.method ?? "";
      const pathname = new URL(request.url ?? "/", "http://agent.local").pathname;
      if (method === "GET" && pathname === "/health") {
        await reconciler.health();
        respond(response, 200, { ok: true });
        return;
      }
      if (method === "POST" && pathname === "/reconcile") {
        const input = validateReconcileRequest(await readJson(request));
        respond(response, 200, await reconciler.reconcile(input));
        return;
      }
      if (method === "POST" && pathname === "/restart") {
        const input = validateRestartRequest(await readJson(request));
        respond(response, 200, await reconciler.restart(input));
        return;
      }
      if (method === "POST" && pathname === "/cloudflare/connector") {
        await reconciler.ensureCloudflareConnector(validateCloudflareConnector(await readJson(request)));
        respond(response, 200, { ok: true });
        return;
      }
      if (method === "POST" && pathname === "/resources/reconcile") {
        if (!resources) throw new Error("Resource reconciler is unavailable");
        const input = validateResourceReconcileRequest(await readJson(request));
        respond(response, 200, await resources.reconcile(input));
        return;
      }
      if (method === "POST" && pathname === "/resources/delete") {
        if (!previewCleanup) throw new Error("Preview resource cleanup is unavailable");
        const input = validateResourceReconcileRequest(await readJson(request));
        await previewCleanup.destroyResource(input);
        respond(response, 200, { deleted: true });
        return;
      }
      if (method === "POST" && pathname === "/postgres/backup") {
        if (!resources) throw new Error("Resource reconciler is unavailable");
        const input = validatePostgresBackupRequest(await readJson(request), "backup");
        respond(response, 200, await resources.backupPostgres(input));
        return;
      }
      if (method === "POST" && pathname === "/postgres/restore") {
        if (!resources) throw new Error("Resource reconciler is unavailable");
        const input = validatePostgresBackupRequest(await readJson(request), "restore");
        respond(response, 200, await resources.restorePostgres(input));
        return;
      }
      if (method === "POST" && pathname === "/postgres/backup/delete") {
        if (!previewCleanup) throw new Error("Preview resource cleanup is unavailable");
        const value = await readJson(request);
        if (!value || typeof value !== "object" || Array.isArray(value) || typeof (value as { backupId?: unknown }).backupId !== "string") throw new Error("PostgreSQL backup ID is required");
        await previewCleanup.deletePostgresBackup((value as { backupId: string }).backupId);
        respond(response, 200, { deleted: true });
        return;
      }
      if (method === "POST" && pathname === "/console") {
        if (!console) throw new Error("Service console is unavailable");
        respond(response, 200, await console.execute(await readJson(request)));
        return;
      }
      if (method === "POST" && pathname === "/console/tunnel") {
        if (!console) throw new Error("Service console is unavailable");
        respond(response, 200, await console.openTunnel(await readJson(request)));
        return;
      }
      const platformRoute = pathname.match(/^\/platform\/([a-z][a-z0-9-]{0,62})\/([a-z][A-Za-z0-9-]{0,62})$/);
      if (method === "POST" && platformRoute) {
        if (!platform) throw new Error("Platform agent is unavailable");
        const input = await readJson(request, maximumPlatformBodyBytes);
        if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Platform input must be an object");
        respond(response, 200, await platform(platformRoute[1]!, platformRoute[2]!, input as Record<string, unknown>));
        return;
      }
      if (method === "GET" && pathname === "/logs") {
        const url = new URL(request.url ?? "/", "http://agent.local");
        const tailValue = Number(url.searchParams.get("tail") ?? "200");
        respond(response, 200, {
          logs: await reconciler.logs({
            instanceId: url.searchParams.get("instanceId") ?? "",
            projectId: url.searchParams.get("projectId") ?? "",
            environmentId: url.searchParams.get("environmentId") ?? "",
            serviceId: url.searchParams.get("serviceId") ?? "",
          }, tailValue),
        });
        return;
      }
      if (method === "GET" && pathname === "/ingress-traffic") {
        const url = new URL(request.url ?? "/", "http://agent.local");
        respond(response, 200, await reconciler.ingressTraffic(Number(url.searchParams.get("since"))));
        return;
      }
      respond(response, 404, { error: "Not found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Agent request failed";
      respond(response, 400, { error: message, ...(error instanceof DeployFailure ? { diagnostic: error.diagnostic } : {}) });
    }
  });
}

/**
 * The only TCP listener in the Agent is used by a managed wake proxy on the
 * Compose management network. It accepts a capability token generated by the
 * Agent and never exposes the Unix-socket control API or Docker operations.
 */
export function createWakeServer(platform: PlatformExecute): http.Server {
  return http.createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || new URL(request.url ?? "/", "http://wake.local").pathname !== "/wake") {
        respond(response, 404, { error: "Not found" });
        return;
      }
      const input = await readJson(request, 8 * 1024);
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Wake input must be an object");
      respond(response, 200, await platform("scaling", "wake", input as Record<string, unknown>));
    } catch {
      // Do not turn token or policy distinctions into an oracle for callers.
      respond(response, 403, { error: "Wake request rejected" });
    }
  });
}

async function main(): Promise<void> {
  const dataDirectory = process.env.DATA_DIR ?? ".data";
  const socketPath = process.env.AGENT_SOCKET ?? path.join(dataDirectory, "agent.sock");
  const dockerSocket = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
  await fs.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  await fs.rm(socketPath, { force: true });
  const docker = new UnixDockerTransport(dockerSocket, 10 * 60_000);
  const reconciler = new Reconciler(docker);
  const platform = platformExecutor(docker, {
    dataDirectory,
    backupDirectory: process.env.KNOTPLANE_BACKUP_DIRECTORY ?? "/backups",
  });
  const console = new ServiceConsole(docker);
  const backupDirectory = process.env.KNOTPLANE_BACKUP_DIRECTORY ?? "/backups";
  const server = createAgentServer(reconciler, new ResourceReconciler(docker, {
    dataDirectory,
    backupDirectory,
  }), platform, console, new PreviewResourceCleanup(docker, backupDirectory));
  const wakePort = Number.parseInt(process.env.KNOTPLANE_WAKE_PORT ?? "4321", 10);
  if (!Number.isInteger(wakePort) || wakePort < 1 || wakePort > 65_535)
    throw new Error("KNOTPLANE_WAKE_PORT is invalid");
  const wakeServer = createWakeServer(platform);
  const tunnelServer = console.createTunnelServer();
  server.once("error", (error) => {
    process.stderr.write(`Agent listener failed: ${error.message}\n`);
    process.exitCode = 1;
  });
  server.listen(socketPath, async () => {
    await fs.chmod(socketPath, 0o660);
    process.stdout.write(`Knotplane agent listening on ${socketPath}\n`);
  });
  wakeServer.once("error", (error) => {
    process.stderr.write(`Wake listener failed: ${error.message}\n`);
    process.exitCode = 1;
  });
  // Compose does not publish this port. Only an owned proxy attached to the
  // management network can call it, and every call requires a random token.
  wakeServer.listen(wakePort, "0.0.0.0");
  tunnelServer.once("error", (error) => {
    process.stderr.write(`Console tunnel listener failed: ${error.message}\n`);
    process.exitCode = 1;
  });
  // Compose maps this listener to the host loopback interface only. It accepts
  // a short-lived capability token before forwarding any bytes.
  tunnelServer.listen(consoleTunnelPort, "0.0.0.0");
  const shutdown = (): void => {
    tunnelServer.close(() => wakeServer.close(() => server.close(() => {
      void console.close().finally(() => process.exit(0));
    })));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : "Agent failed"}\n`);
    process.exitCode = 1;
  });
}
