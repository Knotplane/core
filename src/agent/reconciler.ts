import {
  decodeDockerLogStream,
  DockerApiError,
  dockerRequest,
  type DockerTransport,
} from "./docker.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import {
  ImageDelivery,
  privateGitMirrorOptionsFromEnvironment,
  secretPolicyFromEnvironment,
  TraefikRoutePublisher,
} from "./delivery.ts";
import type { GitHubArchiveReference } from "./github-archive.ts";
import {
  type P0ServiceSource,
  validateP0ImageReference,
  validateP0ServiceSource,
} from "../source-validation.ts";
import type { ServiceExposure, ServiceVolume } from "../control/types.ts";
import {
  buildContainerCreatePayload,
  createContainer,
  startContainer,
  stopContainer,
  waitForContainerReadiness,
  type DockerOperations,
} from "../bundled/runtime/src/lifecycle.ts";
import type { IngressTrafficBatch } from "../shared/ingress-traffic.ts";
import { aggregateIngressTraffic } from "./ingress-traffic.ts";
import { DeployFailure, redactDeployLogs, type DeployDiagnostic } from "../shared/deploy-diagnostics.ts";
import { TunnelOriginTls } from "./tunnel-origin-tls.ts";

export type DesiredState = "running" | "stopped";

export type ServiceSource = P0ServiceSource;

export type ServiceKind = "web" | "bot" | "job";

export type ServiceLimits = {
  cpu?: number;
  memoryMB?: number;
  pids?: number;
};

/** A one-shot command that must succeed before a new revision can start. */
export type PreDeploy = string[];

export type ReconcileRequest = {
  instanceId: string;
  projectId: string;
  environmentId: string;
  serviceId: string;
  revisionId: string;
  /** Stable, environment-local name for a web service. */
  serviceName?: string;
  /** P0A compatibility. New callers use source.kind = image. */
  image?: string;
  source?: ServiceSource;
  kind?: ServiceKind;
  port?: number;
  domains?: string[];
  exposure?: ServiceExposure;
  /** Control supplies this only over the local agent socket. */
  cloudflareTunnel?: { tunnelId: string; token: string };
  env?: Record<string, string>;
  limits?: ServiceLimits;
  preDeploy?: PreDeploy;
  command?: string[];
  volumes?: ServiceVolume[];
  /** Agent-owned public ingress proxy alias; never used for private DNS. */
  publicRouteTarget?: string;
  /** Digest-bound GitHub App tarball staged by the Control service. */
  githubArchive?: GitHubArchiveReference;
  /** Scaling may reuse only an already-deployed primary for this App source. */
  githubAppSource?: boolean;
  desired: DesiredState;
};

export type ReconcileResult = {
  containerId: string | null;
  state: DesiredState;
  image?: string;
  imageDigest?: string | null;
  privateAlias?: boolean;
};

/** A one-shot restart is constrained to one already-owned current container. */
export type RestartRequest = ReconcileRequest & { containerId: string };

type DockerContainer = {
  Id: string;
  Names?: string[];
  Labels?: Record<string, string>;
  State?: string;
  Image?: string;
};

type DockerInspection = {
  Id: string;
  Config?: { Image?: string; Labels?: Record<string, string>; Cmd?: string[] };
  State?: {
    Running?: boolean;
    Status?: string;
    StartedAt?: string;
    ExitCode?: number;
    Health?: { Status?: string };
  };
  NetworkSettings?: {
    Networks?: Record<string, { IPAddress?: string; Aliases?: string[] }>;
  };
};

const labelPrefix = "io.knotplane.";
const managedLabel = `${labelPrefix}managed`;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const environmentKeyPattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const domainPattern =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const privateServiceNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const preDeployMarkerDirectory = "pre-deploy";
const fullCommitShaPattern = /^[a-f0-9]{40}$/;
const archiveDigestPattern = /^[a-f0-9]{64}$/;
const volumeNamePattern = /^[a-z][a-z0-9-]{0,62}$/;
const mountPathPattern = /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;

type PreDeployMarker = {
  status: "running" | "succeeded" | "failed";
  instanceId: string;
  serviceId: string;
  revisionId: string;
};

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function validateReconcileRequest(value: unknown): ReconcileRequest {
  const input = asObject(value);
  if (!input) throw new Error("Request body must be a JSON object");

  const identifiers = [
    "instanceId",
    "projectId",
    "environmentId",
    "serviceId",
    "revisionId",
  ] as const;
  for (const name of identifiers) {
    if (typeof input[name] !== "string" || !uuidPattern.test(input[name])) {
      throw new Error(`${name} must be a UUID`);
    }
  }
  const usingLegacyImage = input.source === undefined;
  const source = validateSource(input.source, input.image);
  if (input.source !== undefined && input.image !== undefined) {
    throw new Error("Provide a source or a legacy image, not both");
  }
  const kind = input.kind ?? (usingLegacyImage ? "bot" : "web");
  if (kind !== "web" && kind !== "bot" && kind !== "job") {
    throw new Error("kind must be web, bot, or job");
  }
  const port = input.port;
  if (
    port !== undefined &&
    (typeof port !== "number" || !Number.isInteger(port) || port < 1 ||
      port > 65_535)
  ) {
    throw new Error("port must be an integer from 1 to 65535");
  }
  if (kind === "web" && port === undefined) {
    throw new Error("web services require a port");
  }
  const domains = validateDomains(input.domains);
  const exposure = validateExposure(input.exposure, kind, domains);
  const cloudflareTunnel = validateCloudflareTunnel(input.cloudflareTunnel, exposure);
  if (kind === "job" && (port !== undefined || domains.length > 0)) {
    throw new Error("job services cannot define a public port or domains");
  }
  if (
    input.serviceName !== undefined &&
    (typeof input.serviceName !== "string" ||
      !privateServiceNamePattern.test(input.serviceName))
  ) {
    throw new Error("serviceName must be a lowercase DNS label");
  }
  if (
    input.publicRouteTarget !== undefined &&
    (typeof input.publicRouteTarget !== "string" ||
      !privateServiceNamePattern.test(input.publicRouteTarget))
  ) {
    throw new Error("publicRouteTarget must be a lowercase DNS label");
  }
  const env = validateEnvironment(input.env);
  const limits = validateLimits(input.limits);
  const preDeploy = validatePreDeploy(input.preDeploy);
  const command = input.command === undefined
    ? undefined
    : validatePreDeploy(input.command);
  if (
    (kind === "job" && !command) || (kind !== "job" && command !== undefined) ||
    (kind === "job" && preDeploy !== undefined)
  ) {
    throw new Error("job services require command and cannot define preDeploy");
  }
  const volumes = validateVolumes(input.volumes);
  const githubArchive = validateGitHubArchive(input.githubArchive, source);
  if (
    input.githubAppSource !== undefined &&
    typeof input.githubAppSource !== "boolean"
  ) {
    throw new Error("githubAppSource is invalid");
  }
  if (input.desired !== "running" && input.desired !== "stopped") {
    throw new Error("desired must be running or stopped");
  }
  return {
    ...input,
    source,
    kind,
    ...(port === undefined ? {} : { port }),
    domains,
    ...(exposure ? { exposure } : {}),
    ...(cloudflareTunnel ? { cloudflareTunnel } : {}),
    env,
    limits,
    ...(preDeploy ? { preDeploy } : {}),
    ...(command ? { command } : {}),
    ...(volumes.length ? { volumes } : {}),
    ...(githubArchive ? { githubArchive } : {}),
    ...(input.githubAppSource === true ? { githubAppSource: true } : {}),
  } as unknown as ReconcileRequest;
}

function validateCloudflareTunnel(value: unknown, exposure: ServiceExposure | undefined): { tunnelId: string; token: string } | undefined {
  if (value === undefined) return undefined;
  if (exposure?.kind !== "cloudflare") throw new Error("cloudflareTunnel is invalid");
  return validateCloudflareConnector(value);
}

