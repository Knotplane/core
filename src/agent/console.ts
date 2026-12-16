import { randomBytes, randomUUID } from "node:crypto";
import net from "node:net";
import {
  decodeDockerLogStream,
  dockerRequest,
  type DockerTransport,
} from "./docker.ts";
import { environmentNetworkName } from "./reconciler.ts";

const labelPrefix = "io.knotplane.";
const managedLabel = `${labelPrefix}managed`;
const maxOutputBytes = 64 * 1024;
const maxTunnelTtlMs = 10 * 60_000;
const minTunnelTtlMs = 30_000;
const tunnelProxyPort = 4312;
const tunnelAgentPort = 4322;

/** Host loopback mapping is configurable; the Agent listener stays internal. */
export function consolePublicTunnelPort(): number {
  const configured = process.env.KNOTPLANE_CONSOLE_TUNNEL_PORT ??
    String(tunnelAgentPort);
  const port = Number.parseInt(configured, 10);
  if (
    !Number.isInteger(port) || port < 1 || port > 65_535 ||
    String(port) !== configured
  ) {
    throw new Error("KNOTPLANE_CONSOLE_TUNNEL_PORT is invalid");
  }
  return port;
}

export type ConsoleScope = {
  instanceId: string;
  projectId: string;
  environmentId: string;
  serviceId: string;
  revisionId: string;
  containerId: string;
  kind: "web" | "bot";
  port?: number;
};

export type ConsoleCommandInput = ConsoleScope & { command: string[] };
/** `port` is the declared service port; `targetPort` is the caller's request. */
export type ConsoleTunnelInput = ConsoleScope & {
  targetPort: number;
  ttlMs?: number;
};
export type ConsoleCommandResult = {
  exitCode: number | null;
  output: string;
  truncated: boolean;
};
export type ConsoleTunnelResult = {
  host: "127.0.0.1";
  port: number;
  token: string;
  expiresAt: number;
  servicePort: number;
  protocol: "knotplane-tunnel/1";
};

type DockerContainer = {
  Id: string;
  State?: string;
  Labels?: Record<string, string>;
};
type DockerInspection = {
  Id?: string;
  State?: { Running?: boolean };
  Config?: { Labels?: Record<string, string> };
  NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> };
};
type TunnelLease = {
  token: string;
  proxyName: string;
  expiresAt: number;
  timeout: NodeJS.Timeout;
  sockets: Set<net.Socket>;
};

function segment(value: string): string {
  return encodeURIComponent(value);
}
function query(value: unknown): string {
  return encodeURIComponent(JSON.stringify(value));
}
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
function validId(value: unknown, name: string): string {
  if (
    typeof value !== "string" || !/^[a-f0-9]{8}-[a-f0-9-]{27,63}$/i.test(value)
  ) {
    throw new Error(`${name} is invalid`);
  }
  return value;
}
function validContainerId(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value)
  ) {
    throw new Error("containerId is invalid");
  }
  return value;
}
function validPort(value: unknown, name: string): number {
  if (
    !Number.isInteger(value) || (value as number) < 1 ||
    (value as number) > 65_535
  ) {
    throw new Error(`${name} must be a TCP port`);
  }
  return value as number;
}
function validScope(value: unknown): ConsoleScope {
  const input = record(value);
  if (!input) throw new Error("Console request must be an object");
  const kind = input.kind;
  if (kind !== "web" && kind !== "bot") {
    throw new Error(
      "Console is available only for running application services",
    );
  }
  const port = input.port === undefined
    ? undefined
    : validPort(input.port, "port");
  return {
    instanceId: validId(input.instanceId, "instanceId"),
    projectId: validId(input.projectId, "projectId"),
    environmentId: validId(input.environmentId, "environmentId"),
    serviceId: validId(input.serviceId, "serviceId"),
    revisionId: validId(input.revisionId, "revisionId"),
    containerId: validContainerId(input.containerId),
    kind,
    ...(port === undefined ? {} : { port }),
  };
}

