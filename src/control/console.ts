import type { ConsoleCommandInput, ConsoleTunnelInput } from "../agent/console.ts";
import type { AgentClient } from "./agent-client.ts";
import type { Store } from "./store.ts";

type RunningConsoleScope = Omit<ConsoleCommandInput, "command">;

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function consoleScope(store: Store, serviceId: string): RunningConsoleScope {
  const service = store.state().services.find((item) => item.id === serviceId);
  if (!service) throw new Error("Service not found");
  if ((service.kind !== "web" && service.kind !== "bot") || service.desired !== "running" ||
    service.state !== "running" || !service.containerId)
    throw new Error("Console is available only for a running application service");
  const environment = store.state().environments.find((item) => item.id === service.environmentId);
  if (!environment) throw new Error("Service environment is unavailable");
  return {
    instanceId: store.instanceId(), projectId: environment.projectId,
    environmentId: service.environmentId, serviceId: service.id,
    revisionId: service.revisionId, containerId: service.containerId,
    kind: service.kind,
    ...(service.port === undefined ? {} : { port: service.port }),
  };
}

function command(value: unknown): string[] {
  const input = object(value);
  const argv = input?.command;
  if (!Array.isArray(argv) || argv.some((part) => typeof part !== "string"))
    throw new Error("command must be an argv array");
  return argv as string[];
}

function tunnel(value: unknown, scope: RunningConsoleScope): { targetPort: number; ttlMs?: number } {
  const input = object(value);
  if (!input) throw new Error("Tunnel request must be an object");
  const port = input.port === undefined ? scope.port : input.port;
  if (typeof port !== "number") throw new Error("Tunnels require a service HTTP port");
  return { targetPort: port, ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs as number }) };
}

export async function executeConsole(store: Store, agent: AgentClient, serviceId: string, value: unknown, actor = "owner"): Promise<Awaited<ReturnType<AgentClient["console"]>>> {
  const scope = consoleScope(store, serviceId);
  const result = await agent.console({ ...scope, command: command(value) });
  // Commands, terminal output, tokens, and variables never enter audit data.
  store.auditEvent(actor, "console.executed", serviceId, null);
  return result;
}

export async function openConsoleTunnel(store: Store, agent: AgentClient, serviceId: string, value: unknown, actor = "owner"): Promise<Awaited<ReturnType<AgentClient["tunnel"]>>> {
  const scope = consoleScope(store, serviceId);
  const result = await agent.tunnel({ ...scope, ...tunnel(value, scope) });
  // The returned token is a capability and is intentionally not persisted.
  store.auditEvent(actor, "console.tunnel_opened", serviceId, null);
  return result;
}

export { consoleScope };
