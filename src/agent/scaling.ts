import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dockerRequest, type DockerTransport } from "./docker.ts";
import { TraefikRoutePublisher } from "./delivery.ts";
import {
  environmentNetworkName,
  Reconciler,
  type ReconcileRequest,
  validateReconcileRequest,
} from "./reconciler.ts";

const labelPrefix = "io.knotplane.";
const managedLabel = `${labelPrefix}managed`;
const scaleLabel = `${labelPrefix}scale-replica`;
const proxyLabel = `${labelPrefix}scale-proxy`;
const maxReplicas = 16;
const maxIdleMs = 30 * 24 * 60 * 60 * 1_000;
const defaultWakeTimeoutMs = 30_000;
const defaultWakeConcurrency = 16;
const defaultAutoscaleCooldownMs = 60_000;

type AutoscalePolicy = {
  targetCpuPercent?: number;
  targetConcurrency?: number;
  cooldownMs: number;
};

type ReadinessClock = {
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
};

type DockerContainer = {
  Id: string;
  State?: string;
  Labels?: Record<string, string>;
  Config?: { Image?: string; Env?: string[]; Labels?: Record<string, string> };
};

type StoredPolicy = {
  request: Omit<ReconcileRequest, "env">;
  replicas: number;
  minReplicas: number;
  maxReplicas: number;
  idleMs: number | null;
  wakeTimeoutMs: number;
  wakeConcurrency: number;
  autoscale: AutoscalePolicy | null;
  lastAccessAt: number;
  lastScaledAt: number;
  activeRequests: number;
  idleStopped: boolean;
  token: string;
};

type State = { version: 1; policies: Record<string, StoredPolicy> };

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function serviceLabel(request: ReconcileRequest): Record<string, string> {
  return {
    [managedLabel]: "true",
    [`${labelPrefix}instance-id`]: request.instanceId,
    [`${labelPrefix}project-id`]: request.projectId,
    [`${labelPrefix}environment-id`]: request.environmentId,
    [`${labelPrefix}service-id`]: request.serviceId,
    [`${labelPrefix}revision-id`]: request.revisionId,
  };
}

function target(request: ReconcileRequest): string {
  return `knotplane-revision-${request.revisionId.replaceAll("-", "")}`;
}

function proxyName(serviceId: string): string {
  return `knotplane-wake-${serviceId.replaceAll("-", "")}`;
}

function replicaName(request: ReconcileRequest, index: number): string {
  return `knotplane-service-${request.serviceId}-${request.revisionId}-r${index}`;
}

function pathSegment(value: string): string {
  return encodeURIComponent(value).replace(/%2F/g, "%2F");
}

function query(value: unknown): string {
  return encodeURIComponent(JSON.stringify(value));
}

function validReplicas(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > maxReplicas)
    throw new Error(`replicas must be an integer from 0 to ${maxReplicas}`);
  return value as number;
}

function validIdle(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || (value as number) < 30_000 || (value as number) > maxIdleMs)
    throw new Error("idleMs must be from 30000 to 2592000000");
  return value as number;
}

function boundedInteger(value: unknown, name: string, minimum: number, maximum: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum)
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  return value as number;
}

function autoscale(value: unknown, request: ReconcileRequest): AutoscalePolicy | null {
  if (value === undefined || value === null) return null;
  const input = object(value);
  if (!input || Object.keys(input).some((key) => key !== "targetCpuPercent" && key !== "targetConcurrency" && key !== "cooldownMs")) throw new Error("autoscale is invalid");
  const targetCpuPercent = input.targetCpuPercent === undefined ? undefined : boundedInteger(input.targetCpuPercent, "autoscale.targetCpuPercent", 10, 95, 0);
  const targetConcurrency = input.targetConcurrency === undefined ? undefined : boundedInteger(input.targetConcurrency, "autoscale.targetConcurrency", 1, 10_000, 0);
  if (targetCpuPercent === undefined && targetConcurrency === undefined) throw new Error("autoscale requires a CPU or concurrency target");
  if (!request.limits?.cpu || !request.limits.memoryMB) throw new Error("Autoscaling requires CPU and memory limits");
  return {
    ...(targetCpuPercent === undefined ? {} : { targetCpuPercent }),
    ...(targetConcurrency === undefined ? {} : { targetConcurrency }),
    cooldownMs: boundedInteger(input.cooldownMs, "autoscale.cooldownMs", 10_000, 3_600_000, defaultAutoscaleCooldownMs),
  };
}