export function validateConsoleCommandInput(
  value: unknown,
): ConsoleCommandInput {
  const input = record(value);
  const scope = validScope(input);
  const command = input?.command;
  if (
    !Array.isArray(command) || command.length === 0 || command.length > 32 ||
    command.some((part) =>
      typeof part !== "string" || part.length === 0 || part.length > 512 ||
      /[\0\r\n]/.test(part)
    )
  ) {
    throw new Error(
      "command must be an argv array with 1 to 32 safe arguments",
    );
  }
  if (command.reduce((length, part) => length + part.length, 0) > 4096) {
    throw new Error("command exceeds the configured size limit");
  }
  // These programs can alter kernel/namespace privileges. A console runs only
  // as the service user, but rejecting them makes that boundary explicit.
  if (
    ["sudo", "doas", "su", "docker", "nsenter", "unshare", "setpriv", "capsh"]
      .includes(command[0]!)
  ) {
    throw new Error("This console command is not permitted");
  }
  return { ...scope, command: command as string[] };
}

export function validateConsoleTunnelInput(value: unknown): ConsoleTunnelInput {
  const input = record(value);
  const scope = validScope(input);
  if (scope.kind !== "web" || scope.port === undefined) {
    throw new Error("Tunnels require a web service with a declared HTTP port");
  }
  const targetPort = validPort(input?.targetPort, "port");
  if (targetPort !== scope.port) {
    throw new Error(
      "A tunnel may only target the service's declared HTTP port",
    );
  }
  const ttlMs = input?.ttlMs === undefined ? 5 * 60_000 : input.ttlMs;
  if (
    !Number.isInteger(ttlMs) || (ttlMs as number) < minTunnelTtlMs ||
    (ttlMs as number) > maxTunnelTtlMs
  ) {
    throw new Error(
      `ttlMs must be an integer from ${minTunnelTtlMs} to ${maxTunnelTtlMs}`,
    );
  }
  return { ...scope, targetPort, ttlMs: ttlMs as number };
}

function labelsMatch(
  labels: Record<string, string> | undefined,
  scope: ConsoleScope,
): boolean {
  return labels?.[managedLabel] === "true" &&
    labels[`${labelPrefix}console-tunnel`] !== "true" &&
    labels[`${labelPrefix}pre-deploy`] !== "true" &&
    labels[`${labelPrefix}route-policy-proxy`] !== "true" &&
    labels[`${labelPrefix}instance-id`] === scope.instanceId &&
    labels[`${labelPrefix}project-id`] === scope.projectId &&
    labels[`${labelPrefix}environment-id`] === scope.environmentId &&
    labels[`${labelPrefix}service-id`] === scope.serviceId &&
    labels[`${labelPrefix}revision-id`] === scope.revisionId;
}

function managementNetworkName(): string {
  const project = process.env.KNOTPLANE_COMPOSE_PROJECT ?? "knotplane";
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(project)) {
    throw new Error("KNOTPLANE_COMPOSE_PROJECT is invalid");
  }
  return `${project}_management`;
}

const proxyProgram = [
  'const net=require("node:net");',
  "const token=process.env.KP_TUNNEL_TOKEN,host=process.env.KP_TARGET_HOST,port=Number(process.env.KP_TARGET_PORT);",
  "if(!token||!host||!Number.isInteger(port))process.exit(64);",
  'net.createServer((client)=>{let b=Buffer.alloc(0);const fail=()=>client.destroy();const ondata=(d)=>{b=Buffer.concat([b,d]);if(b.length>512)return fail();const n=b.indexOf(10);if(n<0)return;client.off("data",ondata);if(b.subarray(0,n).toString("utf8")!==token)return fail();const upstream=net.createConnection({host,port});upstream.once("error",fail);client.once("error",()=>upstream.destroy());upstream.once("connect",()=>{const rest=b.subarray(n+1);if(rest.length)upstream.write(rest);client.pipe(upstream);upstream.pipe(client);});};client.on("data",ondata);client.setTimeout(10000,fail);}).listen(4312,"0.0.0.0");',
].join("");

/**
 * Docker-socket-only operational access for an already reconciled application.
 * The caller supplies control-plane facts, but the Agent independently selects
 * and inspects the exact labelled running container before every operation.
 */
export class ServiceConsole {
  private readonly leases = new Map<string, TunnelLease>();
  private readonly docker: DockerTransport;
  private readonly now: () => number;
  private readonly proxyImage: string;

