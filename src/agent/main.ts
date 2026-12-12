import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { UnixDockerTransport } from "./docker.ts";
import { Reconciler, validateReconcileRequest, validateRestartRequest } from "./reconciler.ts";
import { ResourceReconciler, validatePostgresBackupRequest, validateResourceReconcileRequest } from "./resources.ts";

const maximumBodyBytes = 64 * 1024;

async function readJson(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk as Buffer);
    size += buffer.length;
    if (size > maximumBodyBytes) throw new Error("Request body exceeds 64 KB");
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

export function createAgentServer(reconciler: Reconciler, resources?: ResourceReconciler): http.Server {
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
      if (method === "POST" && pathname === "/resources/reconcile") {
        if (!resources) throw new Error("Resource reconciler is unavailable");
        const input = validateResourceReconcileRequest(await readJson(request));
        respond(response, 200, await resources.reconcile(input));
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
      respond(response, 404, { error: "Not found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Agent request failed";
      respond(response, 400, { error: message });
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
  const server = createAgentServer(reconciler, new ResourceReconciler(docker, {
    dataDirectory,
    backupDirectory: process.env.KNOTPLANE_BACKUP_DIRECTORY ?? "/backups",
  }));
  server.once("error", (error) => {
    process.stderr.write(`Agent listener failed: ${error.message}\n`);
    process.exitCode = 1;
  });
  server.listen(socketPath, async () => {
    await fs.chmod(socketPath, 0o660);
    process.stdout.write(`Knotplane agent listening on ${socketPath}\n`);
  });
  const shutdown = (): void => {
    server.close(() => process.exit(0));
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
