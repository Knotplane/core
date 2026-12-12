import { DockerApiError, dockerRequest, type DockerTransport } from "./docker.ts";
import { assertStreamSucceeded } from "./delivery.ts";

export type ManagedResourceType = "postgresql" | "valkey";
export type ManagedResourceRequest = {
  instanceId: string;
  projectId: string;
  environmentId: string;
  resourceId: string;
  revisionId: string;
  name: string;
  type: ManagedResourceType;
  desired: "running" | "stopped";
  credentials: {
    adminPassword: string;
    applicationUser: string;
    applicationPassword: string;
    database: string;
  };
};

export type ManagedResourceResult = { containerId: string | null; state: "running" | "stopped" };

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const namePattern = /^[a-z][a-z0-9-]{0,62}$/;
const credentialPattern = /^[A-Za-z0-9_-]{16,128}$/;
const databasePattern = /^db_[a-z0-9]{12}$/;
const applicationUserPattern = /^app_[a-z0-9]{12}$/;
const labelPrefix = "io.knotplane.";
const managedLabel = `${labelPrefix}managed`;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function segment(value: string): string { return encodeURIComponent(value).replace(/%2F/g, "%2F"); }
function query(value: unknown): string { return encodeURIComponent(JSON.stringify(value)); }
function resourceContainerName(id: string): string { return `knotplane-resource-${id}`; }
function resourceVolumeName(id: string): string { return `knotplane-resource-${id}`; }
function environmentNetworkName(id: string): string { return `knotplane-env-${id}`; }

export function validateResourceReconcileRequest(value: unknown): ManagedResourceRequest {
  const input = record(value);
  if (!input) throw new Error("Request body must be a JSON object");
  for (const key of ["instanceId", "projectId", "environmentId", "resourceId", "revisionId"] as const) {
    if (typeof input[key] !== "string" || !uuidPattern.test(input[key])) throw new Error(`${key} must be a UUID`);
  }
  if (typeof input.name !== "string" || !namePattern.test(input.name)) throw new Error("name is invalid");
  if (input.type !== "postgresql" && input.type !== "valkey") throw new Error("type is unsupported");
  if (input.desired !== "running" && input.desired !== "stopped") throw new Error("desired must be running or stopped");
  const credentials = record(input.credentials);
  if (!credentials || typeof credentials.adminPassword !== "string" || !credentialPattern.test(credentials.adminPassword)
    || typeof credentials.applicationPassword !== "string" || !credentialPattern.test(credentials.applicationPassword)
    || typeof credentials.applicationUser !== "string" || !applicationUserPattern.test(credentials.applicationUser)
    || typeof credentials.database !== "string" || !databasePattern.test(credentials.database)) throw new Error("credentials are invalid");
  return input as unknown as ManagedResourceRequest;
}

type DockerContainer = { Id: string; Labels?: Record<string, string> };
type Inspection = { Id: string; Config?: { Image?: string; Labels?: Record<string, string> }; State?: { Running?: boolean; Health?: { Status?: string } } };

export class ResourceReconciler {
  private readonly docker: DockerTransport;
  private readonly pending = new Map<string, Promise<ManagedResourceResult>>();
  constructor(docker: DockerTransport) { this.docker = docker; }

  reconcile(request: ManagedResourceRequest): Promise<ManagedResourceResult> {
    const existing = this.pending.get(request.resourceId);
    if (existing) return existing;
    const work = this.reconcileOne(request);
    this.pending.set(request.resourceId, work);
    void work.then(
      () => this.pending.delete(request.resourceId),
      () => this.pending.delete(request.resourceId),
    );
    return work;
  }

  private async reconcileOne(request: ManagedResourceRequest): Promise<ManagedResourceResult> {
    const existing = await this.findContainers(request);
    if (existing.length > 1) throw new Error("Multiple Knotplane containers exist for this resource");
    if (request.desired === "stopped") {
      if (!existing[0]) return { containerId: null, state: "stopped" };
      const inspection = await this.inspect(existing[0].Id, request);
      if (inspection.State?.Running) await this.stop(inspection.Id);
      return { containerId: inspection.Id, state: "stopped" };
    }
    await this.ensureEnvironmentNetwork(request);
    await this.ensureVolume(request);
    let container = existing[0];
    if (!container) container = await this.createOrFind(request);
    const inspection = await this.inspect(container.Id, request);
    if (!inspection.State?.Running) await this.start(inspection.Id);
    await this.waitForHealthy(inspection.Id, request.type);
    if (request.type === "postgresql") await this.ensurePostgresApplicationRole(inspection.Id, request);
    return { containerId: inspection.Id, state: "running" };
  }

  private labels(request: ManagedResourceRequest): Record<string, string> {
    return {
      [managedLabel]: "true", [`${labelPrefix}kind`]: "resource", [`${labelPrefix}resource-type`]: request.type,
      [`${labelPrefix}instance-id`]: request.instanceId, [`${labelPrefix}project-id`]: request.projectId,
      [`${labelPrefix}environment-id`]: request.environmentId, [`${labelPrefix}resource-id`]: request.resourceId,
      [`${labelPrefix}revision-id`]: request.revisionId,
    };
  }

