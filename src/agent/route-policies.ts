import { dockerRequest, type DockerTransport } from "./docker.ts";
import { TraefikRoutePublisher } from "./delivery.ts";
import { environmentNetworkName, type ReconcileRequest } from "./reconciler.ts";
import type { RoutePolicyProxyConfig } from "./route-policy-proxy.ts";

const prefix = "io.knotplane.";
const policyLabel = `${prefix}route-policy-proxy`;
const managed = `${prefix}managed`;
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function name(serviceId: string): string {
  return `knotplane-route-${serviceId.replaceAll("-", "")}`;
}
function target(revisionId: string): string {
  return `knotplane-revision-${revisionId.replaceAll("-", "")}`;
}
function path(value: string): string {
  return encodeURIComponent(value).replace(/%2F/g, "%2F");
}
function request(input: Record<string, unknown>): ReconcileRequest {
  const value = input.request;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Route policy request is invalid");
  }
  const item = value as ReconcileRequest;
  if (
    !uuid.test(item.instanceId) || !uuid.test(item.projectId) ||
    !uuid.test(item.environmentId) || !uuid.test(item.serviceId) ||
    !uuid.test(item.revisionId) || item.kind !== "web" ||
    !Number.isInteger(item.port) || !item.domains?.length
  ) throw new Error("Route policy request is invalid");
  return item;
}
function configuration(
  input: Record<string, unknown>,
  item: ReconcileRequest,
): RoutePolicyProxyConfig {
  const value = input.config;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Route policy configuration is invalid");
  }
  const config = value as RoutePolicyProxyConfig;
  if (
    config.serviceId !== item.serviceId ||
    !/^[a-z0-9-]{1,63}\.knotplane\.internal$/i.test(config.backendHost) ||
    config.backendPort !== item.port || config.signingKey.length < 32 ||
    !Array.isArray(config.policies) || config.policies.length < 1 ||
    config.policies.length > 100
  ) throw new Error("Route policy configuration is invalid");
  return config;
}