export function validateCloudflareConnector(value: unknown): { tunnelId: string; token: string } {
  const tunnel = asObject(value);
  if (!tunnel || typeof tunnel.tunnelId !== "string" || !uuidPattern.test(tunnel.tunnelId) || typeof tunnel.token !== "string" || tunnel.token.length < 1 || tunnel.token.length > 4096 || /[\0\r\n]/.test(tunnel.token) || Object.keys(tunnel).some((key) => key !== "tunnelId" && key !== "token")) throw new Error("cloudflareTunnel is invalid");
  return { tunnelId: tunnel.tunnelId, token: tunnel.token };
}

function validateExposure(value: unknown, kind: ServiceKind, domains: string[]): ServiceExposure | undefined {
  if (value === undefined) return undefined;
  const exposure = asObject(value);
  if (!exposure || kind !== "web") throw new Error("exposure is only supported by web services");
  if (exposure.kind === "traefik" || exposure.kind === "cloudflare") {
    if (Object.keys(exposure).length !== 1 || (exposure.kind === "traefik" && domains.length === 0)) throw new Error("exposure is invalid");
    return { kind: exposure.kind };
  }
  if (exposure.kind !== "direct" || domains.length > 0 || !Number.isInteger(exposure.hostPort) || Number(exposure.hostPort) < 1 || Number(exposure.hostPort) > 65_535) throw new Error("direct exposure is invalid");
  const bindAddress = exposure.bindAddress === undefined ? "127.0.0.1" : exposure.bindAddress;
  if (typeof bindAddress !== "string" || !isIpv4(bindAddress) || Object.keys(exposure).some((key) => key !== "kind" && key !== "hostPort" && key !== "bindAddress")) throw new Error("direct exposure is invalid");
  return { kind: "direct", hostPort: Number(exposure.hostPort), bindAddress };
}

function isIpv4(value: string): boolean {
  const parts = value.split(".");
  return parts.length === 4 && parts.every((part) => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255);
}

function validateVolumes(value: unknown): ServiceVolume[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) {
    throw new Error("volumes must contain up to 16 named volumes");
  }
  const output: ServiceVolume[] = [];
  for (const item of value) {
    const volume = asObject(item);
    if (
      !volume || typeof volume.name !== "string" ||
      !volumeNamePattern.test(volume.name) ||
      typeof volume.mountPath !== "string" ||
      !mountPathPattern.test(volume.mountPath) ||
      volume.mountPath === "/" || volume.mountPath.includes("//") ||
      (volume.readOnly !== undefined && typeof volume.readOnly !== "boolean")
    ) {
      throw new Error("volumes contains an invalid named mount");
    }
    output.push({
      name: volume.name,
      mountPath: volume.mountPath,
      ...(volume.readOnly === true ? { readOnly: true } : {}),
    });
  }
  if (
    new Set(output.map((volume) => volume.name)).size !== output.length ||
    new Set(output.map((volume) => volume.mountPath)).size !== output.length
  ) {
    throw new Error("volumes must use unique names and mount paths");
  }
  return output;
}

function validateGitHubArchive(
  value: unknown,
  source: ServiceSource,
): GitHubArchiveReference | undefined {
  if (value === undefined) return undefined;
  const archive = asObject(value);
  if (
    !archive || typeof archive.id !== "string" ||
    !uuidPattern.test(archive.id) ||
    typeof archive.sha256 !== "string" ||
    !archiveDigestPattern.test(archive.sha256)
  ) {
    throw new Error("githubArchive is invalid");
  }
  if (
    source.kind !== "git" || !source.ref ||
    !fullCommitShaPattern.test(source.ref)
  ) {
    throw new Error(
      "githubArchive requires a Git source pinned to a full commit SHA",
    );
  }
  return { id: archive.id, sha256: archive.sha256 };
}

function validatePreDeploy(value: unknown): PreDeploy | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) {
    throw new Error("preDeploy must contain from 1 to 64 command arguments");
  }
  let length = 0;
  for (const argument of value) {
    if (
      typeof argument !== "string" || argument.length === 0 ||
      argument.length > 1_024 || /[\u0000\r\n]/.test(argument)
    ) {
      throw new Error("preDeploy contains an invalid command argument");
    }
    length += argument.length;
  }
  if (length > 8_192 || value[0].trim().length === 0) {
    throw new Error("preDeploy contains an invalid command argument");
  }
  return [...value];
}

export function validateRestartRequest(value: unknown): RestartRequest {
  const input = asObject(value);
  if (
    !input || typeof input.containerId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(input.containerId)
  ) {
    throw new Error("containerId must identify an existing container");
  }
  const request = validateReconcileRequest(input);
  if (request.desired !== "running") {
    throw new Error("A manual restart requires a running desired state");
  }
  if (request.kind === "job") {
    throw new Error("A one-off Job cannot be restarted");
  }
  return { ...request, containerId: input.containerId };
}

function validateSource(value: unknown, legacyImage: unknown): ServiceSource {
  if (value === undefined) {
    try {
      return { kind: "image", image: validateP0ImageReference(legacyImage) };
    } catch {
      throw new Error("image must be a local Docker image reference");
    }
  }
  try {
    return validateP0ServiceSource(value);
  } catch (failure) {
    const message = failure instanceof Error
      ? failure.message
      : "source is invalid";
    if (message === "Image reference is invalid") {
      throw new Error("source.image must be a local Docker image reference");
    }
    if (message.startsWith("Git URL")) {
      throw new Error(
        "source.url must be a public HTTPS Git URL ending in .git",
      );
    }
    if (message.startsWith("Git ref")) {
      throw new Error("source.ref contains unsupported characters");
    }
    if (message.startsWith("Git subdirectory")) {
      throw new Error("source.subdirectory must stay inside the repository");
    }
    throw failure;
  }
}

function validateDomains(value: unknown): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) || value.length > 20 ||
    value.some((domain) =>
      typeof domain !== "string" || !domainPattern.test(domain)
    )
  ) {
    throw new Error("domains must contain up to 20 valid DNS hostnames");
  }
  return [...new Set(value.map((domain) => domain.toLowerCase()))];
}

function validateEnvironment(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  const environment = asObject(value);
  if (!environment || Object.keys(environment).length > 100) {
    throw new Error("env must contain at most 100 variables");
  }
  for (const [key, item] of Object.entries(environment)) {
    if (
      !environmentKeyPattern.test(key) || typeof item !== "string" ||
      item.length > 16_384 || item.includes("\u0000")
    ) {
      throw new Error("env contains an invalid variable");
    }
  }
  return environment as Record<string, string>;
}

/**
 * Web services always receive a stable private name. A bot only receives one
 * when Control has issued a provider-side RPC declaration. This does not
 * publish a route: it is an alias on the already environment-private Docker
 * network, so RPC never borrows the public ingress path.
 */
function needsPrivateDns(request: ReconcileRequest): boolean {
  if (!request.serviceName) return false;
  if (request.kind === "web") return true;
  const raw = request.env?.KNOTPLANE_RPC;
  if (typeof raw !== "string" || raw.length > 256_000) return false;
  try {
    const rpc = JSON.parse(raw) as Record<string, unknown>;
    const provider = asObject(rpc.provider);
    return rpc.service === request.serviceName && provider !== null &&
      Number.isInteger(provider.port) && Number(provider.port) >= 1024 &&
      Number(provider.port) <= 65_535;
  } catch {
    return false;
  }
}

function validateLimits(value: unknown): ServiceLimits {
  if (value === undefined) return {};
  const limits = asObject(value);
  if (!limits) throw new Error("limits must be an object");
  const cpu = limits.cpu;
  const memoryMB = limits.memoryMB;
  const pids = limits.pids;
  if (
    cpu !== undefined &&
    (typeof cpu !== "number" || !Number.isFinite(cpu) || cpu <= 0 || cpu > 64)
  ) throw new Error("limits.cpu must be between 0 and 64");
  if (
    memoryMB !== undefined &&
    (typeof memoryMB !== "number" || !Number.isInteger(memoryMB) ||
      memoryMB < 16 || memoryMB > 1_048_576)
  ) throw new Error("limits.memoryMB must be an integer from 16 to 1048576");
  if (
    pids !== undefined &&
    (typeof pids !== "number" || !Number.isInteger(pids) || pids < 16 ||
      pids > 1_000_000)
  ) throw new Error("limits.pids must be an integer from 16 to 1000000");
  return limits as ServiceLimits;
}