  private owned(labels: Record<string, string> | undefined, request: ManagedResourceRequest): boolean {
    const expected = this.labels(request);
    return labels?.[managedLabel] === "true" && labels[`${labelPrefix}kind`] === "resource"
      && labels[`${labelPrefix}instance-id`] === expected[`${labelPrefix}instance-id`]
      && labels[`${labelPrefix}project-id`] === expected[`${labelPrefix}project-id`]
      && labels[`${labelPrefix}environment-id`] === expected[`${labelPrefix}environment-id`]
      && labels[`${labelPrefix}resource-id`] === expected[`${labelPrefix}resource-id`]
      && labels[`${labelPrefix}resource-type`] === expected[`${labelPrefix}resource-type`];
  }

  private async findContainers(request: ManagedResourceRequest): Promise<DockerContainer[]> {
    const result = await dockerRequest(this.docker, "GET", `/containers/json?all=true&filters=${query({ label: [`${managedLabel}=true`, `${labelPrefix}resource-id=${request.resourceId}`, `${labelPrefix}instance-id=${request.instanceId}`] })}`);
    if (!Array.isArray(result)) throw new Error("Docker returned an invalid container list");
    return result.filter((item) => this.owned((item as DockerContainer).Labels, request)) as DockerContainer[];
  }

  private async inspect(id: string, request: ManagedResourceRequest): Promise<Inspection> {
    const result = await dockerRequest(this.docker, "GET", `/containers/${segment(id)}/json`) as Inspection;
    if (!this.owned(result.Config?.Labels, request)) throw new Error("Refusing to operate on a container whose Knotplane ownership labels do not match");
    return result;
  }

  private async ensureEnvironmentNetwork(request: ManagedResourceRequest): Promise<void> {
    const name = environmentNetworkName(request.environmentId);
    try {
      const network = await dockerRequest(this.docker, "GET", `/networks/${segment(name)}`) as { Labels?: Record<string, string> };
      if (network.Labels?.[managedLabel] !== "true" || network.Labels[`${labelPrefix}instance-id`] !== request.instanceId || network.Labels[`${labelPrefix}environment-id`] !== request.environmentId) throw new Error("A Docker network with this Knotplane environment name has conflicting ownership labels");
      return;
    } catch (error) {
      if (!(error instanceof DockerApiError) || error.status !== 404) throw error;
    }
    try {
      await dockerRequest(this.docker, "POST", "/networks/create", { Name: name, Driver: "bridge", Internal: false, Attachable: false, Labels: { [managedLabel]: "true", [`${labelPrefix}instance-id`]: request.instanceId, [`${labelPrefix}project-id`]: request.projectId, [`${labelPrefix}environment-id`]: request.environmentId } });
    } catch (error) {
      if (!(error instanceof DockerApiError) || error.status !== 409) throw error;
      const network = await dockerRequest(this.docker, "GET", `/networks/${segment(name)}`) as { Labels?: Record<string, string> };
      if (network.Labels?.[managedLabel] !== "true" || network.Labels[`${labelPrefix}instance-id`] !== request.instanceId || network.Labels[`${labelPrefix}environment-id`] !== request.environmentId) throw new Error("A Docker network with this Knotplane environment name has conflicting ownership labels");
    }
  }

  private async ensureVolume(request: ManagedResourceRequest): Promise<void> {
    const name = resourceVolumeName(request.resourceId);
    try {
      const volume = await dockerRequest(this.docker, "GET", `/volumes/${segment(name)}`) as { Labels?: Record<string, string> };
      if (!this.owned(volume.Labels, request)) throw new Error("A Docker volume with this Knotplane resource name has conflicting ownership labels");
      return;
    } catch (error) {
      if (!(error instanceof DockerApiError) || error.status !== 404) throw error;
    }
    try { await dockerRequest(this.docker, "POST", "/volumes/create", { Name: name, Labels: this.labels(request) }); }
    catch (error) {
      if (!(error instanceof DockerApiError) || error.status !== 409) throw error;
      const volume = await dockerRequest(this.docker, "GET", `/volumes/${segment(name)}`) as { Labels?: Record<string, string> };
      if (!this.owned(volume.Labels, request)) throw new Error("A Docker volume with this Knotplane resource name has conflicting ownership labels");
    }
  }