  constructor(
    docker: DockerTransport,
    options: { now?: () => number; proxyImage?: string } = {},
  ) {
    this.docker = docker;
    this.now = options.now ?? (() => Date.now());
    this.proxyImage = options.proxyImage ??
      process.env.KNOTPLANE_CONSOLE_PROXY_IMAGE ??
      process.env.KNOTPLANE_RUNTIME_IMAGE ?? "node:24.15.0-bookworm-slim";
  }

  async execute(value: unknown): Promise<ConsoleCommandResult> {
    const input = validateConsoleCommandInput(value);
    const container = await this.verifiedContainer(input);
    if (!this.docker.requestBuffer) {
      throw new Error("Docker exec streaming is unavailable");
    }
    const created = await dockerRequest(
      this.docker,
      "POST",
      `/containers/${segment(container.Id)}/exec`,
      {
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        Privileged: false,
        User: "1000:1000",
        Cmd: input.command,
      },
    );
    const exec = record(created);
    const execId = typeof exec?.Id === "string" ? exec.Id : null;
    if (!execId) throw new Error("Docker did not return a console exec ID");
    const output = await this.docker.requestBuffer(
      "POST",
      `/exec/${segment(execId)}/start`,
      { Detach: false, Tty: false },
      undefined,
      maxOutputBytes + 8192,
    );
    if (output.status < 200 || output.status >= 300) {
      throw new Error("Console command could not be started");
    }
    const status = record(
      await dockerRequest(this.docker, "GET", `/exec/${segment(execId)}/json`),
    );
    const exitCode = typeof status?.ExitCode === "number"
      ? status.ExitCode
      : null;
    const decoded = decodeDockerLogStream(output.body);
    return {
      exitCode,
      output: decoded.slice(0, maxOutputBytes),
      truncated: decoded.length > maxOutputBytes,
    };
  }

  async openTunnel(value: unknown): Promise<ConsoleTunnelResult> {
    const input = validateConsoleTunnelInput(value);
    const container = await this.verifiedContainer(input);
    const inspection = await dockerRequest(
      this.docker,
      "GET",
      `/containers/${segment(container.Id)}/json`,
    ) as DockerInspection;
    if (
      !inspection.State?.Running ||
      !labelsMatch(inspection.Config?.Labels, input)
    ) {
      throw new Error("The target service changed while opening the tunnel");
    }
    const targetIp = inspection.NetworkSettings?.Networks
      ?.[environmentNetworkName(input.environmentId)]?.IPAddress;
    if (!targetIp || net.isIP(targetIp) === 0) {
      throw new Error("The target service has no private environment address");
    }
    const token = randomBytes(32).toString("base64url");
    const proxyName = `knotplane-console-${randomUUID().replaceAll("-", "")}`;
    const management = managementNetworkName();
    await dockerRequest(
      this.docker,
      "POST",
      `/containers/create?name=${segment(proxyName)}`,
      {
        Image: this.proxyImage,
        Cmd: ["node", "-e", proxyProgram],
        User: "1000:1000",
        Env: [
          `KP_TUNNEL_TOKEN=${token}`,
          `KP_TARGET_HOST=${targetIp}`,
          `KP_TARGET_PORT=${input.targetPort}`,
        ],
        Labels: {
          [managedLabel]: "true",
          [`${labelPrefix}console-tunnel`]: "true",
          [`${labelPrefix}instance-id`]: input.instanceId,
          [`${labelPrefix}project-id`]: input.projectId,
          [`${labelPrefix}environment-id`]: input.environmentId,
          [`${labelPrefix}service-id`]: input.serviceId,
          [`${labelPrefix}revision-id`]: input.revisionId,
        },
        HostConfig: {
          NetworkMode: management,
          AutoRemove: true,
          ReadonlyRootfs: true,
          CapDrop: ["ALL"],
          SecurityOpt: ["no-new-privileges:true"],
          PidsLimit: 32,
          Memory: 64 * 1024 * 1024,
        },
        NetworkingConfig: {
          EndpointsConfig: {
            [management]: { Aliases: [proxyName] },
            [environmentNetworkName(input.environmentId)]: {},
          },
        },
      },
    );
    try {
      await dockerRequest(
        this.docker,
        "POST",
        `/containers/${segment(proxyName)}/start`,
      );
    } catch (failure) {
      await this.removeProxy(proxyName);
      throw failure;
    }
    const ttlMs = input.ttlMs ?? 5 * 60_000;
    const expiresAt = this.now() + ttlMs;
    const timeout = setTimeout(() => {
      void this.expire(token);
    }, ttlMs);
    timeout.unref();
    this.leases.set(token, {
      token,
      proxyName,
      expiresAt,
      timeout,
      sockets: new Set(),
    });
    return {
      host: "127.0.0.1",
      port: consolePublicTunnelPort(),
      token,
      expiresAt,
      servicePort: input.targetPort,
      protocol: "knotplane-tunnel/1",
    };
  }