export class RoutePoliciesAgent {
  private readonly docker: DockerTransport;
  private readonly routes: TraefikRoutePublisher;
  constructor(
    docker: DockerTransport,
    routes = new TraefikRoutePublisher(
      process.env.KNOTPLANE_ROUTE_DIRECTORY ?? ".data/routes",
    ),
  ) {
    this.docker = docker;
    this.routes = routes;
  }
  async execute(
    action: string,
    input: Record<string, unknown>,
  ): Promise<unknown> {
    if (action === "sync") return this.sync(input);
    if (action === "remove") return this.remove(input);
    throw new Error("Unsupported route policy action");
  }
  private async sync(input: Record<string, unknown>): Promise<unknown> {
    const item = request(input);
    if (item.desired !== "running") return this.remove(input);
    const config = {
      ...configuration(input, item),
      trustedIngressIps: await this.ingressIps(item),
    };
    // A new, unique alias is prepared before modifying the live Traefik route.
    // This preserves the prior healthy proxy on create/start/publish failure.
    const proxy = `${name(item.serviceId)}-${Date.now().toString(36)}`;
    const network = environmentNetworkName(item.environmentId);
    const labels = {
      [managed]: "true",
      [policyLabel]: "true",
      [`${prefix}instance-id`]: item.instanceId,
      [`${prefix}project-id`]: item.projectId,
      [`${prefix}environment-id`]: item.environmentId,
      [`${prefix}service-id`]: item.serviceId,
      [`${prefix}revision-id`]: item.revisionId,
    };
    let createdId: string | null = null;
    let published = false;
    try {
      const created = await dockerRequest(
        this.docker,
        "POST",
        `/containers/create?name=${encodeURIComponent(proxy)}`,
        {
          Image: process.env.KNOTPLANE_CONTROL_IMAGE ??
            "knotplane/control:local",
          Entrypoint: ["node", "src/agent/route-policy-proxy.ts"],
          Env: [
            `KNOTPLANE_ROUTE_POLICY_CONFIG=${
              Buffer.from(JSON.stringify(config)).toString("base64url")
            }`,
          ],
          Labels: labels,
          HostConfig: {
            NetworkMode: network,
            ReadonlyRootfs: true,
            SecurityOpt: ["no-new-privileges:true"],
            CapDrop: ["ALL"],
            PidsLimit: 128,
            Memory: 128 * 1024 * 1024,
            NanoCpus: 250_000_000,
          },
          NetworkingConfig: {
            EndpointsConfig: { [network]: { Aliases: [proxy] } },
          },
        },
      ) as { Id?: unknown };
      if (typeof created.Id !== "string") {
        throw new Error("Docker did not return a route policy proxy ID");
      }
      createdId = created.Id;
      await dockerRequest(
        this.docker,
        "POST",
        `/containers/${path(created.Id)}/start`,
      );
      await this.waitForProxyReady(created.Id);
      await this.routes.publish({
        serviceId: item.serviceId,
        hostnames: item.domains!,
        port: 8080,
        target: proxy,
        ...(process.env.KNOTPLANE_ACME_RESOLVER
          ? { certificateResolver: process.env.KNOTPLANE_ACME_RESOLVER }
          : {}),
      });
      published = true;
      // Cleanup can be retried on the next sync. A Docker list failure after
      // Traefik cutover must never remove the newly serving proxy.
      await this.removeOthers(item, createdId).catch(() => undefined);
      return { serviceId: item.serviceId, target: proxy };
    } catch (error) {
      if (createdId && !published) {
        await this.docker.request(
          "DELETE",
          `/containers/${path(createdId)}?force=true&v=true`,
        ).catch(() => undefined);
      }
      throw error;
    }
  }
  private async remove(input: Record<string, unknown>): Promise<unknown> {
    const item = request(input);
    if (item.desired === "running" && item.domains!.length) {
      await this.routes.publish({
        serviceId: item.serviceId,
        hostnames: item.domains!,
        port: item.port!,
        target: target(item.revisionId),
        ...(process.env.KNOTPLANE_ACME_RESOLVER
          ? { certificateResolver: process.env.KNOTPLANE_ACME_RESOLVER }
          : {}),
      });
    } else await this.routes.unpublish(item.serviceId);
    for (const existing of await this.find(item)) {
      await this.docker.request(
        "DELETE",
        `/containers/${path(existing)}?force=true&v=true`,
      ).catch(() => undefined);
    }
    return { serviceId: item.serviceId, removed: true };
  }
  private async find(item: ReconcileRequest): Promise<string[]> {
    const query = encodeURIComponent(
      JSON.stringify({
        label: [
          `${policyLabel}=true`,
          `${prefix}service-id=${item.serviceId}`,
          `${prefix}environment-id=${item.environmentId}`,
        ],
      }),
    );
    const rows = await dockerRequest(
      this.docker,
      "GET",
      `/containers/json?all=true&filters=${query}`,
    ) as Array<{ Id?: string; Labels?: Record<string, string> }>;
    return rows.filter((row) =>
      row.Labels?.[managed] === "true" &&
      row.Labels?.[`${prefix}instance-id`] === item.instanceId &&
      row.Labels?.[`${prefix}project-id`] === item.projectId
    ).map((row) => row.Id).filter((id): id is string => typeof id === "string");
  }
  private async removeOthers(
    item: ReconcileRequest,
    keep: string,
  ): Promise<void> {
    for (const id of await this.find(item)) {
      if (id !== keep) {
        await this.docker.request(
          "DELETE",
          `/containers/${path(id)}?force=true&v=true`,
        ).catch(() => undefined);
      }
    }
  }
  /** Prove the Node listener accepts a loopback TCP request before cutover. */
  private async waitForProxyReady(containerId: string): Promise<void> {
    const deadline = Date.now() + 5_000;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        const created = await this.docker.request(
          "POST",
          `/containers/${path(containerId)}/exec`,
          {
            Cmd: [
              "node",
              "-e",
              "const n=require('node:net');const s=n.connect(8080,'127.0.0.1');const t=setTimeout(()=>{s.destroy();process.exit(1)},1000);s.once('connect',()=>{clearTimeout(t);s.end();process.exit(0)});s.once('error',()=>{clearTimeout(t);process.exit(1)})",
            ],
            AttachStdout: false,
            AttachStderr: false,
          },
        );
        const execId =
          created.status >= 200 && created.status < 300 && created.body &&
            typeof created.body === "object" && "Id" in created.body
            ? (created.body as { Id?: unknown }).Id
            : undefined;
        if (typeof execId !== "string") {
          throw new Error("Route policy readiness exec was not created");
        }
        const started = await this.docker.request(
          "POST",
          `/exec/${path(execId)}/start`,
          { Detach: true, Tty: false },
        );
        if (started.status < 200 || started.status >= 300) {
          throw new Error("Route policy readiness exec failed to start");
        }
        for (;;) {
          const status = await dockerRequest(
            this.docker,
            "GET",
            `/exec/${path(execId)}/json`,
          ) as { ExitCode?: unknown; Running?: unknown };
          if (status.Running === false && status.ExitCode === 0) return;
          if (status.Running !== true) {
            lastError = new Error("Route policy proxy is not listening");
            break;
          }
          if (Date.now() >= deadline) break;
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
        }
      } catch (error) {
        lastError = error;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("Route policy proxy did not become ready");
  }
  private async ingressIps(item: ReconcileRequest): Promise<string[]> {
    const project = process.env.KNOTPLANE_COMPOSE_PROJECT;
    if (!project || !/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(project)) {
      throw new Error(
        "KNOTPLANE_COMPOSE_PROJECT must identify this Knotplane Compose project",
      );
    }
    const filters = encodeURIComponent(
      JSON.stringify({
        label: [
          "com.docker.compose.service=ingress",
          `com.docker.compose.project=${project}`,
        ],
      }),
    );
    const rows = await dockerRequest(
      this.docker,
      "GET",
      `/containers/json?all=true&filters=${filters}`,
    ) as Array<{ Id?: string }>;
    if (rows.length !== 1 || typeof rows[0]?.Id !== "string") {
      throw new Error("Expected exactly one Knotplane ingress container");
    }
    const inspected = await dockerRequest(
      this.docker,
      "GET",
      `/containers/${path(rows[0].Id)}/json`,
    ) as {
      NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> };
    };
    const ip = inspected.NetworkSettings?.Networks
      ?.[environmentNetworkName(item.environmentId)]?.IPAddress;
    if (!ip || !/^(?:\d{1,3}\.){3}\d{1,3}$|:/.test(ip)) {
      throw new Error("Ingress is not attached to the environment network");
    }
    return [ip];
  }
}
const agents = new WeakMap<DockerTransport, RoutePoliciesAgent>();
export async function execute(
  docker: DockerTransport,
  action: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  let agent = agents.get(docker);
  if (!agent) {
    agent = new RoutePoliciesAgent(docker);
    agents.set(docker, agent);
  }
  return agent.execute(action, input);
}