  private async createOrFind(request: ManagedResourceRequest): Promise<DockerContainer> {
    const name = resourceContainerName(request.resourceId);
    const network = environmentNetworkName(request.environmentId);
    const image = request.type === "postgresql" ? "postgres:16-alpine" : "valkey/valkey:8-alpine";
    const volumeTarget = request.type === "postgresql" ? "/var/lib/postgresql/data" : "/data";
    await this.ensureImage(image);
    const body = request.type === "postgresql" ? {
      Image: image, Labels: this.labels(request), Env: ["POSTGRES_USER=knotplane_admin", `POSTGRES_PASSWORD=${request.credentials.adminPassword}`, "POSTGRES_DB=postgres"],
      Healthcheck: { Test: ["CMD-SHELL", "pg_isready -U knotplane_admin -d postgres"], Interval: 5_000_000_000, Timeout: 3_000_000_000, Retries: 12 },
      HostConfig: { NetworkMode: network, Mounts: [{ Type: "volume", Source: resourceVolumeName(request.resourceId), Target: volumeTarget }] },
      NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [`knotplane-resource-${request.resourceId}`] } } },
    } : {
      Image: image, Labels: this.labels(request), Env: [`KNOTPLANE_VALKEY_PASSWORD=${request.credentials.applicationPassword}`],
      Cmd: ["sh", "-ec", "exec valkey-server --appendonly yes --requirepass \"$KNOTPLANE_VALKEY_PASSWORD\""],
      Healthcheck: { Test: ["CMD-SHELL", "valkey-cli -a \"$KNOTPLANE_VALKEY_PASSWORD\" ping | grep -qx PONG"], Interval: 5_000_000_000, Timeout: 3_000_000_000, Retries: 12 },
      HostConfig: { NetworkMode: network, Mounts: [{ Type: "volume", Source: resourceVolumeName(request.resourceId), Target: volumeTarget }] },
      NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [`knotplane-resource-${request.resourceId}`] } } },
    };
    try {
      const result = await dockerRequest(this.docker, "POST", `/containers/create?name=${encodeURIComponent(name)}`, body) as { Id?: unknown };
      if (typeof result.Id !== "string") throw new Error("Docker did not return a container ID");
      return { Id: result.Id, Labels: this.labels(request) };
    } catch (error) {
      if (!(error instanceof DockerApiError) || error.status !== 409) throw error;
      const found = await this.findContainers(request);
      if (found.length !== 1) throw new Error("Container name conflict is not owned by this resource");
      return found[0];
    }
  }

  private async ensureImage(image: string): Promise<void> {
    try {
      await dockerRequest(this.docker, "GET", `/images/${segment(image)}/json`);
      return;
    } catch (error) {
      if (!(error instanceof DockerApiError) || error.status !== 404) throw error;
    }
    const output = await dockerRequest(this.docker, "POST", `/images/create?fromImage=${encodeURIComponent(image)}`);
    assertStreamSucceeded(output);
  }

  private async start(id: string): Promise<void> {
    try { await dockerRequest(this.docker, "POST", `/containers/${segment(id)}/start`); }
    catch (error) { if (!(error instanceof DockerApiError) || error.status !== 304) throw error; }
  }

  private async stop(id: string): Promise<void> {
    try { await dockerRequest(this.docker, "POST", `/containers/${segment(id)}/stop?t=10`); }
    catch (error) { if (!(error instanceof DockerApiError) || error.status !== 304) throw error; }
  }

  private async waitForHealthy(id: string, type: ManagedResourceType): Promise<void> {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const inspection = await dockerRequest(this.docker, "GET", `/containers/${segment(id)}/json`) as Inspection;
      if (!inspection.State?.Running) throw new Error(`${type} container stopped during startup`);
      const health = inspection.State.Health?.Status;
      if (health === "healthy" || health === undefined) return;
      if (health === "unhealthy") throw new Error(`${type} health check failed`);
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`${type} did not become healthy in time`);
  }

  private async ensurePostgresApplicationRole(id: string, request: ManagedResourceRequest): Promise<void> {
    const user = request.credentials.applicationUser;
    const password = request.credentials.applicationPassword;
    const database = request.credentials.database;
    const roleCommand = `DO \\$\\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${user}') THEN CREATE ROLE ${user} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT; END IF; END \\$\\$;`;
    const databaseCommand = `if psql -tAc "SELECT 1 FROM pg_database WHERE datname = '${database}'" | grep -qx 1; then exit 0; fi; psql -v ON_ERROR_STOP=1 -c "CREATE DATABASE ${database} OWNER ${user}"`;
    const created = await this.docker.request("POST", `/containers/${segment(id)}/exec`, { AttachStdout: true, AttachStderr: true, Env: ["PGPASSWORD=" + request.credentials.adminPassword, "PGUSER=knotplane_admin", "PGDATABASE=postgres"], Cmd: ["sh", "-ec", `psql -v ON_ERROR_STOP=1 -U knotplane_admin -d postgres -c "${roleCommand}"; ${databaseCommand}`] });
    if (created.status >= 300) throw new Error("PostgreSQL application role initialization failed");
    const execId = record(created.body)?.Id;
    if (typeof execId !== "string") throw new Error("PostgreSQL application role initialization did not return an exec ID");
    const started = await this.docker.request("POST", `/exec/${segment(execId)}/start`, { Detach: false, Tty: false });
    if (started.status >= 300) throw new Error("PostgreSQL application role initialization failed");
    const result = await dockerRequest(this.docker, "GET", `/exec/${segment(execId)}/json`) as { ExitCode?: number };
    if (result.ExitCode !== 0) throw new Error("PostgreSQL application role initialization failed");
  }
}