  createTunnelServer(): net.Server {
    return net.createServer((socket) => this.acceptTunnel(socket));
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.leases.keys()].map((token) => this.expire(token)),
    );
  }

  private async verifiedContainer(
    scope: ConsoleScope,
  ): Promise<DockerContainer> {
    const filters = {
      label: [
        `${managedLabel}=true`,
        `${labelPrefix}instance-id=${scope.instanceId}`,
        `${labelPrefix}service-id=${scope.serviceId}`,
        `${labelPrefix}revision-id=${scope.revisionId}`,
      ],
    };
    const result = await dockerRequest(
      this.docker,
      "GET",
      `/containers/json?all=true&filters=${query(filters)}`,
    );
    if (!Array.isArray(result)) {
      throw new Error("Docker returned an invalid container list");
    }
    const container = result.map((item) => item as DockerContainer).find((
      item,
    ) =>
      item.State === "running" && labelsMatch(item.Labels, scope) &&
      (item.Id === scope.containerId || item.Id.startsWith(scope.containerId) ||
        scope.containerId.startsWith(item.Id))
    );
    if (!container) {
      throw new Error("The requested running service revision is unavailable");
    }
    const inspection = await dockerRequest(
      this.docker,
      "GET",
      `/containers/${segment(container.Id)}/json`,
    ) as DockerInspection;
    if (
      !inspection.State?.Running ||
      !labelsMatch(inspection.Config?.Labels, scope)
    ) {
      throw new Error("The requested running service revision is unavailable");
    }
    return container;
  }

  private acceptTunnel(socket: net.Socket): void {
    let buffered = Buffer.alloc(0);
    socket.setTimeout(10_000, () => socket.destroy());
    const receive = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > 512) {
        socket.destroy();
        return;
      }
      const newline = buffered.indexOf(10);
      if (newline < 0) return;
      socket.off("data", receive);
      const match = /^Knotplane-Tunnel\/1 ([A-Za-z0-9_-]{43})$/.exec(
        buffered.subarray(0, newline).toString("utf8"),
      );
      const lease = match ? this.leases.get(match[1]!) : undefined;
      if (!lease || lease.expiresAt <= this.now()) {
        socket.destroy();
        return;
      }
      lease.sockets.add(socket);
      socket.once("close", () => lease.sockets.delete(socket));
      const upstream = net.createConnection({
        host: lease.proxyName,
        port: tunnelProxyPort,
      });
      const fail = (): void => {
        socket.destroy();
        upstream.destroy();
      };
      upstream.once("error", fail);
      socket.once("error", () => upstream.destroy());
      upstream.once("connect", () => {
        upstream.write(`${lease.token}\n`);
        const rest = buffered.subarray(newline + 1);
        if (rest.length) upstream.write(rest);
        socket.setTimeout(0);
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
    };
    socket.on("data", receive);
  }

  private async expire(token: string): Promise<void> {
    const lease = this.leases.get(token);
    if (!lease) return;
    this.leases.delete(token);
    clearTimeout(lease.timeout);
    for (const socket of lease.sockets) socket.destroy();
    await this.removeProxy(lease.proxyName);
  }

  private async removeProxy(proxyName: string): Promise<void> {
    try {
      await dockerRequest(
        this.docker,
        "DELETE",
        `/containers/${segment(proxyName)}?force=true`,
      );
    } catch { /* expiry cleanup is best effort */ }
  }
}

export const consoleTunnelPort = tunnelAgentPort;