function labels(
  request: ReconcileRequest,
  imageId?: string,
  imageDigest?: string | null,
): Record<string, string> {
  return {
    [managedLabel]: "true",
    [`${labelPrefix}instance-id`]: request.instanceId,
    [`${labelPrefix}project-id`]: request.projectId,
    [`${labelPrefix}environment-id`]: request.environmentId,
    [`${labelPrefix}service-id`]: request.serviceId,
    [`${labelPrefix}revision-id`]: request.revisionId,
    ...(request.kind === "job" ? { [`${labelPrefix}job-state`]: "v2" } : {}),
    ...(imageId ? { [`${labelPrefix}image-id`]: imageId } : {}),
    ...(imageDigest ? { [`${labelPrefix}image-digest`]: imageDigest } : {}),
  };
}

function hasServiceOwnership(
  labelsToInspect: Record<string, string> | undefined,
  request: ReconcileRequest,
): boolean {
  return labelsToInspect?.[managedLabel] === "true" &&
    labelsToInspect[`${labelPrefix}pre-deploy`] !== "true" &&
    labelsToInspect[`${labelPrefix}console-tunnel`] !== "true" &&
    labelsToInspect[`${labelPrefix}route-policy-proxy`] !== "true" &&
    labelsToInspect[`${labelPrefix}instance-id`] === request.instanceId &&
    labelsToInspect[`${labelPrefix}project-id`] === request.projectId &&
    labelsToInspect[`${labelPrefix}environment-id`] === request.environmentId &&
    labelsToInspect[`${labelPrefix}service-id`] === request.serviceId;
}

function hasPreDeployOwnership(
  labelsToInspect: Record<string, string> | undefined,
  request: ReconcileRequest,
): boolean {
  return labelsToInspect?.[managedLabel] === "true" &&
    labelsToInspect[`${labelPrefix}pre-deploy`] === "true" &&
    labelsToInspect[`${labelPrefix}instance-id`] === request.instanceId &&
    labelsToInspect[`${labelPrefix}project-id`] === request.projectId &&
    labelsToInspect[`${labelPrefix}environment-id`] === request.environmentId &&
    labelsToInspect[`${labelPrefix}service-id`] === request.serviceId &&
    labelsToInspect[`${labelPrefix}revision-id`] === request.revisionId;
}

function serviceMatches(
  labelsToInspect: Record<string, string> | undefined,
  request: ReconcileRequest,
): boolean {
  return labelsToInspect?.[managedLabel] === "true" &&
    labelsToInspect[`${labelPrefix}pre-deploy`] !== "true" &&
    labelsToInspect[`${labelPrefix}console-tunnel`] !== "true" &&
    labelsToInspect[`${labelPrefix}route-policy-proxy`] !== "true" &&
    labelsToInspect[`${labelPrefix}instance-id`] === request.instanceId &&
    labelsToInspect[`${labelPrefix}service-id`] === request.serviceId;
}

export function environmentNetworkName(environmentId: string): string {
  return `knotplane-env-${environmentId}`;
}

export function revisionContainerName(
  serviceId: string,
  revisionId: string,
): string {
  return `knotplane-service-${serviceId}-${revisionId}`;
}

function jsonQuery(value: unknown): string {
  return encodeURIComponent(JSON.stringify(value));
}

function revisionTarget(revisionId: string): string {
  return `knotplane-revision-${revisionId.replaceAll("-", "")}`;
}

function dockerPathSegment(value: string): string {
  return encodeURIComponent(value).replace(/%2F/g, "%2F");
}

function serviceVolumeName(serviceId: string, volumeName: string): string {
  return `knotplane-volume-${serviceId.replaceAll("-", "")}-${volumeName}`;
}

function volumeLabels(
  request: ReconcileRequest,
  volumeName: string,
): Record<string, string> {
  return {
    [managedLabel]: "true",
    [`${labelPrefix}instance-id`]: request.instanceId,
    [`${labelPrefix}project-id`]: request.projectId,
    [`${labelPrefix}environment-id`]: request.environmentId,
    [`${labelPrefix}service-id`]: request.serviceId,
    [`${labelPrefix}volume-name`]: volumeName,
  };
}

function labelsMatch(
  actual: Record<string, string> | undefined,
  expected: Record<string, string>,
): boolean {
  return Object.entries(expected).every(([key, value]) =>
    actual?.[key] === value
  );
}

function jobFinished(state: DockerInspection["State"]): boolean {
  const startedAt = state?.StartedAt;
  // Docker's Go time.Time zero value is year one, not year zero. Treat both
  // forms defensively as never started: an exited container with either must
  // fail closed rather than be recorded as a completed immutable Job.
  const zeroStartedAt = /^(?:0000-00-00|0001-01-01)T00:00:00(?:\.0+)?Z?$/;
  return state?.Status === "exited" && typeof startedAt === "string" &&
    startedAt.length > 0 && !zeroStartedAt.test(startedAt) &&
    typeof state.ExitCode === "number";
}

export class Reconciler {
  private readonly serviceLocks = new Map<string, Promise<void>>();
  private readonly pending = new Map<string, Promise<ReconcileResult>>();
  private readonly docker: DockerTransport;
  private readonly delivery: ImageDelivery;
  private readonly routes: TraefikRoutePublisher;
  private readonly stateDirectory: string;
  private readonly githubArchiveDirectory: string;
  private readonly preDeployTimeoutMs: number;
  private readonly secretPolicy = secretPolicyFromEnvironment();
  private readonly tunnelOriginTls: TunnelOriginTls;
  private connectorPending: Promise<void> | null = null;

  constructor(
    docker: DockerTransport,
    routeDirectory = process.env.KNOTPLANE_ROUTE_DIRECTORY ?? ".data/routes",
    stateDirectory = process.env.DATA_DIR ?? ".data",
    preDeployTimeoutMs = Number.parseInt(
      process.env.KNOTPLANE_PRE_DEPLOY_TIMEOUT_MS ?? "60000",
      10,
    ),
    githubArchiveDirectory = process.env.KNOTPLANE_GITHUB_BUILD_DIRECTORY ??
      join(
        dirname(process.env.AGENT_SOCKET ?? join(stateDirectory, "agent.sock")),
        "github-builds",
      ),
  ) {
    this.docker = docker;
    this.delivery = new ImageDelivery(
      docker,
      privateGitMirrorOptionsFromEnvironment(),
    );
    this.routes = new TraefikRoutePublisher(routeDirectory);
    this.tunnelOriginTls = new TunnelOriginTls({ routeDirectory });
    this.stateDirectory = stateDirectory;
    this.githubArchiveDirectory = githubArchiveDirectory;
    this.preDeployTimeoutMs =
      Number.isSafeInteger(preDeployTimeoutMs) && preDeployTimeoutMs >= 0
        ? preDeployTimeoutMs
        : 60_000;
  }

  reconcile(request: ReconcileRequest): Promise<ReconcileResult> {
    const requestKey = JSON.stringify(request);
    const duplicate = this.pending.get(requestKey);
    if (duplicate) return duplicate;
    const key = `${request.instanceId}:${request.serviceId}`;
    const previous = this.serviceLocks.get(key) ?? Promise.resolve();
    const work = previous.catch(() => undefined).then(() =>
      this.reconcileOne(request)
    );
    const tail = work.then(() => undefined, () => undefined);
    this.serviceLocks.set(key, tail);
    this.pending.set(requestKey, work);
    void tail.finally(() => {
      if (this.serviceLocks.get(key) === tail) this.serviceLocks.delete(key);
    });
    void work.then(
      () => this.pending.delete(requestKey),
      () => this.pending.delete(requestKey),
    );
    return work;
  }