function containsSecretEnvironment(request: ReconcileRequest): Omit<ReconcileRequest, "env"> {
  // Archive references are single-use Control-to-Agent handoffs. A durable
  // scale policy must never retain one after Control has deleted its file.
  const { env: _environment, githubArchive: _archive, ...withoutEnvironment } = request;
  return withoutEnvironment;
}

function matching(container: DockerContainer, request: ReconcileRequest): boolean {
  const labels = container.Labels;
  return labels?.[managedLabel] === "true" && labels[`${labelPrefix}pre-deploy`] !== "true" && labels[proxyLabel] !== "true" &&
    labels[`${labelPrefix}instance-id`] === request.instanceId &&
    labels[`${labelPrefix}project-id`] === request.projectId &&
    labels[`${labelPrefix}environment-id`] === request.environmentId &&
    labels[`${labelPrefix}service-id`] === request.serviceId;
}

function replicaIndex(container: DockerContainer, request: ReconcileRequest): number | null {
  if (!matching(container, request) || container.Labels?.[`${labelPrefix}revision-id`] !== request.revisionId)
    return null;
  const raw = container.Labels?.[scaleLabel];
  if (raw === undefined) return 0;
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

/**
 * Docker-side worker for stateless, public Web replicas. It deliberately owns
 * only containers carrying the complete Knotplane scope labels. The durable
 * policy keeps no service environment values. A stopped primary container
 * retains those values for a wake after an Agent restart.
 */
export class ScalingAgent {
  private readonly docker: DockerTransport;
  private readonly stateDirectory: string;
  private readonly routeDirectory: string;
  private readonly statePath: string;
  private readonly routes: TraefikRoutePublisher;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  // Every scaling action mutates the same Docker ownership set and state file.
  // Keep one writer even when Control's interval overlaps a wake or rollout.
  private writer: Promise<void> = Promise.resolve();
  private queuedTick: Promise<unknown> | null = null;
  private readonly activeRequests = new Map<string, number>();

  constructor(
    docker: DockerTransport,
    stateDirectory = process.env.DATA_DIR ?? ".data",
    routeDirectory = process.env.KNOTPLANE_ROUTE_DIRECTORY ?? ".data/routes",
    routeGraceMs = 1_250,
    readinessClock: ReadinessClock = {},
  ) {
    this.docker = docker;
    this.stateDirectory = stateDirectory;
    this.routeDirectory = routeDirectory;
    this.statePath = join(stateDirectory, "scaling", "policies.json");
    this.routes = new TraefikRoutePublisher(routeDirectory, routeGraceMs);
    this.now = readinessClock.now ?? Date.now;
    this.sleep = readinessClock.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  async execute(action: string, input: Record<string, unknown>): Promise<unknown> {
    // Platform ticks run every second. A slow Docker operation must not grow
    // an unbounded queue of identical idle checks; one queued tick observes
    // the newest state after all earlier writers have completed.
    if (action === "tick") {
      if (this.queuedTick) return this.queuedTick;
      const queued = this.serial(() => this.tick());
      this.queuedTick = queued;
      void queued.finally(() => {
        if (this.queuedTick === queued) this.queuedTick = null;
      }).catch(() => undefined);
      return queued;
    }
    return this.serial(() => this.executeExclusive(action, input));
  }

  private async executeExclusive(action: string, input: Record<string, unknown>): Promise<unknown> {
    if (action === "sync") return this.sync(input);
    if (action === "wake") return this.wake(input);
    if (action === "status") return this.status(input);
    if (action === "access") return this.access(input);
    if (action === "remove") return this.remove(input);
    throw new Error("Unsupported scaling action");
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writer.then(operation, operation);
    // Keep the writer usable after an expected Docker or validation failure.
    this.writer = result.then(() => undefined, () => undefined);
    return result;
  }

  private readState(): State {
    if (!existsSync(this.statePath)) return { version: 1, policies: {} };
    try {
      const value = JSON.parse(readFileSync(this.statePath, "utf8")) as Partial<State>;
      if (value.version !== 1 || !value.policies || typeof value.policies !== "object")
        throw new Error("invalid");
      const policies = value.policies as Record<string, Partial<StoredPolicy>>;
      for (const [serviceId, policy] of Object.entries(policies)) {
        if (!Number.isInteger(policy.replicas) || !policy.request || typeof policy.token !== "string") throw new Error("invalid");
        policy.minReplicas ??= policy.replicas;
        policy.maxReplicas ??= policy.replicas;
        policy.wakeTimeoutMs ??= defaultWakeTimeoutMs;
        policy.wakeConcurrency ??= defaultWakeConcurrency;
        policy.autoscale ??= null;
        policy.lastScaledAt ??= 0;
        policy.idleStopped ??= false;
        // In-flight requests cannot survive a proxy restart. Keep this
        // process-local, while still exposing it through status responses.
        policy.activeRequests = this.activeRequests.get(serviceId) ?? 0;
      }
      return { version: 1, policies: policies as Record<string, StoredPolicy> };
    } catch {
      throw new Error("Scaling policy state is invalid");
    }
  }

  private writeState(state: State): void {
    const directory = join(this.stateDirectory, "scaling");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temporary, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, this.statePath);
  }

  private inputRequest(input: Record<string, unknown>): ReconcileRequest {
    const request = validateReconcileRequest(input.request);
    if (request.kind !== "web" || request.desired !== "running" || !request.port)
      throw new Error("Only running web services can scale");
    if (!request.serviceName || (request.domains?.length ?? 0) === 0)
      throw new Error("Scaling requires a public web service with a stable service name");
    return request;
  }

  private async sync(input: Record<string, unknown>): Promise<unknown> {
    const request = this.inputRequest(input);
    const replicas = validReplicas(input.replicas);
    const idleMs = validIdle(input.idleMs);
    const minReplicas = boundedInteger(input.minReplicas, "minReplicas", 0, maxReplicas, idleMs === null ? replicas : 0);
    const maxReplicaCount = boundedInteger(input.maxReplicas, "maxReplicas", 0, maxReplicas, replicas);
    if (minReplicas > maxReplicaCount || replicas < minReplicas || replicas > maxReplicaCount)
      throw new Error("replicas must be within minReplicas and maxReplicas");
    if (minReplicas === 0 && idleMs === null)
      throw new Error("Scale-to-zero requires an idle timeout");
    const wakeTimeoutMs = boundedInteger(input.wakeTimeoutMs, "wakeTimeoutMs", 1_000, 120_000, defaultWakeTimeoutMs);
    const wakeConcurrency = boundedInteger(input.wakeConcurrency, "wakeConcurrency", 1, 64, defaultWakeConcurrency);
    const policyAutoscale = autoscale(input.autoscale, request);
    const state = this.readState();
    const prior = state.policies[request.serviceId];
    const policy: StoredPolicy = {
      request: containsSecretEnvironment(request), replicas, minReplicas, maxReplicas: maxReplicaCount, idleMs, wakeTimeoutMs, wakeConcurrency,
      autoscale: policyAutoscale, lastAccessAt: prior?.lastAccessAt ?? this.now(),
      lastScaledAt: prior?.lastScaledAt ?? 0, activeRequests: 0, idleStopped: false,
      token: prior?.token ?? randomBytes(32).toString("base64url"),
    };
    await this.reconcile(request, replicas);
    // The normal reconciler publishes a direct route while it proves the new
    // revision. Replace it only after the replica set is healthy.
    await this.ensureProxy(request, policy);
    // Persist the desired policy only after the complete healthy set and wake
    // route exist. A failed candidate therefore cannot be reported as scaled.
    state.policies[request.serviceId] = policy;
    this.writeState(state);
    return this.statusFor(request, policy);
  }

  private async wake(input: Record<string, unknown>): Promise<unknown> {
    const serviceId = typeof input.serviceId === "string" ? input.serviceId : "";
    const token = typeof input.token === "string" ? input.token : "";
    const state = this.readState();
    const policy = state.policies[serviceId];
    if (!policy || token.length < 32 || token !== policy.token)
      throw new Error("Wake request is unauthorized");
    policy.lastAccessAt = Date.now();
    this.writeState(state);
    const request = policy.request as ReconcileRequest;
    const replicaCount = Math.max(1, policy.replicas);
    await this.reconcileFromStored(request, replicaCount);
    policy.idleStopped = false;
    this.writeState(state);
    return { serviceId, replicas: replicaCount, wakeTimeoutMs: policy.wakeTimeoutMs, wakeConcurrency: policy.wakeConcurrency };
  }

  /** Receives best-effort lifecycle signals from the public scale proxy. */
  private async access(input: Record<string, unknown>): Promise<unknown> {
    const serviceId = typeof input.serviceId === "string" ? input.serviceId : "";
    const token = typeof input.token === "string" ? input.token : "";
    if (input.delta !== 1 && input.delta !== -1) throw new Error("access delta is invalid");
    const state = this.readState();
    const policy = state.policies[serviceId];
    if (!policy || token.length < 32 || token !== policy.token) throw new Error("Access request is unauthorized");
    policy.lastAccessAt = this.now();
    const activeRequests = Math.max(0, (this.activeRequests.get(serviceId) ?? 0) + input.delta);
    this.activeRequests.set(serviceId, activeRequests);
    policy.activeRequests = activeRequests;
    this.writeState(state);
    return { serviceId, activeRequests: policy.activeRequests };
  }

  private async tick(): Promise<unknown> {
    const state = this.readState();
    const now = this.now();
    const asleep: string[] = [];
    const adjusted: Array<{ serviceId: string; replicas: number; reason: string }> = [];
    for (const [serviceId, policy] of Object.entries(state.policies)) {
      policy.activeRequests = this.activeRequests.get(serviceId) ?? 0;
      const request = policy.request as ReconcileRequest;
      if (!policy.idleStopped && policy.idleMs !== null && policy.minReplicas < policy.replicas && now - policy.lastAccessAt >= policy.idleMs) {
        await this.reconcileFromStored(request, policy.minReplicas);
        policy.idleStopped = true;
        asleep.push(serviceId);
        continue;
      }
      const result = await this.adjustForLoad(request, policy, state, now);
      if (result) adjusted.push({ serviceId, ...result });
    }
    this.writeState(state);
    return { asleep, adjusted };
  }

  private async adjustForLoad(
    request: ReconcileRequest,
    policy: StoredPolicy,
    state: State,
    now: number,
  ): Promise<{ replicas: number; reason: string } | null> {
    const configuration = policy.autoscale;
    if (!configuration || now - policy.lastScaledAt < configuration.cooldownMs) return null;
    const running = Math.max(1, policy.replicas);
    const cpuPercent = configuration.targetCpuPercent === undefined ? null : await this.cpuPercent(request);
    const concurrencyPerReplica = configuration.targetConcurrency === undefined ? null : policy.activeRequests / running;
    const overCpu = cpuPercent !== null && cpuPercent > configuration.targetCpuPercent!;
    const overConcurrency = concurrencyPerReplica !== null && concurrencyPerReplica > configuration.targetConcurrency!;
    const underCpu = cpuPercent === null || cpuPercent < configuration.targetCpuPercent! * 0.5;
    const underConcurrency = concurrencyPerReplica === null || concurrencyPerReplica < configuration.targetConcurrency! * 0.5;
    let next = policy.replicas;
    let reason = "";
    if ((overCpu || overConcurrency) && policy.replicas < policy.maxReplicas) {
      if (!(await this.hasHostBudget(state, request))) return null;
      next += 1;
      reason = overCpu ? "cpu" : "concurrency";
    } else if (policy.replicas > policy.minReplicas && underCpu && underConcurrency) {
      next -= 1;
      reason = "low-load";
    }
    if (next === policy.replicas) return null;
    await this.reconcileFromStored(request, next);
    policy.replicas = next;
    policy.idleStopped = false;
    policy.lastScaledAt = now;
    return { replicas: next, reason };
  }

  private async cpuPercent(request: ReconcileRequest): Promise<number | null> {
    const containers = (await this.findContainers(request)).filter((container) => container.State === "running");
    if (containers.length === 0) return 0;
    let total = 0;
    let sampled = 0;
    for (const container of containers) {
      try {
        const value = await dockerRequest(this.docker, "GET", `/containers/${pathSegment(container.Id)}/stats?stream=false`) as {
          cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number };
          precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
        };
        const cpuDelta = (value.cpu_stats?.cpu_usage?.total_usage ?? 0) - (value.precpu_stats?.cpu_usage?.total_usage ?? 0);
        const systemDelta = (value.cpu_stats?.system_cpu_usage ?? 0) - (value.precpu_stats?.system_cpu_usage ?? 0);
        if (cpuDelta >= 0 && systemDelta > 0) {
          total += cpuDelta / systemDelta * (value.cpu_stats?.online_cpus ?? 1) * 100;
          sampled += 1;
        }
      } catch { /* a transient metric failure must not change capacity */ }
    }
    return sampled ? total / sampled : null;
  }

  private async hasHostBudget(state: State, candidate: ReconcileRequest): Promise<boolean> {
    const configuredCpu = Number(process.env.KNOTPLANE_SCALE_HOST_CPU_BUDGET ?? "");
    const configuredMemory = Number(process.env.KNOTPLANE_SCALE_HOST_MEMORY_MB_BUDGET ?? "");
    let capacityCpu = Number.isFinite(configuredCpu) && configuredCpu > 0 ? configuredCpu : 0;
    let capacityMemory = Number.isFinite(configuredMemory) && configuredMemory >= 16 ? configuredMemory : 0;
    if (!capacityCpu || !capacityMemory) {
      try {
        const info = await dockerRequest(this.docker, "GET", "/info") as { NCPU?: number; MemTotal?: number };
        if (!capacityCpu && Number.isInteger(info.NCPU) && info.NCPU! > 0) capacityCpu = info.NCPU! * 0.8;
        if (!capacityMemory && Number.isFinite(info.MemTotal) && info.MemTotal! > 0) capacityMemory = info.MemTotal! / 1024 / 1024 * 0.8;
      } catch { return false; }
    }
    if (!capacityCpu || !capacityMemory || !candidate.limits?.cpu || !candidate.limits.memoryMB) return false;
    let reservedCpu = candidate.limits.cpu;
    let reservedMemory = candidate.limits.memoryMB;
    for (const policy of Object.values(state.policies)) {
      const limits = policy.request.limits;
      if (!limits?.cpu || !limits.memoryMB) continue;
      reservedCpu += limits.cpu * policy.replicas;
      reservedMemory += limits.memoryMB * policy.replicas;
    }
    return reservedCpu <= capacityCpu && reservedMemory <= capacityMemory;
  }

  private async status(input: Record<string, unknown>): Promise<unknown> {
    const serviceId = typeof input.serviceId === "string" ? input.serviceId : "";
    const state = this.readState();
    const policy = state.policies[serviceId];
    if (!policy) return null;
    return this.statusFor(policy.request as ReconcileRequest, policy);
  }

  private async remove(input: Record<string, unknown>): Promise<unknown> {
    const request = this.inputRequest(input);
    if (input.discard !== undefined && typeof input.discard !== "boolean")
      throw new Error("discard is invalid");
    const discard = input.discard === true;
    // A normal scale-policy removal returns traffic to the service's primary.
    // GitHub App archives are one-shot, so prove that the exact primary can
    // serve before deleting the policy, wake route, or replicas. In contrast,
    // lifecycle cleanup is an intentional discard and must not restart a
    // stopped/closed service merely to remove its scaling artifacts.
    const state = this.readState();
    this.activeRequests.delete(request.serviceId);
    const primary = request.githubAppSource && !discard
      ? (await this.findContainers(request)).find((container) => replicaIndex(container, request) === 0)
      : undefined;
    if (request.githubAppSource && !discard) {
      if (!primary)
        throw new Error("GitHub App scale removal requires an already deployed primary revision");
      await this.startPrimaryForDirectRoute(
        primary.Id,
        state.policies[request.serviceId]?.wakeTimeoutMs ?? defaultWakeTimeoutMs,
      );
    }
    delete state.policies[request.serviceId];
    this.writeState(state);
    await this.routes.unpublish(request.serviceId);
    const proxy = await this.findProxy(request);
    if (proxy) await this.removeContainer(proxy.Id);
    for (const container of await this.findContainers(request)) {
      if (container.Labels?.[scaleLabel] !== undefined) await this.removeContainer(container.Id);
    }
    if (request.githubAppSource && !discard) {
      // A GitHub App archive is deliberately short-lived. Restoring the
      // ordinary direct route must reuse an exact existing primary rather
      // than calling the normal reconciler, which would otherwise ask Docker
      // to fetch the Git URL without the App authorization path.
      await this.routes.publish({
        serviceId: request.serviceId,
        hostnames: request.domains ?? [],
        port: request.port as number,
        target: target(request),
        ...(process.env.KNOTPLANE_ACME_RESOLVER ? { certificateResolver: process.env.KNOTPLANE_ACME_RESOLVER } : {}),
      });
      return { serviceId: request.serviceId, removed: true, restoredPrimary: true };
    }
    return { serviceId: request.serviceId, removed: true, ...(discard ? { discarded: true } : {}) };
  }

  private async statusFor(request: ReconcileRequest, policy: Pick<StoredPolicy, "replicas" | "minReplicas" | "maxReplicas" | "idleMs" | "wakeTimeoutMs" | "wakeConcurrency" | "lastAccessAt" | "autoscale" | "lastScaledAt" | "activeRequests" | "idleStopped">): Promise<unknown> {
    const containers = await this.findContainers(request);
    const indexes = containers
      .map((container) => ({ container, index: replicaIndex(container, request) }))
      .filter((item): item is { container: DockerContainer; index: number } => item.index !== null)
      .filter((item) => item.container.State === "running")
      .map((item) => item.index)
      .sort((left, right) => left - right);
    return {
      serviceId: request.serviceId,
      revisionId: request.revisionId,
      desiredReplicas: policy.idleStopped ? policy.minReplicas : policy.replicas,
      minReplicas: policy.minReplicas,
      maxReplicas: policy.maxReplicas,
      runningReplicas: indexes.length,
      indexes,
      ...(policy.idleMs !== null ? { idleMs: policy.idleMs } : {}),
      ...(policy.idleStopped ? { idle: true, wakeReplicas: policy.replicas } : {}),
      wakeTimeoutMs: policy.wakeTimeoutMs,
      wakeConcurrency: policy.wakeConcurrency,
      lastAccessAt: policy.lastAccessAt,
      ...(policy.autoscale ? { autoscale: policy.autoscale, lastScaledAt: policy.lastScaledAt, activeRequests: policy.activeRequests } : {}),
    };
  }

  private async reconcileFromStored(request: ReconcileRequest, replicas: number): Promise<void> {
    // Stored policies intentionally contain no runtime environment. A stopped
    // primary retains its original environment and image. If it has been
    // externally deleted, Control must re-sync with fresh runtime values.
    const containers = await this.findContainers(request);
    const primary = containers.find((item) => replicaIndex(item, request) === 0);
    if (!primary) throw new Error("Scale wake needs Control Plane re-sync");
    await this.reconcileReplicas(request, replicas, primary);
  }

  private async reconcile(request: ReconcileRequest, replicas: number): Promise<void> {
    if (request.githubAppSource) {
      const primary = (await this.findContainers(request)).find((container) => replicaIndex(container, request) === 0);
      if (!primary)
        throw new Error("GitHub App scaling requires an already deployed primary revision");
      await this.reconcileReplicas(request, replicas, primary);
      return;
    }
    // The normal reconciler owns building/pulling, pre-deploy and the primary
    // revision. Replicas are created only after that candidate is healthy.
    if (replicas > 0) await new Reconciler(this.docker, this.routeDirectory, this.stateDirectory, 0).reconcile(request);
    const containers = await this.findContainers(request);
    let primary = containers.find((item) => replicaIndex(item, request) === 0);
    if (!primary && replicas > 0) {
      await new Reconciler(this.docker, this.routeDirectory, this.stateDirectory, 0).reconcile(request);
      primary = (await this.findContainers(request)).find((item) => replicaIndex(item, request) === 0);
    }
    if (!primary) throw new Error("Scale service has no primary revision container");
    await this.reconcileReplicas(request, replicas, primary);
  }

  private async reconcileReplicas(request: ReconcileRequest, replicas: number, primary: DockerContainer): Promise<void> {
    const containers = await this.findContainers(request);
    const current = containers
      .map((container) => ({ container, index: replicaIndex(container, request) }))
      .filter((item): item is { container: DockerContainer; index: number } => item.index !== null);
    if (replicas === 0) {
      for (const item of current) await this.stopContainer(item.container.Id);
      return;
    }
    await this.startAndReady(primary.Id);
    const desired = new Set(Array.from({ length: replicas }, (_, index) => index));
    for (const index of desired) {
      const known = current.find((item) => item.index === index)?.container;
      if (known) {
        await this.startAndReady(known.Id);
      } else {
        const created = await this.createReplica(request, primary, index);
        await this.startAndReady(created.Id);
      }
    }
    for (const item of current) {
      if (!desired.has(item.index)) await this.stopContainer(item.container.Id);
    }
    // Stopped old revisions are never route targets. Remove them after a
    // healthy new replica set exists, which keeps rolling updates reversible.
    for (const item of containers) {
      if (item.Labels?.[`${labelPrefix}revision-id`] !== request.revisionId && item.State !== "running")
        await this.removeContainer(item.Id);
    }
  }

  private async createReplica(request: ReconcileRequest, primary: DockerContainer, index: number): Promise<DockerContainer> {
    const inspection = await dockerRequest(this.docker, "GET", `/containers/${pathSegment(primary.Id)}/json`) as DockerContainer;
    const image = inspection.Config?.Image;
    if (typeof image !== "string" || image.length === 0) throw new Error("Scale primary has no image");
    const environment = inspection.Config?.Env;
    const network = environmentNetworkName(request.environmentId);
    const labels = { ...serviceLabel(request), [scaleLabel]: String(index) };
    try {
      const created = await dockerRequest(this.docker, "POST", `/containers/create?name=${encodeURIComponent(replicaName(request, index))}`, {
        Image: image,
        ...(Array.isArray(environment) && environment.length ? { Env: environment } : {}),
        Labels: labels,
        HostConfig: {
          NetworkMode: network,
          ...(request.limits?.cpu ? { NanoCpus: Math.round(request.limits.cpu * 1_000_000_000) } : {}),
          ...(request.limits?.memoryMB ? { Memory: request.limits.memoryMB * 1024 * 1024 } : {}),
          ...(request.limits?.pids ? { PidsLimit: request.limits.pids } : {}),
          SecurityOpt: ["no-new-privileges:true"],
        },
        NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [target(request), `${request.serviceName}.knotplane.internal`] } } },
      }) as { Id?: unknown };
      if (typeof created.Id !== "string") throw new Error("Docker did not return a replica container ID");
      return { Id: created.Id, Labels: labels, Config: { Image: image } };
    } catch (error) {
      // Docker name conflicts are safe only for an already-owned exact replica.
      const known = (await this.findContainers(request)).find((item) => replicaIndex(item, request) === index);
      if (known) return known;
      throw error;
    }
  }

  private async startAndReady(id: string): Promise<void> {
    const inspection = await dockerRequest(this.docker, "GET", `/containers/${pathSegment(id)}/json`) as DockerContainer & { State?: { Running?: boolean; Health?: { Status?: string } } };
    if (!inspection.State?.Running) {
      try { await dockerRequest(this.docker, "POST", `/containers/${pathSegment(id)}/start`); }
      catch (error) { if (!(error instanceof Error) || !/304/.test(error.message)) throw error; }
    }
    const ready = await dockerRequest(this.docker, "GET", `/containers/${pathSegment(id)}/json`) as { State?: { Running?: boolean; Health?: { Status?: string } } };
    if (!ready.State?.Running || ready.State.Health?.Status === "unhealthy")
      throw new Error("Scale replica did not become healthy");
  }

  private async startPrimaryForDirectRoute(id: string, timeoutMs: number): Promise<void> {
    const inspection = await dockerRequest(this.docker, "GET", `/containers/${pathSegment(id)}/json`) as { State?: { Running?: boolean } };
    if (!inspection.State?.Running) {
      try { await dockerRequest(this.docker, "POST", `/containers/${pathSegment(id)}/start`); }
      catch (error) { if (!(error instanceof Error) || !/304/.test(error.message)) throw error; }
    }
    const deadline = this.now() + timeoutMs;
    while (this.now() <= deadline) {
      const ready = await dockerRequest(this.docker, "GET", `/containers/${pathSegment(id)}/json`) as { State?: { Running?: boolean; Health?: { Status?: string } } };
      if (!ready.State?.Running) throw new Error("GitHub App scale primary stopped before it became ready");
      const health = ready.State.Health?.Status;
      if (health === undefined || health === "healthy") return;
      if (health === "unhealthy") throw new Error("GitHub App scale primary health check failed");
      if (health !== "starting") throw new Error("GitHub App scale primary has an unknown health status");
      if (this.now() >= deadline) break;
      await this.sleep(Math.min(250, deadline - this.now()));
    }
    throw new Error("GitHub App scale primary timed out before it became ready");
  }

  private async stopContainer(id: string): Promise<void> {
    try { await dockerRequest(this.docker, "POST", `/containers/${pathSegment(id)}/stop?t=10`); }
    catch (error) { if (!(error instanceof Error) || !/304/.test(error.message)) throw error; }
  }

  private async removeContainer(id: string): Promise<void> {
    await this.docker.request("DELETE", `/containers/${pathSegment(id)}?force=true&v=true`).catch(() => undefined);
  }

  private async findContainers(request: ReconcileRequest): Promise<DockerContainer[]> {
    const listed = await dockerRequest(this.docker, "GET", `/containers/json?all=true&filters=${query({ label: [`${managedLabel}=true`, `${labelPrefix}service-id=${request.serviceId}`, `${labelPrefix}instance-id=${request.instanceId}`] })}`);
    if (!Array.isArray(listed)) throw new Error("Docker returned an invalid scale container list");
    return listed.map((item) => item as DockerContainer).filter((item) => matching(item, request));
  }

  private async findProxy(request: ReconcileRequest): Promise<DockerContainer | null> {
    const listed = await dockerRequest(this.docker, "GET", `/containers/json?all=true&filters=${query({ label: [`${proxyLabel}=true`, `${labelPrefix}service-id=${request.serviceId}`, `${labelPrefix}instance-id=${request.instanceId}`] })}`);
    if (!Array.isArray(listed)) throw new Error("Docker returned an invalid wake proxy list");
    const proxy = listed.map((item) => item as DockerContainer).find((item) =>
      item.Labels?.[managedLabel] === "true" && item.Labels?.[proxyLabel] === "true" &&
      item.Labels?.[`${labelPrefix}environment-id`] === request.environmentId &&
      item.Labels?.[`${labelPrefix}project-id`] === request.projectId,
    );
    return proxy ?? null;
  }

  private async ensureProxy(request: ReconcileRequest, policy: StoredPolicy): Promise<void> {
    let existing = await this.findProxy(request);
    const proxyImage = process.env.KNOTPLANE_CONTROL_IMAGE ?? "knotplane/control:local";
    if (existing && (existing.Labels?.[`${labelPrefix}revision-id`] !== request.revisionId ||
      existing.Labels?.[`${labelPrefix}control-image`] !== proxyImage ||
      existing.Labels?.[`${labelPrefix}wake-timeout-ms`] !== String(policy.wakeTimeoutMs) ||
      existing.Labels?.[`${labelPrefix}wake-concurrency`] !== String(policy.wakeConcurrency))) {
      await this.removeContainer(existing.Id);
      existing = null;
    }
    if (existing) {
      await this.startAndReady(existing.Id);
    } else {
      const network = environmentNetworkName(request.environmentId);
      const labels = {
        ...serviceLabel(request), [proxyLabel]: "true", [`${labelPrefix}control-image`]: proxyImage,
        [`${labelPrefix}wake-timeout-ms`]: String(policy.wakeTimeoutMs),
        [`${labelPrefix}wake-concurrency`]: String(policy.wakeConcurrency),
      };
      const created = await dockerRequest(this.docker, "POST", `/containers/create?name=${encodeURIComponent(proxyName(request.serviceId))}`, {
        Image: proxyImage,
        Entrypoint: ["node", "src/agent/wake-proxy.ts"],
        Env: [
          "KNOTPLANE_WAKE_AGENT_URL=http://agent:4321",
          `KNOTPLANE_WAKE_SERVICE_ID=${request.serviceId}`,
          `KNOTPLANE_WAKE_TOKEN=${policy.token}`,
          `KNOTPLANE_WAKE_BACKEND_HOST=${target(request)}`,
          `KNOTPLANE_WAKE_BACKEND_PORT=${request.port}`,
          `KNOTPLANE_WAKE_TIMEOUT_MS=${policy.wakeTimeoutMs}`,
          `KNOTPLANE_WAKE_CONCURRENCY=${policy.wakeConcurrency}`,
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
        NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [proxyName(request.serviceId)] } } },
      }) as { Id?: unknown };
      if (typeof created.Id !== "string") throw new Error("Docker did not return a wake proxy ID");
      await this.connectProxyToManagement(created.Id);
      await this.startAndReady(created.Id);
    }
    await this.routes.publish({
      serviceId: request.serviceId,
      hostnames: request.domains ?? [],
      port: 8080,
      target: proxyName(request.serviceId),
      ...(process.env.KNOTPLANE_ACME_RESOLVER ? { certificateResolver: process.env.KNOTPLANE_ACME_RESOLVER } : {}),
    });
  }

  private async connectProxyToManagement(proxyId: string): Promise<void> {
    const project = process.env.KNOTPLANE_COMPOSE_PROJECT;
    if (!project || !/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(project))
      throw new Error("KNOTPLANE_COMPOSE_PROJECT must identify this Knotplane Compose project");
    const listed = await dockerRequest(this.docker, "GET", `/containers/json?all=true&filters=${query({ label: ["com.docker.compose.service=agent", `com.docker.compose.project=${project}`] })}`);
    if (!Array.isArray(listed) || listed.length !== 1) throw new Error("Expected exactly one Knotplane agent container");
    const agentId = (listed[0] as DockerContainer).Id;
    const inspection = await dockerRequest(this.docker, "GET", `/containers/${pathSegment(agentId)}/json`) as { NetworkSettings?: { Networks?: Record<string, unknown> } };
    const networks = Object.keys(inspection.NetworkSettings?.Networks ?? {});
    if (networks.length !== 1) throw new Error("Agent management network is ambiguous");
    try {
      await dockerRequest(this.docker, "POST", `/networks/${pathSegment(networks[0])}/connect`, { Container: proxyId });
    } catch (error) {
      // A reconnect after a control restart is expected to return a conflict.
      if (!(error instanceof Error) || !/409|already exists|endpoint/.test(error.message)) throw error;
    }
  }
}

/** Agent platform entry point. Input is bounded by the Unix-socket server. */
const sharedAgents = new WeakMap<DockerTransport, ScalingAgent>();

/**
 * Agent platform entry point. The Unix Docker transport is process-local, so
 * retain precisely one writer/state owner for that transport. Creating a
 * ScalingAgent per HTTP request would otherwise race policies.json and the
 * managed replica set.
 */
export async function execute(docker: DockerTransport, action: string, input: Record<string, unknown>): Promise<unknown> {
  let agent = sharedAgents.get(docker);
  if (!agent) {
    agent = new ScalingAgent(docker);
    sharedAgents.set(docker, agent);
  }
  return agent.execute(action, input);
}