  async ensureCloudflareConnector(tunnel: { tunnelId: string; token: string }): Promise<void> {
    if (this.connectorPending) return this.connectorPending;
    const work = this.ensureCloudflared(tunnel);
    this.connectorPending = work;
    try { await work; } finally { if (this.connectorPending === work) this.connectorPending = null; }
  }

  restart(request: RestartRequest): Promise<ReconcileResult> {
    const requestKey = `restart:${JSON.stringify(request)}`;
    const duplicate = this.pending.get(requestKey);
    if (duplicate) return duplicate;
    const key = `${request.instanceId}:${request.serviceId}`;
    const previous = this.serviceLocks.get(key) ?? Promise.resolve();
    const work = previous.catch(() => undefined).then(() =>
      this.restartOne(request)
    );
    const tail = work.then(() => undefined, () => undefined);
    this.serviceLocks.set(key, tail);
    this.pending.set(requestKey, work);
    void tail.finally(() => {
      if (this.serviceLocks.get(key) === tail) this.serviceLocks.delete(key);
    });
    void work.then(
      () => this.pending.delete(requestKey),
      () => this.pending.delete(requestKey),
    );
    return work;
  }

  async health(): Promise<void> {
    await dockerRequest(this.docker, "GET", "/_ping");
  }

  async logs(
    scope: Pick<
      ReconcileRequest,
      "instanceId" | "projectId" | "environmentId" | "serviceId"
    >,
    requestedTail: number,
  ): Promise<string> {
    for (const [name, value] of Object.entries(scope)) {
      if (!uuidPattern.test(value)) throw new Error(`${name} must be a UUID`);
    }
    const tail = Math.max(
      1,
      Math.min(500, Number.isInteger(requestedTail) ? requestedTail : 200),
    );
    const filters = {
      label: [
        `${managedLabel}=true`,
        `${labelPrefix}service-id=${scope.serviceId}`,
        `${labelPrefix}instance-id=${scope.instanceId}`,
      ],
    };
    const result = await dockerRequest(
      this.docker,
      "GET",
      `/containers/json?all=true&filters=${jsonQuery(filters)}`,
    );
    if (!Array.isArray(result)) {
      throw new Error("Docker returned an invalid container list");
    }
    const candidates = result.map((item) => item as DockerContainer).filter((
      container,
    ) => hasServiceOwnership(container.Labels, scope as ReconcileRequest));
    const container = candidates.find((item) => item.State === "running") ??
      candidates[0];
    if (!container) return "";
    if (!this.docker.requestBuffer) {
      throw new Error("Docker log streaming is unavailable");
    }
    const output = await this.docker.requestBuffer(
      "GET",
      `/containers/${
        dockerPathSegment(container.Id)
      }/logs?stdout=true&stderr=true&timestamps=true&tail=${tail}`,
    );
    if (output.status < 200 || output.status >= 300) {
      throw new Error("Docker could not retrieve container logs");
    }
    return decodeDockerLogStream(output.body).slice(-256_000);
  }

  /** Reads bounded, aggregate-only Traefik access data for the internal Control API. */
  async ingressTraffic(since: number): Promise<IngressTrafficBatch> {
    if (!Number.isSafeInteger(since) || since < 0) {
      throw new Error("Ingress traffic since must be a non-negative epoch timestamp");
    }
    if (!this.docker.requestBuffer) throw new Error("Docker log streaming is unavailable");
    // Docker's logs API accepts whole seconds. Align the exclusive boundary so
    // a caller can resume at `until` without losing its trailing milliseconds.
    const until = Math.floor((Date.now() - 2_000) / 1_000) * 1_000;
    const maximumLookbackMs = 24 * 60 * 60_000;
    const effectiveSince = Math.max(since, until - maximumLookbackMs);
    const sourceTruncated = effectiveSince !== since;
    if (effectiveSince >= until) return { until, truncated: sourceTruncated, rows: [] };

    const ingressId = await this.ingressTrafficContainerId();
    const lineLimit = 2_001;
    let output: { status: number; body: Buffer };
    output = await new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Ingress log collection timed out")), 5_000);
      this.docker.requestBuffer!(
        "GET",
        `/containers/${dockerPathSegment(ingressId)}/logs?stdout=true&stderr=true&timestamps=true&since=${Math.floor(effectiveSince / 1000)}&until=${Math.floor(until / 1000)}&tail=${lineLimit}`,
        undefined,
        undefined,
        1_024 * 1_024,
      ).then(
        (value) => { clearTimeout(timer); resolve(value); },
        (error) => { clearTimeout(timer); reject(error); },
      );
    });
    if (output.status < 200 || output.status >= 300) throw new Error("Docker could not retrieve ingress logs");
    const aggregate = aggregateIngressTraffic(decodeDockerLogStream(output.body), effectiveSince, until, lineLimit);
    return { ...aggregate, truncated: aggregate.truncated || sourceTruncated };
  }

  private async reconcileOne(
    request: ReconcileRequest,
  ): Promise<ReconcileResult> {
    const containers = await this.findServiceContainers(request);

    if (request.desired === "running" && request.cloudflareTunnel) {
      await this.ensureCloudflareConnector(request.cloudflareTunnel);
    }

    if (request.desired === "stopped") {
      if (request.kind === "web" && request.exposure?.kind !== "direct") {
        await this.routes.unpublish(request.serviceId);
      }
      let stoppedId: string | null = null;
      for (const container of containers) {
        const inspection = await this.inspectAndVerify(container.Id, request);
        if (inspection.State?.Running) await this.stop(inspection.Id);
        stoppedId ??= inspection.Id;
      }
      return { containerId: stoppedId, state: "stopped" };
    }

    let container = containers.find((item) =>
      item.Labels?.[`${labelPrefix}revision-id`] === request.revisionId
    );
    const hadCurrentRevision = Boolean(container);
    await this.ensureEnvironmentNetwork(request);
    if (request.kind === "web" && request.exposure?.kind !== "direct") {
      await this.ensureIngressEnvironmentNetwork(request);
    }
    const image = await this.materializeImage(request, container);
    await this.ensureVolumes(request);
    if (request.kind === "job") {
      return this.runJob(
        request,
        container,
        image.image,
        image.imageId,
        image.digest,
      );
    }
    if (!hadCurrentRevision && request.preDeploy) {
      await this.runPreDeploy(request, image.imageId);
    }
    let stoppedBotContainers: string[] = [];
    let stoppedDirectContainers: string[] = [];
    let stoppedVolumeContainers: string[] = [];
    let startedCandidate = false;
    let checkingStartup = false;
    try {
      if (request.kind === "bot") {
        await this.routes.unpublish(request.serviceId);
      }
      // A named volume is persistent across revisions.  Docker would permit
      // two revisions to mount it read-write, so fence every prior revision
      // before a candidate with a writable declaration can start.  The old
      // containers remain available for the catch path below.
      if (this.hasWritableVolume(request)) {
        stoppedVolumeContainers = await this.stopOtherRunningContainers(
          containers,
          request,
          request.revisionId,
        );
      }
      if (request.kind === "bot") {
        stoppedBotContainers = await this.stopOtherRunningContainers(
          containers,
          request,
          request.revisionId,
        );
      }
      // Docker cannot hand a host port from one revision to another. Direct
      // services therefore trade a brief cutover gap for retaining their
      // selected address and port across revisions. The catch path restores
      // the prior revision if the new one cannot become ready.
      if (request.kind === "web" && request.exposure?.kind === "direct") {
        stoppedDirectContainers = await this.stopOtherRunningContainers(
          containers,
          request,
          request.revisionId,
        );
      }
      if (!container) {
        container = await this.createOrFindContainer(
          request,
          image.image,
          image.imageId,
          image.digest,
        );
      }
      const inspection = await this.inspectAndVerify(container.Id, request);
      if (inspection.Config?.Image !== image.image) {
        throw new Error(
          "Service image differs from the existing container. Create a new deployment revision before changing images.",
        );
      }
      if (!inspection.State?.Running) {
        checkingStartup = true;
        await this.start(inspection.Id);
        startedCandidate = true;
      }
      await this.waitForReadiness(inspection.Id, request);
      checkingStartup = false;
      if (request.kind === "web" && request.exposure?.kind === "direct") {
        await this.routes.unpublish(request.serviceId, false);
      }
      if (request.kind === "web" && request.exposure?.kind !== "direct" && (request.domains?.length ?? 0) > 0) {
        await this.routes.publish({
          serviceId: request.serviceId,
          hostnames: request.domains ?? [],
          port: request.port as number,
          target: request.publicRouteTarget ??
            revisionTarget(request.revisionId),
          ...(process.env.KNOTPLANE_ACME_RESOLVER
            ? { certificateResolver: process.env.KNOTPLANE_ACME_RESOLVER }
            : {}),
          ...(process.env.KNOTPLANE_DNS01_PREVIEW_SUFFIX
            ? { dns01PreviewSuffix: process.env.KNOTPLANE_DNS01_PREVIEW_SUFFIX }
            : {}),
        });
        await this.stopOtherRunningContainers(
          containers,
          request,
          request.revisionId,
        );
      } else if (request.kind === "web" && request.exposure?.kind !== "direct") {
        await this.routes.unpublish(request.serviceId);
        await this.stopOtherRunningContainers(
          containers,
          request,
          request.revisionId,
        );
      }
      return {
        containerId: inspection.Id,
        state: "running",
        image: image.image,
        imageDigest: image.digest,
        ...(needsPrivateDns(request)
          ? { privateAlias: this.hasPrivateAlias(inspection, request) }
          : {}),
      };
    } catch (error) {
      if (startedCandidate && container) {
        await this.stop(container.Id).catch(() => undefined);
      }
      if (request.kind === "bot") {
        await this.restartContainers(stoppedBotContainers);
      }
      if (request.kind === "web" && request.exposure?.kind === "direct") {
        await this.restartContainers(stoppedDirectContainers);
      }
      if (stoppedVolumeContainers.length > 0) {
        await this.restartContainers(stoppedVolumeContainers);
      }
      if (
        request.kind === "web" && !hadCurrentRevision && !startedCandidate &&
        container
      ) await this.stop(container.Id).catch(() => undefined);
      if (checkingStartup && container) {
        const failure = await this.failureDiagnostic(request, container.Id, "startup", error);
        if (failure) throw failure;
      }
      throw error;
    }
  }

  private async failureDiagnostic(
    request: ReconcileRequest,
    containerId: string,
    stage: DeployDiagnostic["stage"],
    error: unknown,
  ): Promise<DeployFailure | undefined> {
    if (!this.docker.requestBuffer) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        this.docker.requestBuffer(
          "GET",
          `/containers/${dockerPathSegment(containerId)}/logs?stdout=true&stderr=true&timestamps=true&tail=50`,
          undefined, undefined, 128 * 1024,
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Diagnostic timed out")), 750);
          timer.unref();
        }),
      ]);
      if (response.status < 200 || response.status >= 300) return;
      const logs = redactDeployLogs(decodeDockerLogStream(response.body), Object.values(request.env ?? {}));
      if (logs) return new DeployFailure(error instanceof Error ? error.message : "Deployment failed", { stage, logs });
    } catch {
      // Diagnostics must not override the original deployment failure.
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * A marker is intentionally created before Docker work begins. If the agent
   * dies while a command is running, a future reconcile fails closed instead
   * of running a migration-like command a second time.
   */
  private preDeployMarkerPath(request: ReconcileRequest): string {
    return join(
      this.stateDirectory,
      preDeployMarkerDirectory,
      `${request.instanceId}-${request.serviceId}-${request.revisionId}.json`,
    );
  }

  private readPreDeployMarker(
    request: ReconcileRequest,
  ): PreDeployMarker | null {
    const path = this.preDeployMarkerPath(request);
    if (!existsSync(path)) return null;
    try {
      const marker = JSON.parse(readFileSync(path, "utf8")) as Partial<
        PreDeployMarker
      >;
      if (
        (marker.status !== "running" && marker.status !== "succeeded" &&
          marker.status !== "failed") ||
        marker.instanceId !== request.instanceId ||
        marker.serviceId !== request.serviceId ||
        marker.revisionId !== request.revisionId
      ) throw new Error("invalid marker");
      return marker as PreDeployMarker;
    } catch {
      throw new Error("Pre-deploy did not complete safely");
    }
  }

  private createPreDeployMarker(request: ReconcileRequest): void {
    const directory = join(this.stateDirectory, preDeployMarkerDirectory);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const marker: PreDeployMarker = {
      status: "running",
      instanceId: request.instanceId,
      serviceId: request.serviceId,
      revisionId: request.revisionId,
    };
    try {
      writeFileSync(this.preDeployMarkerPath(request), JSON.stringify(marker), {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
    } catch {
      throw new Error("Pre-deploy did not complete safely");
    }
  }

  private updatePreDeployMarker(
    request: ReconcileRequest,
    status: "succeeded" | "failed",
  ): void {
    const marker: PreDeployMarker = {
      status,
      instanceId: request.instanceId,
      serviceId: request.serviceId,
      revisionId: request.revisionId,
    };
    try {
      writeFileSync(this.preDeployMarkerPath(request), JSON.stringify(marker), {
        encoding: "utf8",
        mode: 0o600,
        flag: "w",
      });
    } catch {
      throw new Error("Pre-deploy did not complete safely");
    }
  }

  private async runPreDeploy(
    request: ReconcileRequest,
    imageId: string,
  ): Promise<void> {
    const marker = this.readPreDeployMarker(request);
    if (marker) {
      await this.cleanupPreDeployContainers(request);
      if (marker.status === "succeeded") return;
      throw new Error("Pre-deploy did not complete safely");
    }
    this.createPreDeployMarker(request);
    let containerId: string | null = null;
    try {
      const networkName = environmentNetworkName(request.environmentId);
      const environment = Object.entries(request.env ?? {}).map((
        [key, value],
      ) => `${key}=${value}`);
      const created = await dockerRequest(
        this.docker,
        "POST",
        "/containers/create",
        {
          Image: imageId,
          Entrypoint: request.preDeploy,
          Cmd: [],
          ...(environment.length > 0 ? { Env: environment } : {}),
          Labels: {
            ...labels(request, imageId),
            [`${labelPrefix}pre-deploy`]: "true",
          },
          HostConfig: {
            NetworkMode: networkName,
            RestartPolicy: { Name: "no" },
            ...(this.mounts(request).length
              ? { Mounts: this.mounts(request) }
              : {}),
            ...(request.limits?.cpu
              ? { NanoCpus: Math.round(request.limits.cpu * 1_000_000_000) }
              : {}),
            ...(request.limits?.memoryMB
              ? { Memory: request.limits.memoryMB * 1024 * 1024 }
              : {}),
            ...(request.limits?.pids ? { PidsLimit: request.limits.pids } : {}),
          },
          NetworkingConfig: { EndpointsConfig: { [networkName]: {} } },
        },
      ) as { Id?: unknown };
      if (typeof created.Id !== "string") {
        throw new Error("Pre-deploy did not complete safely");
      }
      containerId = created.Id;
      await dockerRequest(
        this.docker,
        "POST",
        `/containers/${dockerPathSegment(containerId)}/start`,
      );
      const deadline = Date.now() + this.preDeployTimeoutMs;
      for (;;) {
        const inspection = await dockerRequest(
          this.docker,
          "GET",
          `/containers/${dockerPathSegment(containerId)}/json`,
        ) as DockerInspection;
        if (!inspection.State?.Running) {
          if (inspection.State?.ExitCode === 0) {
            this.updatePreDeployMarker(request, "succeeded");
            return;
          }
          throw new Error("Pre-deploy did not complete safely");
        }
        if (Date.now() >= deadline) {
          throw new Error("Pre-deploy did not complete safely");
        }
        await new Promise<void>((resolve) =>
          setTimeout(resolve, Math.min(250, Math.max(1, deadline - Date.now())))
        );
      }
    } catch {
      this.updatePreDeployMarker(request, "failed");
      const error = new Error("Pre-deploy did not complete safely");
      // Docker deletes the one-shot container (and its logs) in finally.
      const diagnostic = containerId && await this.failureDiagnostic(request, containerId, "pre-deploy", error);
      throw diagnostic || error;
    } finally {
      if (containerId) {
        await this.docker.request(
          "DELETE",
          `/containers/${dockerPathSegment(containerId)}?force=true&v=true`,
        ).catch(() => undefined);
      }
    }
  }

  /** Remove only abandoned command containers that still have this exact scope. */
  private async cleanupPreDeployContainers(
    request: ReconcileRequest,
  ): Promise<void> {
    const filters = {
      label: [
        `${managedLabel}=true`,
        `${labelPrefix}pre-deploy=true`,
        `${labelPrefix}instance-id=${request.instanceId}`,
        `${labelPrefix}service-id=${request.serviceId}`,
        `${labelPrefix}revision-id=${request.revisionId}`,
      ],
    };
    try {
      const listed = await dockerRequest(
        this.docker,
        "GET",
        `/containers/json?all=true&filters=${jsonQuery(filters)}`,
      );
      if (!Array.isArray(listed)) return;
      for (const item of listed) {
        const container = item as DockerContainer;
        if (!hasPreDeployOwnership(container.Labels, request)) continue;
        await this.docker.request(
          "DELETE",
          `/containers/${dockerPathSegment(container.Id)}?force=true&v=true`,
        ).catch(() => undefined);
      }
    } catch {
      // The durable marker remains fail-closed if Docker is temporarily unavailable.
    }
  }

  private async restartOne(request: RestartRequest): Promise<ReconcileResult> {
    const containers = await this.findServiceContainers(request);
    const candidate = containers.find((item) =>
      item.Id === request.containerId
    );
    if (
      !candidate ||
      candidate.Labels?.[`${labelPrefix}revision-id`] !== request.revisionId
    ) {
      throw new Error(
        "The running container is no longer the current managed revision",
      );
    }
    const inspection = await this.inspectAndVerify(candidate.Id, request);
    if (!inspection.State?.Running) {
      throw new Error(
        "The service container is not running and cannot be restarted",
      );
    }
    await this.stop(inspection.Id);
    try {
      await this.start(inspection.Id);
      await this.waitForReadiness(inspection.Id, request);
      if (request.kind === "web" && (request.domains?.length ?? 0) > 0) {
        await this.routes.publish({
          serviceId: request.serviceId,
          hostnames: request.domains ?? [],
          port: request.port as number,
          target: request.publicRouteTarget ??
            revisionTarget(request.revisionId),
          ...(process.env.KNOTPLANE_ACME_RESOLVER
            ? { certificateResolver: process.env.KNOTPLANE_ACME_RESOLVER }
            : {}),
          ...(process.env.KNOTPLANE_DNS01_PREVIEW_SUFFIX
            ? { dns01PreviewSuffix: process.env.KNOTPLANE_DNS01_PREVIEW_SUFFIX }
            : {}),
        });
      } else if (request.kind === "web" && request.exposure?.kind !== "direct") {
        await this.routes.unpublish(request.serviceId);
      }
      return {
        containerId: inspection.Id,
        state: "running",
        ...(needsPrivateDns(request)
          ? { privateAlias: this.hasPrivateAlias(inspection, request) }
          : {}),
      };
    } catch (error) {
      await this.stop(inspection.Id).catch(() => undefined);
      throw error;
    }
  }

  private async findServiceContainers(
    request: ReconcileRequest,
  ): Promise<DockerContainer[]> {
    const filters = {
      label: [
        `${managedLabel}=true`,
        `${labelPrefix}instance-id=${request.instanceId}`,
        `${labelPrefix}service-id=${request.serviceId}`,
      ],
    };
    const result = await dockerRequest(
      this.docker,
      "GET",
      `/containers/json?all=true&filters=${jsonQuery(filters)}`,
    );
    if (!Array.isArray(result)) {
      throw new Error("Docker returned an invalid container list");
    }
    return result.map((item) => item as DockerContainer).filter((container) =>
      serviceMatches(container.Labels, request)
    );
  }

  private hasPrivateAlias(
    inspection: DockerInspection,
    request: ReconcileRequest,
  ): boolean {
    if (!request.serviceName) return false;
    const aliases = inspection.NetworkSettings?.Networks
      ?.[environmentNetworkName(request.environmentId)]?.Aliases;
    return Array.isArray(aliases) &&
      aliases.includes(`${request.serviceName}.knotplane.internal`);
  }

  private async inspectAndVerify(
    id: string,
    request: ReconcileRequest,
  ): Promise<DockerInspection> {
    const inspection = await dockerRequest(
      this.docker,
      "GET",
      `/containers/${dockerPathSegment(id)}/json`,
    ) as DockerInspection;
    if (!hasServiceOwnership(inspection.Config?.Labels, request)) {
      throw new Error(
        "Refusing to operate on a container whose Knotplane ownership labels do not match",
      );
    }
    return inspection;
  }

  private async ensureEnvironmentNetwork(
    request: ReconcileRequest,
  ): Promise<void> {
    const name = environmentNetworkName(request.environmentId);
    try {
      const network = await dockerRequest(
        this.docker,
        "GET",
        `/networks/${dockerPathSegment(name)}`,
      ) as { Labels?: Record<string, string> };
      const networkLabels = network.Labels;
      if (
        networkLabels?.[managedLabel] !== "true" ||
        networkLabels[`${labelPrefix}instance-id`] !== request.instanceId ||
        networkLabels[`${labelPrefix}environment-id`] !== request.environmentId
      ) {
        throw new Error(
          "A Docker network with this Knotplane environment name has conflicting ownership labels",
        );
      }
      return;
    } catch (error) {
      if (!(error instanceof DockerApiError) || error.status !== 404) {
        throw error;
      }
    }

    const networkLabels = {
      [managedLabel]: "true",
      [`${labelPrefix}instance-id`]: request.instanceId,
      [`${labelPrefix}project-id`]: request.projectId,
      [`${labelPrefix}environment-id`]: request.environmentId,
    };
    try {
      await dockerRequest(this.docker, "POST", "/networks/create", {
        Name: name,
        Driver: "bridge",
        Internal: false,
        Attachable: false,
        Labels: networkLabels,
      });
    } catch (error) {
      if (!(error instanceof DockerApiError) || error.status !== 409) {
        throw error;
      }
      const network = await dockerRequest(
        this.docker,
        "GET",
        `/networks/${dockerPathSegment(name)}`,
      ) as { Labels?: Record<string, string> };
      if (
        network.Labels?.[managedLabel] !== "true" ||
        network.Labels[`${labelPrefix}instance-id`] !== request.instanceId ||
        network.Labels[`${labelPrefix}environment-id`] !== request.environmentId
      ) {
        throw new Error(
          "A Docker network with this Knotplane environment name has conflicting ownership labels",
        );
      }
    }
  }

  private async ensureIngressEnvironmentNetwork(
    request: ReconcileRequest,
  ): Promise<void> {
    const ingressId = await this.ingressContainerId();
    const networkName = environmentNetworkName(request.environmentId);
    try {
      await dockerRequest(
        this.docker,
        "POST",
        `/networks/${networkName}/connect`,
        { Container: ingressId },
      );
    } catch (error) {
      if (
        !(error instanceof DockerApiError) ||
        (error.status !== 403 && error.status !== 409 && error.status !== 500)
      ) throw error;
      const network = await dockerRequest(
        this.docker,
        "GET",
        `/networks/${networkName}`,
      ) as { Containers?: Record<string, unknown> };
      if (!network.Containers || !(ingressId in network.Containers)) {
        throw error;
      }
    }
  }

  private async ingressContainerId(): Promise<string> {
    const composeProject = process.env.KNOTPLANE_COMPOSE_PROJECT;
    if (
      !composeProject || !/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(composeProject)
    ) {
      throw new Error(
        "KNOTPLANE_COMPOSE_PROJECT must identify this Knotplane Compose project",
      );
    }
    const ingressFilters = {
      label: [
        "com.docker.compose.service=ingress",
        `com.docker.compose.project=${composeProject}`,
      ],
    };
    const ingress = await dockerRequest(
      this.docker,
      "GET",
      `/containers/json?all=true&filters=${jsonQuery(ingressFilters)}`,
    ) as DockerContainer[];
    if (ingress.length !== 1) {
      throw new Error("Expected exactly one Knotplane ingress container");
    }
    return ingress[0].Id;
  }

  /** Reject a stopped or pre-privacy-filter ingress rather than reporting a false empty batch. */
  private async ingressTrafficContainerId(): Promise<string> {
    const ingressId = await this.ingressContainerId();
    const inspected = await dockerRequest(
      this.docker,
      "GET",
      `/containers/${dockerPathSegment(ingressId)}/json`,
    ) as DockerInspection;
    if (!inspected.State?.Running) throw new Error("Knotplane ingress is not running");
    const command = inspected.Config?.Cmd;
    const required = [
      "--accesslog.format=json",
      "--accesslog.fields.defaultmode=drop",
      "--accesslog.fields.headers.defaultmode=drop",
      "--accesslog.fields.names.RouterName=keep",
      "--accesslog.fields.names.DownstreamStatus=keep",
      "--accesslog.fields.names.DownstreamContentSize=keep",
      "--accesslog.fields.names.Duration=keep",
    ];
    if (!Array.isArray(command) || required.some((flag) => !command.includes(flag))) {
      throw new Error("Knotplane ingress does not have the required privacy-filtered access log configuration");
    }
    return ingressId;
  }

  private async createOrFindContainer(
    request: ReconcileRequest,
    image: string,
    imageId: string,
    imageDigest: string | null,
  ): Promise<DockerContainer> {
    const name = revisionContainerName(request.serviceId, request.revisionId);
    const networkName = environmentNetworkName(request.environmentId);
    const env = Object.entries(request.env ?? {}).map(([key, value]) =>
      `${key}=${value}`
    );
    const endpoints: Record<string, { Aliases?: string[] }> = {
      [networkName]: needsPrivateDns(request)
        ? {
          Aliases: [
            revisionTarget(request.revisionId),
            ...(request.serviceName
              ? [`${request.serviceName}.knotplane.internal`]
              : []),
          ],
        }
        : {},
    };
    try {
      const containerId = await createContainer(this.runtimeOperations(), name,
        buildContainerCreatePayload({
          image,
          kind: request.kind,
          command: request.command,
          env,
          labels: labels(request, imageId, imageDigest),
          networkName,
          endpoints,
          mounts: this.mounts(request),
          limits: request.limits,
          ...(request.exposure?.kind === "direct" ? {
            publishedPort: {
              containerPort: request.port as number,
              hostPort: request.exposure.hostPort,
              bindAddress: request.exposure.bindAddress,
            },
          } : {}),
        }));
      return {
        Id: containerId,
        Labels: labels(request, imageId, imageDigest),
        Image: image,
      };
    } catch (error) {
      if (!(error instanceof DockerApiError) || error.status !== 409) {
        throw error;
      }
      const containers = await this.findServiceContainers(request);
      const existing = containers.find((item) =>
        item.Labels?.[`${labelPrefix}revision-id`] === request.revisionId
      );
      if (!existing) {
        throw new Error(
          "Container name conflict is not owned by this service revision",
        );
      }
      return existing;
    }
  }

  /** A host owns one remotely managed connector shared by all Cloudflare routes. */
  private async ensureCloudflared(tunnel: { tunnelId: string; token: string }): Promise<void> {
    const tls = await this.tunnelOriginTls.ensure();
    const tokenFingerprint = createHash("sha256").update(tunnel.token).digest("hex");
    const filters = { label: [`${labelPrefix}cloudflared=true`] };
    const listed = await dockerRequest(this.docker, "GET", `/containers/json?all=true&filters=${jsonQuery(filters)}`) as DockerContainer[];
    const current = listed.find((item) => item.Labels?.[`${labelPrefix}cloudflared`] === "true");
    if (
      current?.Labels?.[`${labelPrefix}cloudflared-token`] === tokenFingerprint &&
      current.Labels?.[`${labelPrefix}cloudflared-origin-tls`] === "v1" &&
      current.Labels?.[`${labelPrefix}cloudflared-origin-ca-version`] === tls.connectorVersion &&
      current.State === "running"
    ) {
      await this.tunnelOriginTls.cleanup();
      return;
    }
    if (current) await dockerRequest(this.docker, "DELETE", `/containers/${dockerPathSegment(current.Id)}?force=true`);
    const network = process.env.KNOTPLANE_MANAGEMENT_NETWORK ?? `${process.env.KNOTPLANE_COMPOSE_PROJECT ?? "knotplane"}_management`;
    const image = process.env.KNOTPLANE_CLOUDFLARED_IMAGE;
    if (!image || !/^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/i.test(image)) {
      throw new Error("KNOTPLANE_CLOUDFLARED_IMAGE must be an immutable image digest");
    }
    const created = await dockerRequest(this.docker, "POST", "/containers/create?name=knotplane-cloudflared", {
      Image: image,
      Cmd: ["tunnel", "--no-autoupdate", "run", "--token", tunnel.token],
      Labels: {
        [`${labelPrefix}managed`]: "true",
        [`${labelPrefix}cloudflared`]: "true",
        [`${labelPrefix}cloudflared-tunnel-id`]: tunnel.tunnelId,
        [`${labelPrefix}cloudflared-token`]: tokenFingerprint,
        [`${labelPrefix}cloudflared-origin-tls`]: "v1",
        [`${labelPrefix}cloudflared-origin-ca-version`]: tls.connectorVersion,
      },
      HostConfig: {
        NetworkMode: network,
        RestartPolicy: { Name: "unless-stopped" },
        Mounts: [{
          Type: "volume",
          Source: process.env.KNOTPLANE_TUNNEL_CA_VOLUME ?? `${process.env.KNOTPLANE_COMPOSE_PROJECT ?? "knotplane"}_tunnel-ca`,
          Target: "/etc/cloudflared/tunnel-ca",
          ReadOnly: true,
        }],
      },
      NetworkingConfig: { EndpointsConfig: { [network]: {} } },
    }) as { Id?: unknown };
    if (typeof created.Id !== "string" || !created.Id) throw new Error("Docker did not create the Cloudflare connector");
    await dockerRequest(this.docker, "POST", `/containers/${dockerPathSegment(created.Id)}/start`);
    if (tls.activationRequired && await this.tunnelOriginTls.activate()) {
      await this.ensureCloudflared(tunnel);
      return;
    }
    await this.tunnelOriginTls.cleanup();
  }

  /** Jobs are immutable one-shot containers. A terminal revision is never
   * started again by an Agent retry, so an operator must create a new revision
   * to repeat side effects. */
  private async runJob(
    request: ReconcileRequest,
    existing: DockerContainer | undefined,
    image: string,
    imageId: string,
    imageDigest: string | null,
  ): Promise<ReconcileResult> {
    const container = existing ??
      await this.createOrFindContainer(request, image, imageId, imageDigest);
    const inspection = await this.inspectAndVerify(container.Id, request);
    const state = inspection.State;
    // Docker reports ExitCode=0 for a never-started container. Only an exited
    // container with a real StartedAt proves this immutable Job ran.
    if (jobFinished(state)) {
      if (state?.ExitCode === 0) {
        return {
          containerId: inspection.Id,
          state: "stopped",
          image,
          imageDigest,
        };
      }
      throw new Error("Job did not complete successfully");
    }
    if (state?.Status === "created") {
      // A pre-v2 Agent could mark a created Job successful from its default
      // ExitCode. Refuse that old ambiguous container rather than executing a
      // delayed side effect after an upgrade.
      if (inspection.Config?.Labels?.[`${labelPrefix}job-state`] !== "v2") {
        throw new Error(
          "Job was created by an incompatible Agent and will not be started automatically",
        );
      }
      await this.start(inspection.Id);
    } else if (!state?.Running || state.Status !== "running") {
      throw new Error("Job container is in an invalid non-terminal state");
    }
    const deadline = Date.now() + this.preDeployTimeoutMs;
    for (;;) {
      const current = await this.inspectAndVerify(container.Id, request);
      if (jobFinished(current.State)) {
        if (current.State?.ExitCode === 0) {
          return {
            containerId: current.Id,
            state: "stopped",
            image,
            imageDigest,
          };
        }
        throw new Error("Job did not complete successfully");
      }
      if (!current.State?.Running || current.State.Status !== "running") {
        throw new Error(
          "Job container left its running state without a terminal result",
        );
      }
      if (Date.now() >= deadline) {
        await this.stop(container.Id).catch(() => undefined);
        throw new Error("Job did not complete before its timeout");
      }
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(250, Math.max(1, deadline - Date.now())))
      );
    }
  }

  /**
   * Volumes belong to one service ID, never a revision.  This lets a new
   * revision reuse its state while rejecting a pre-existing Docker volume
   * whose ownership labels do not match this Knotplane instance.
   */
  private async ensureVolumes(request: ReconcileRequest): Promise<void> {
    for (const volume of request.volumes ?? []) {
      const name = serviceVolumeName(request.serviceId, volume.name);
      const expected = volumeLabels(request, volume.name);
      try {
        const existing = await dockerRequest(
          this.docker,
          "GET",
          `/volumes/${dockerPathSegment(name)}`,
        ) as { Labels?: Record<string, string> };
        if (!labelsMatch(existing.Labels, expected)) {
          throw new Error(
            "A Docker volume with this Knotplane service name has conflicting ownership labels",
          );
        }
        continue;
      } catch (error) {
        if (!(error instanceof DockerApiError) || error.status !== 404) {
          throw error;
        }
      }
      try {
        await dockerRequest(this.docker, "POST", "/volumes/create", {
          Name: name,
          Labels: expected,
        });
      } catch (error) {
        if (!(error instanceof DockerApiError) || error.status !== 409) {
          throw error;
        }
        const existing = await dockerRequest(
          this.docker,
          "GET",
          `/volumes/${dockerPathSegment(name)}`,
        ) as { Labels?: Record<string, string> };
        if (!labelsMatch(existing.Labels, expected)) {
          throw new Error(
            "A Docker volume with this Knotplane service name has conflicting ownership labels",
          );
        }
      }
    }
  }

  private mounts(
    request: ReconcileRequest,
  ): Array<
    { Type: "volume"; Source: string; Target: string; ReadOnly: boolean }
  > {
    return (request.volumes ?? []).map((volume) => ({
      Type: "volume",
      Source: serviceVolumeName(request.serviceId, volume.name),
      Target: volume.mountPath,
      ReadOnly: volume.readOnly === true,
    }));
  }

  private hasWritableVolume(request: ReconcileRequest): boolean {
    return (request.volumes ?? []).some((volume) => volume.readOnly !== true);
  }

  private async materializeImage(
    request: ReconcileRequest,
    existing?: DockerContainer,
  ): Promise<{ image: string; imageId: string; digest: string | null }> {
    const delivery = this.secretPolicy
      ? this.delivery.scoped({
        registryCredentials: this.secretPolicy.credentials(request.serviceId),
        buildSecrets: this.secretPolicy.buildSecrets(request.serviceId),
      })
      : this.delivery;
    if (existing && existing.Labels?.[`${labelPrefix}image-id`]) {
      const inspection = await this.inspectAndVerify(existing.Id, request);
      const pinnedImage = inspection.Config?.Image;
      if (typeof pinnedImage !== "string" || pinnedImage.length === 0) {
        throw new Error(
          "Existing service revision has no pinned image reference",
        );
      }
      return delivery.inspect(pinnedImage);
    }
    const source = request.source;
    if (!source && request.image) return delivery.inspect(request.image);
    if (!source) throw new Error("A service source is required");
    if (source.kind === "image") {
      try {
        return await delivery.inspect(source.image);
      } catch (error) {
        if (!(error instanceof DockerApiError) || error.status !== 404) {
          throw error;
        }
        return delivery.pull(source.image);
      }
    }
    const build = {
      repository: source.url,
      ref: source.ref ?? "HEAD",
      ...(source.subdirectory ? { subdirectory: source.subdirectory } : {}),
      image:
        `knotplane-build-${request.serviceId}-${request.revisionId}:latest`,
    };
    if (request.githubArchive) {
      return delivery.buildFromGitHubArchive(
        build,
        this.githubArchiveDirectory,
        request.githubArchive,
      );
    }
    if (delivery.usesApprovedPrivateGit(source.url)) {
      return delivery.buildFromApprovedPrivateGit(build);
    }
    return delivery.buildFromTrustedGit(build);
  }

  private async stopOtherRunningContainers(
    containers: DockerContainer[],
    request: ReconcileRequest,
    activeRevision: string,
  ): Promise<string[]> {
    const stopped: string[] = [];
    for (const container of containers) {
      if (container.Labels?.[`${labelPrefix}revision-id`] === activeRevision) {
        continue;
      }
      const inspection = await this.inspectAndVerify(container.Id, request);
      if (inspection.State?.Running) {
        await this.stop(inspection.Id);
        stopped.push(inspection.Id);
      }
    }
    return stopped;
  }

  private async restartContainers(ids: string[]): Promise<void> {
    for (const id of ids) await this.start(id).catch(() => undefined);
  }

  private async waitForReadiness(
    id: string,
    request: ReconcileRequest,
  ): Promise<void> {
    await waitForContainerReadiness(this.runtimeOperations(), id, {
      web: request.kind === "web" && request.port !== undefined,
      probe: request.kind === "web" && request.port !== undefined && request.exposure?.kind !== "direct"
        ? () => this.probeServicePort(request, request.port!)
        : undefined,
    });
  }

  private async probeServicePort(
    request: ReconcileRequest,
    port: number,
  ): Promise<void> {
    const ingressId = await this.ingressContainerId();
    const target = revisionTarget(request.revisionId);
    const created = await this.docker.request(
      "POST",
      `/containers/${dockerPathSegment(ingressId)}/exec`,
      {
        AttachStdout: true,
        AttachStderr: true,
        Cmd: ["/usr/bin/nc", "-z", "-w", "2", target, String(port)],
      },
    );
    if (created.status < 200 || created.status >= 300) {
      throw new Error("Could not create ingress readiness probe");
    }
    const execId = asObject(created.body)?.Id;
    if (typeof execId !== "string") {
      throw new Error("Ingress readiness probe did not return an exec ID");
    }
    const started = await this.docker.request(
      "POST",
      `/exec/${dockerPathSegment(execId)}/start`,
      { Detach: false, Tty: false },
    );
    if (started.status < 200 || started.status >= 300) {
      throw new Error("Ingress readiness probe failed to start");
    }
    const completed = await dockerRequest(
      this.docker,
      "GET",
      `/exec/${dockerPathSegment(execId)}/json`,
    ) as { ExitCode?: unknown };
    if (completed.ExitCode !== 0) {
      throw new Error("Ingress TCP readiness probe failed");
    }
  }

  private async start(id: string): Promise<void> {
    await startContainer(this.runtimeOperations(), id);
  }

  private async stop(id: string): Promise<void> {
    await stopContainer(this.runtimeOperations(), id);
  }

  private runtimeOperations(): DockerOperations {
    return {
      request: (method, path, body) => dockerRequest(this.docker, method, path, body),
      hasStatus: (error, status) => error instanceof DockerApiError && error.status === status,
    };
  }
}
