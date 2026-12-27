import { createHash, randomUUID } from "node:crypto";
import type { ResourceType } from "./resources.ts";
import type { RpcBinding, RpcContract, ServiceSpec } from "./types.ts";
import { Store } from "./store.ts";
import { serviceSpec } from "./service-spec.ts";
import { validateReferences } from "./references.ts";
import { validateRpcEnvironment, type RpcServiceDeclaration } from "./rpc-contract.ts";

export type ChangeStatus =
  | "awaiting_approval"
  | "validated"
  | "approved"
  | "applying"
  | "applied"
  | "partially_failed"
  | "discarded"
  | "rejected";

export interface ChangeItem {
  kind: "resource" | "service";
  name: string;
  action: "create" | "update" | "noop" | "retain" | "start" | "stop" | "restart" | "rollback";
  status: "pending" | "queued" | "running" | "applied" | "failed" | "retained";
  fields?: string[];
  error?: string;
  operationId?: string;
  attempt?: number;
}

export interface Change {
  id: string;
  environmentId: string;
  sourceEnvironmentId: string | null;
  status: ChangeStatus;
  baseRevision: string;
  specHash: string;
  expiresAt: number;
  items: ChangeItem[];
  createdAt: number;
  updatedAt: number;
}

type ResourceInput = { name: string; type: ResourceType; pool?: "pgbouncer" };
type ServiceInput = Omit<ServiceSpec, "source" | "bindings" | "variables" | "domains" | "rpc" | "rpcBindings"> & {
  name: string;
  image?: string;
  git?: { url: string; ref?: string; subdirectory?: string };
  bindings?: Record<string, string>;
  variables?: Record<string, string>;
  domains?: string[];
  /** Alias to a logical web service in the same environment. */
  links?: Record<string, string>;
  /** Omission retains current config; null explicitly removes it. */
  rpc?: RpcContract | null;
  /** Omission retains current config; null explicitly removes all clients. */
  rpcBindings?: Record<string, RpcBinding> | null;
};
type ActionInput = { serviceId: string; action: "start" | "stop" | "restart" | "rollback" };
type ChangePayload = {
  environmentId: string;
  sourceEnvironmentId?: string;
  resources: ResourceInput[];
  services: ServiceInput[];
  actions: ActionInput[];
};

const revision = (items: unknown): string =>
  createHash("sha256").update(JSON.stringify(items)).digest("hex");

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function githubRepository(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.hostname !== "github.com" || parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash)
      return null;
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\.git$/.exec(parsed.pathname);
    return match ? `${match[1]}/${match[2]}` : null;
  } catch { return null; }
}

/**
 * Durable, encrypted declarations for protected deployments.  It deliberately
 * advances a service only after approval, then waits for the regular agent
 * operation to settle before recording the item outcome.
 */
export class Changes {
  private readonly store: Store;
  private serviceCreationHook: ((changeId: string, serviceId: string) => void) | null = null;
  private resourceCreationHook: ((changeId: string, environmentId: string, name: string, resourceId: string) => void) | null = null;
  private changeTerminalHook: ((changeId: string) => void) | null = null;

  constructor(store: Store) {
    this.store = store;
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS changes (
        id TEXT PRIMARY KEY,
        environment_id TEXT NOT NULL REFERENCES environments(id),
        source_environment_id TEXT REFERENCES environments(id),
        status TEXT NOT NULL,
        base_revision TEXT NOT NULL,
        spec_hash TEXT NOT NULL,
        encrypted_payload TEXT NOT NULL,
        items_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS changes_environment_status ON changes(environment_id, status);
    `);
  }

  /**
   * Installs a narrow, synchronous hook for declarations that must attach
   * metadata while a newly-created service and its first operation are still
   * inside Store's savepoint.  The hook is deliberately not part of the
   * generic Change payload, so an ordinary caller cannot smuggle a privileged
   * side effect into a plan.
   */
  setServiceCreationHook(hook: ((changeId: string, serviceId: string) => void) | null): void {
    this.serviceCreationHook = hook;
  }

  /**
   * Lets durable preview setup mark a freshly-created resource unavailable
   * before its dependent service can be queued. This deliberately receives
   * only identifiers already created by the change engine.
   */
  setResourceCreationHook(hook: ((changeId: string, environmentId: string, name: string, resourceId: string) => void) | null): void {
    this.resourceCreationHook = hook;
  }

  /** Removes privileged side-effect declarations when an approved Change will
   * never be applied. The generic Change data remains immutable and auditable. */
  setChangeTerminalHook(hook: ((changeId: string) => void) | null): void {
    this.changeTerminalHook = hook;
  }

  list(environmentId?: string): Change[] {
    const rows = this.store.db.prepare(
      `SELECT id, environment_id, source_environment_id, status, base_revision, spec_hash, items_json, expires_at, created_at, updated_at
       FROM changes ${environmentId ? "WHERE environment_id = ?" : ""} ORDER BY created_at DESC`,
    ).all(...(environmentId ? [environmentId] : [])) as Array<Record<string, unknown>>;
    return rows.map((row) => this.map(row));
  }

  get(id: string): Change | null {
    const row = this.store.db.prepare(
      "SELECT id, environment_id, source_environment_id, status, base_revision, spec_hash, items_json, expires_at, created_at, updated_at FROM changes WHERE id = ?",
    ).get(id) as Record<string, unknown> | undefined;
    return row ? this.map(row) : null;
  }

  plan(input: unknown, internalSync = false, expandRpcProviders = true): Change {
    let payload = this.payload(input);
    const environment = this.environment(payload.environmentId);
    if (environment.closedAt) throw new Error("Environment is closed");
    if (payload.sourceEnvironmentId) {
      this.assertSync(environment, payload.sourceEnvironmentId);
      const sourceOnly = payload.resources.length === 0 && payload.services.length === 0 && payload.actions.length === 0;
      if (!sourceOnly && !internalSync)
        throw new Error("A sync cannot combine source and custom declarations");
      if (sourceOnly)
        payload = this.syncPayload(payload.sourceEnvironmentId, environment.id, environment.preview);
    }
    if (expandRpcProviders) payload = this.expandRpcProviders(payload, environment.id);
    this.validateLinkGraph(payload, environment.id);
    this.validateRpcGraph(payload, environment.id);
    const items = this.diff(payload, environment.id);
    const now = Date.now();
    const status: ChangeStatus = environment.protected ? "awaiting_approval" : "validated";
    const change: Change = {
      id: randomUUID(),
      environmentId: environment.id,
      sourceEnvironmentId: payload.sourceEnvironmentId ?? null,
      status,
      baseRevision: this.baseRevision(environment.id),
      // Hash the random authenticated ciphertext. This binds approval to the
      // stored declaration without providing a deterministic oracle for a
      // sealed value supplied in a guessed configuration.
      specHash: "",
      expiresAt: now + 24 * 60 * 60 * 1_000,
      items,
      createdAt: now,
      updatedAt: now,
    };
    const encryptedPayload = this.store.vault.encrypt(payload);
    change.specHash = revision(encryptedPayload);
    this.insert(change, encryptedPayload);
    return change;
  }

  /**
   * Creates an auditable sync plan for an explicitly selected subset of a
   * source environment. This accepts no service declaration from the caller:
   * every copied field is derived from the source of the same project.
   */
  planSelectedSync(input: unknown): Change {
    const request = this.selectedSyncRequest(input);
    const target = this.environment(request.environmentId);
    if (target.closedAt || (target.expiresAt !== null && target.expiresAt <= Date.now())) throw new Error("Environment is closed");
    this.assertSync(target, request.sourceEnvironmentId);
    if (target.id === request.sourceEnvironmentId) throw new Error("Source and target environments must differ");
    const source = this.environment(request.sourceEnvironmentId);
    if (source.closedAt || (source.expiresAt !== null && source.expiresAt <= Date.now()))
      throw new Error("Source environment is closed");
    const payload = this.selectedSyncPayload(source.id, target.id, request.selection);
    for (const provider of this.rpcRefreshProviders(payload, target.id)) {
      if (!request.selection.services.includes(provider))
        throw new Error(`Selected sync requires RPC service ${provider} to be selected`);
    }
    // A selective copy must never enqueue a provider merely because it is an
    // RPC dependency. Dependencies are either selected or already compatible
    // in the target and are verified before the normal graph validation.
    return this.plan(payload, true, false);
  }

  /** Plans only RPC configuration while retaining every unrelated service field.
   * This is the narrow mutation path used by the RPC settings endpoint. */
  planServiceRpc(serviceId: string, patch: { rpc?: unknown; rpcBindings?: unknown }): Change {
    if (!patch || typeof patch !== "object" || Array.isArray(patch) || Object.keys(patch).some((key) => key !== "rpc" && key !== "rpcBindings"))
      throw new Error("RPC plan patch is invalid");
    const current = this.servicesForId(serviceId);
    if (!current) throw new Error("Service was not found");
    const service = this.serviceInputFromCurrent(current);
    if (Object.hasOwn(patch, "rpc")) service.rpc = patch.rpc === null ? null : patch.rpc as RpcContract;
    if (Object.hasOwn(patch, "rpcBindings")) service.rpcBindings = patch.rpcBindings === null ? null : patch.rpcBindings as Record<string, RpcBinding>;
    return this.plan({ environmentId: current.environmentId, services: [service] });
  }

  act(id: string, action: string, specHash: string): Change {
    const change = this.get(id);
    if (!change) throw new Error("Change not found");
    if (change.specHash !== specHash) throw new Error("Change specification has changed");
    if (this.environment(change.environmentId).closedAt) throw new Error("Environment is closed");
    if (Date.now() > change.expiresAt && ["awaiting_approval", "validated", "approved"].includes(change.status)) {
      this.status(id, "discarded");
      this.changeTerminalHook?.(id);
      throw new Error("Change has expired");
    }
    if (action === "approve") {
      if (change.status !== "awaiting_approval") throw new Error("Change cannot be approved");
      return this.status(id, "approved");
    }
    if (action === "reject") {
      if (!["awaiting_approval", "approved"].includes(change.status)) throw new Error("Change cannot be rejected");
      const rejected = this.status(id, "rejected");
      this.changeTerminalHook?.(id);
      return rejected;
    }
    if (action === "discard") {
      if (["applying", "applied"].includes(change.status)) throw new Error("Change cannot be discarded");
      const discarded = this.status(id, "discarded");
      this.changeTerminalHook?.(id);
      return discarded;
    }
    if (action === "apply") {
      if (!["validated", "approved"].includes(change.status)) throw new Error("Change requires approval");
      if (this.baseRevision(change.environmentId) !== change.baseRevision) throw new Error("Change conflicts with the current environment. Create a new plan.");
      return this.apply(change);
    }
    if (action === "retry") {
      if (change.status !== "partially_failed") throw new Error("Only a partially failed change can be retried");
      if (this.baseRevision(change.environmentId) !== change.baseRevision) throw new Error("Change conflicts with the current environment. Create a new plan.");
      return this.apply(change, true);
    }
    throw new Error("Unsupported change action");
  }

  /** Records terminal operation states and advances resource-dependent work. */
  tick(): void {
    // Approval-gated declarations otherwise have no operation to wake them
    // up. Expire them here so privileged import hooks cannot leave a stale
    // idempotency record indefinitely.
    for (const change of this.list().filter((item) =>
      ["awaiting_approval", "validated", "approved"].includes(item.status) && Date.now() > item.expiresAt
    )) {
      this.status(change.id, "discarded");
      this.changeTerminalHook?.(change.id);
    }
    for (const change of this.list().filter((item) => item.status === "applying")) {
      if (Date.now() > change.expiresAt || this.environment(change.environmentId).closedAt) {
        this.update(change.id, "discarded", change.items);
        this.changeTerminalHook?.(change.id);
        continue;
      }
      const items = copy(change.items);
      // An interruption can happen after the operations and their dependency
      // rows have been committed, but before blocked RPC operations are
      // released. Reconstructing this solely from the encrypted Change keeps
      // the startup order durable without ever starting a caller early.
      const payload = this.payload(this.store.vault.decrypt<unknown>(this.encryptedPayload(change.id)));
      let dirty = this.resumeRpcOperations(change, items, payload);
      for (const item of items) {
        if ((item.status !== "queued" && item.status !== "running") || !item.operationId) continue;
        const operation = item.kind === "service"
          ? this.store.getOperation(item.operationId)
          : this.resourceOperation(item.operationId);
        if (!operation) continue;
        if (operation.state === "succeeded") {
          // A preview database can finish its container reconcile while its
          // sanitized template is still being restored. Keep dependent
          // services pending until the resource exposes a usable state.
          if (item.kind === "resource" && this.environment(change.environmentId).preview && !this.resourceReady(change.environmentId, item.name)) continue;
          item.status = "applied";
          delete item.error;
          dirty = true;
        } else if (operation.state === "failed" || operation.state === "cancelled") {
          item.status = "failed";
          item.error = operation.error ?? "Operation failed";
          dirty = true;
        } else if (operation.state === "running") {
          item.status = "running";
          dirty = true;
        }
      }
      // A caller operation is deliberately held behind its provider revision.
      // Once the provider reaches a terminal failure, fail the held caller as
      // part of this Change rather than leaving an unstartable queue entry.
      for (const item of items) {
        if (item.status !== "queued" || !item.operationId || !this.store.operationDependencyFailed(item.operationId)) continue;
        if (this.store.failBlockedOperation(item.operationId)) {
          item.status = "failed";
          item.error = "A required RPC provider update failed";
          dirty = true;
        }
      }
      const failed = items.some((item) => item.status === "failed");
      const pending = items.some((item) => item.status === "pending");
      const active = items.some((item) => item.status === "queued" || item.status === "running");
      if (failed && !active) this.update(change.id, "partially_failed", items);
      else if (!active && pending) {
        if (this.baseRevision(change.environmentId) !== change.baseRevision) {
          for (const item of items) {
            if (item.status === "pending") {
              item.status = "failed";
              item.error = "Change became stale before its next dependency stage";
            }
          }
          this.update(change.id, "partially_failed", items);
        } else {
          this.startPending(change, items);
        }
      }
      else if (!active && !pending) this.update(change.id, "applied", items);
      else if (dirty) this.update(change.id, "applying", items);
    }
    for (const environment of this.environmentsExpired()) this.close(environment.id);
  }

  preview(input: unknown): { environment: ReturnType<Store["createEnvironment"]>; change: Change } {
    if (!isRecord(input) || typeof input.sourceEnvironmentId !== "string" || typeof input.name !== "string") throw new Error("A source environment and preview name are required");
    if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/.test(input.name) || /^(production|prod)$/i.test(input.name))
      throw new Error("A preview needs a safe non-production name");
    const previewName = input.name;
    const source = this.environment(input.sourceEnvironmentId);
    if (input.ttlHours !== undefined && (typeof input.ttlHours !== "number" || input.ttlHours <= 0 || input.ttlHours > 168))
      throw new Error("Preview TTL must be between one hour and seven days");
    const ttlHours = input.ttlHours ?? 24;
    return this.atomic("preview", () => {
      const environment = this.store.createEnvironment(source.projectId, previewName, {
        protected: false,
        sourceEnvironmentId: source.id,
        expiresAt: Date.now() + ttlHours * 60 * 60 * 1_000,
      });
      const change = this.plan(this.syncPayload(source.id, environment.id, true), true);
      return { environment, change: this.act(change.id, "apply", change.specHash) };
    });
  }

  close(id: string): void {
    const environment = this.environment(id);
    if (!environment.preview || environment.closedAt) return;
    this.atomic("close_preview", () => {
      for (const service of this.services(id))
        this.store.setDesired(service.id, "stopped", `preview-close:${id}:${service.id}`);
      for (const resource of this.resources(id))
        this.store.resources.stopResource(resource.id);
      this.store.markClosed(id);
    });
  }

  gitPreview(sourceEnvironmentId: string, name: string, serviceId: string, sha: string, existingPreviewId?: string): { environment: { id: string }; change: Change } {
    if (!/^[0-9a-f]{7,64}$/i.test(sha)) throw new Error("Git deployment needs an immutable commit SHA");
    const source = this.environment(sourceEnvironmentId);
    return this.atomic("git_preview", () => {
      const existing = existingPreviewId ? this.environment(existingPreviewId) : null;
      const environment = existing ?? this.store.createEnvironment(source.projectId, name, { protected: false, sourceEnvironmentId: source.id, expiresAt: Date.now() + 24 * 60 * 60 * 1_000 });
      const payload = this.syncPayload(source.id, environment.id, true);
      const service = payload.services.find((item) => this.serviceId(source.id, item.name) === serviceId);
      if (!service?.git) throw new Error("Git preview service was not found");
      service.git.ref = sha;
      const change = this.plan(payload, true);
      return { environment, change: this.act(change.id, "apply", change.specHash) };
    });
  }

  private apply(change: Change, retry = false): Change {
    const payload = this.payload(this.store.vault.decrypt<unknown>(this.encryptedPayload(change.id)));
    const items = copy(change.items);
    for (const item of items) {
      if (retry ? item.status === "failed" : item.status === "pending") {
        item.status = "pending";
        delete item.error;
        delete item.operationId;
      }
    }
    this.updateWithBase(change.id, "applying", items, this.baseRevision(change.environmentId));
    this.startPending({ ...change, items }, items, payload);
    return this.get(change.id)!;
  }

  private startPending(change: Change, items: ChangeItem[], givenPayload?: ChangePayload): void {
    if (this.environment(change.environmentId).closedAt) {
      this.update(change.id, "discarded", items);
      this.changeTerminalHook?.(change.id);
      return;
    }
    const payload = givenPayload ?? this.payload(this.store.vault.decrypt<unknown>(this.encryptedPayload(change.id)));
    const resourcesReady = items.filter((item) => item.kind === "resource").every((item) => item.status === "applied" || item.action === "noop" || item.action === "retain");
    const rpcDependencies = this.rpcOperationDependencies(payload, change.environmentId, items);
    const rpcParticipants = new Set([...rpcDependencies.entries()].flatMap(([caller, providers]) => [caller, ...providers]));
    let dirty = false;
    for (const item of this.orderedPending(items, payload, change.environmentId)) {
      if (item.status !== "pending") continue;
      if (item.kind === "service" && !resourcesReady) continue;
      try {
        item.attempt = (item.attempt ?? 0) + 1;
        const operationId = this.enqueue(item, payload, change.environmentId, change.id, item.kind === "service" && rpcParticipants.has(item.name));
        item.operationId = operationId;
        item.status = "queued";
        dirty = true;
      } catch (error) {
        item.status = "failed";
        item.error = error instanceof Error ? error.message.slice(0, 800) : "Could not queue change";
        dirty = true;
      }
    }
    // Persist every declaration and its operation id before releasing even a
    // provider. This means a receiver always sees the complete grant set, and
    // a process restart can safely resume the blocked group below.
    this.updateWithBase(change.id, "applying", items, this.baseRevision(change.environmentId));
    if (rpcParticipants.size && this.resumeRpcOperations(change, items, payload, rpcDependencies)) dirty = true;
    if (dirty) this.updateWithBase(change.id, "applying", items, this.baseRevision(change.environmentId));
  }

  private enqueue(item: ChangeItem, payload: ChangePayload, environmentId: string, changeId: string, initiallyBlocked = false): string {
    if (item.kind === "resource") {
      if (item.action === "create") {
        const resource = payload.resources.find((entry) => entry.name === item.name)!;
        const existing = this.resources(environmentId).find((entry) => entry.name === resource.name);
        if (existing) return this.store.resources.retryResource(existing.id);
        const created = this.store.resources.createResource(environmentId, resource.name, resource.type, resource.pool ? { pool: resource.pool } : {});
        this.resourceCreationHook?.(changeId, environmentId, resource.name, created.resourceId);
        return created.operationId;
      }
      if (item.action === "retain" || item.action === "noop") return "";
      throw new Error(`Resource ${item.action} is not supported`);
    }
    if (item.action === "retain" || item.action === "noop") return "";
    if (item.action === "start" || item.action === "stop" || item.action === "restart" || item.action === "rollback") {
      const action = payload.actions.find((entry) => entry.serviceId === this.serviceId(environmentId, item.name));
      const id = action?.serviceId ?? this.serviceId(environmentId, item.name);
      if (!id) throw new Error("Service was not found");
      if (item.action === "rollback") return this.store.rollback(id, `change:${changeId}:${item.name}:rollback:${item.attempt}`).operationId;
      if (item.action === "restart") return this.store.restart(id, `change:${changeId}:${item.name}:restart:${item.attempt}`).operationId;
      return this.store.setDesired(id, item.action === "start" ? "running" : "stopped", `change:${changeId}:${item.name}:${item.action}:${item.attempt}`).operationId;
    }
    const service = payload.services.find((entry) => entry.name === item.name)!;
    const spec = this.resolveSpec(service, environmentId, true);
    const id = this.serviceId(environmentId, item.name);
    const plannedLinkTargets = new Set(payload.services.map((entry) => entry.name));
    const plannedRpcDeclarations = this.rpcDeclarations(payload, environmentId);
    if (id) {
      this.copyGitHubAppSource(payload.sourceEnvironmentId, item.name, id);
      return this.store.deploy(id, spec, `change:${changeId}:${item.name}:deploy:${item.attempt}`, false, false, false, false, false, false, plannedLinkTargets, plannedRpcDeclarations, initiallyBlocked).operationId;
    }
    const created = this.store.createService(
      environmentId,
      item.name,
      spec,
      `change:${changeId}:${item.name}:create:${item.attempt}`,
      plannedLinkTargets,
      plannedRpcDeclarations,
      initiallyBlocked,
      (serviceId) => {
        this.serviceCreationHook?.(changeId, serviceId);
        this.copyGitHubAppSource(payload.sourceEnvironmentId, item.name, serviceId);
      },
    );
    return created.operationId;
  }

  private diff(payload: ChangePayload, environmentId: string): ChangeItem[] {
    const existingResources = new Map(this.resources(environmentId).map((item) => [item.name, item]));
    const existingServices = new Map(this.services(environmentId).map((item) => [item.name, item]));
    const rpcRefreshProviders = this.rpcRefreshProviders(payload, environmentId);
    const items: ChangeItem[] = [];
    for (const resource of payload.resources) {
      const current = existingResources.get(resource.name);
      if (current && (current.type !== resource.type || current.pool !== resource.pool))
        throw new Error("Changing a resource type or connection pool requires a new resource name");
      items.push({ kind: "resource", name: resource.name, action: current ? (current.type === resource.type ? "noop" : "update") : "create", status: current?.type === resource.type ? "applied" : "pending", ...(current && current.type !== resource.type ? { fields: ["type"] } : {}) });
    }
    if (payload.sourceEnvironmentId) for (const current of existingResources.values()) if (!payload.resources.some((item) => item.name === current.name)) items.push({ kind: "resource", name: current.name, action: "retain", status: "retained" });
    for (const service of payload.services) {
      const current = existingServices.get(service.name);
      if (!current) items.push({ kind: "service", name: service.name, action: "create", status: "pending" });
      else {
        const currentSpec = { ...current.spec, variables: this.store.resources.revisionVariables(current.revisionId) };
        const declaredResources = new Set(payload.resources.map((item) => item.name));
        const currentResourceNames = new Set(this.resources(environmentId).map((item) => item.name));
        const requestedBindings = service.bindings ?? Object.fromEntries(Object.entries(current.spec.bindings).map(([alias, id]) => [alias, this.resources(environmentId).find((resource) => resource.id === id)?.name ?? ""]));
        const unresolved = Object.values(requestedBindings).filter((name) => !currentResourceNames.has(name));
        if (unresolved.length > 0) {
          if (unresolved.some((name) => !declaredResources.has(name)))
            throw new Error("A binding references an unknown resource");
          items.push({ kind: "service", name: service.name, action: "update", status: "pending", fields: ["bindings"] });
        } else {
          const desired = this.resolveSpec(service, environmentId, true);
          const same = JSON.stringify(this.normalizeSpec(desired)) === JSON.stringify(this.normalizeSpec(currentSpec));
          const defaultsChanged = JSON.stringify(this.store.sharedVariables.resolve(environmentId, desired.variables)) !== JSON.stringify(this.store.resources.revisionEffectiveVariables(current.revisionId));
          const forced = same && (rpcRefreshProviders.has(service.name) || defaultsChanged);
          const fields = Array.from(new Set([
            ...(same ? [] : this.changedFields(desired, currentSpec)),
            ...(rpcRefreshProviders.has(service.name) ? ["rpcGrants"] : []),
            ...(defaultsChanged ? ["variables"] : []),
          ]));
          items.push({ kind: "service", name: service.name, action: same && !forced ? "noop" : "update", status: same && !forced ? "applied" : "pending", ...(same && !forced ? {} : { fields }) });
        }
      }
    }
    if (payload.sourceEnvironmentId) for (const current of existingServices.values()) if (!payload.services.some((item) => item.name === current.name)) items.push({ kind: "service", name: current.name, action: "retain", status: "retained" });
    for (const action of payload.actions) {
      const service = this.services(environmentId).find((entry) => entry.id === action.serviceId);
      if (!service) throw new Error("Action service does not belong to its environment");
      if (action.action === "restart" && (service.desired !== "running" || service.state !== "running" || !service.containerId))
        throw new Error("Only a running service with an active container can be restarted");
      items.push({ kind: "service", name: service.name, action: action.action, status: "pending" });
    }
    return items;
  }

  private syncPayload(sourceId: string, targetId: string, preview: boolean): ChangePayload {
    const sourceServices = this.services(sourceId);
    const sourceResources = this.resources(sourceId);
    return {
      environmentId: targetId,
      sourceEnvironmentId: sourceId,
      resources: sourceResources.map((item): ResourceInput => ({ name: item.name, type: item.type, ...(item.pool ? { pool: item.pool } : {}) })),
      services: sourceServices.map((service) => this.syncServiceInput(service, sourceResources, preview && service.kind === "web" ? [`${this.previewDomain(targetId, service.name)}.localhost`] : undefined)),
      actions: [],
    };
  }

  private selectedSyncPayload(sourceId: string, targetId: string, selection: { services: string[]; resources: string[] }): ChangePayload {
    const sourceServices = new Map(this.services(sourceId).map((service) => [service.name, service]));
    const sourceResources = new Map(this.resources(sourceId).map((resource) => [resource.name, resource]));
    const targetServices = new Map(this.services(targetId).map((service) => [service.name, service]));
    const targetResources = new Map(this.resources(targetId).map((resource) => [resource.name, resource]));
    const selectedServices = new Set(selection.services);
    const selectedResources = new Set(selection.resources);
    for (const name of selectedServices) if (!sourceServices.has(name)) throw new Error(`Selected service ${name} was not found in the source environment`);
    for (const name of selectedResources) if (!sourceResources.has(name)) throw new Error(`Selected resource ${name} was not found in the source environment`);

    for (const name of selectedResources) {
      const source = sourceResources.get(name)!;
      const target = targetResources.get(name);
      if (target && target.type !== source.type) throw new Error(`Selected resource ${name} conflicts with the target environment`);
    }
    for (const name of selectedServices) {
      const service = sourceServices.get(name)!;
      for (const [alias, id] of Object.entries(service.bindings)) {
        const sourceResource = [...sourceResources.values()].find((resource) => resource.id === id);
        if (!sourceResource) throw new Error(`Selected service ${name} has an unavailable binding ${alias}`);
        const target = targetResources.get(sourceResource.name);
        if (!selectedResources.has(sourceResource.name) && (!target || target.type !== sourceResource.type))
          throw new Error(`Selected service ${name} requires resource ${sourceResource.name}`);
      }
      for (const linked of Object.values(service.spec.links ?? {})) {
        if (!selectedServices.has(linked) && !targetServices.has(linked))
          throw new Error(`Selected service ${name} requires service ${linked}`);
      }
      for (const binding of Object.values(service.spec.rpcBindings ?? {})) {
        if (!selectedServices.has(binding.service) && !targetServices.has(binding.service))
          throw new Error(`Selected service ${name} requires RPC service ${binding.service}`);
      }
    }
    const sourceResourceList = [...sourceResources.values()];
    return {
      environmentId: targetId,
      sourceEnvironmentId: sourceId,
      resources: selection.resources.map((name) => {
        const resource = sourceResources.get(name)!;
        return { name: resource.name, type: resource.type, ...(resource.pool ? { pool: resource.pool } : {}) };
      }),
      services: selection.services.map((name) => this.syncServiceInput(sourceServices.get(name)!, sourceResourceList)),
      actions: [],
    };
  }

  private syncServiceInput(service: ReturnType<Changes["services"]>[number], sourceResources: ReturnType<Changes["resources"]>, domains?: string[]): ServiceInput {
    return {
      name: service.name,
      kind: service.kind as ServiceSpec["kind"],
      ...(service.git ? { git: copy(service.git) } : { image: service.image }),
      ...(service.port ? { port: service.port } : {}),
      ...(domains ? { domains } : {}),
      bindings: Object.fromEntries(Object.entries(service.bindings).map(([alias, id]) => [alias, sourceResources.find((item) => item.id === id)?.name ?? ""])),
      ...(service.links ? { links: copy(service.links) } : {}),
      ...(service.spec.preDeploy ? { preDeploy: copy(service.spec.preDeploy) } : {}),
      // Sync is an explicit desired-state copy. Include an empty declaration
      // so a source with no volumes removes stale target declarations.
      volumes: copy(service.spec.volumes ?? []),
      ...(service.spec.rpc ? { rpc: copy(service.spec.rpc) } : {}),
      ...(service.spec.rpcBindings && Object.keys(service.spec.rpcBindings).length ? { rpcBindings: copy(service.spec.rpcBindings) } : {}),
      limits: copy(service.limits),
    };
  }

  private selectedSyncRequest(input: unknown): { environmentId: string; sourceEnvironmentId: string; selection: { services: string[]; resources: string[] } } {
    if (!isRecord(input) || Object.keys(input).length !== 3 || !Object.hasOwn(input, "environmentId") || !Object.hasOwn(input, "sourceEnvironmentId") || !Object.hasOwn(input, "selection") ||
      typeof input.environmentId !== "string" || typeof input.sourceEnvironmentId !== "string" || !isRecord(input.selection) ||
      Object.keys(input.selection).length !== 2 || !Object.hasOwn(input.selection, "services") || !Object.hasOwn(input.selection, "resources"))
      throw new Error("A selected sync request is invalid");
    const parse = (value: unknown, label: "service" | "resource", expression: RegExp): string[] => {
      if (!Array.isArray(value) || value.length > 100 || value.some((name) => typeof name !== "string" || !expression.test(name)))
        throw new Error(`Selected ${label} names are invalid`);
      if (new Set(value).size !== value.length) throw new Error(`Selected ${label} names must be unique`);
      return value as string[];
    };
    const services = parse(input.selection.services, "service", /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/);
    const resources = parse(input.selection.resources, "resource", /^[a-z][a-z0-9-]{0,62}$/);
    if (services.length + resources.length === 0) throw new Error("A selected sync needs at least one service or resource");
    return { environmentId: input.environmentId, sourceEnvironmentId: input.sourceEnvironmentId, selection: { services, resources } };
  }

  private payload(input: unknown): ChangePayload {
    if (!isRecord(input) || typeof input.environmentId !== "string") throw new Error("A change environment is required");
    const asResources = Array.isArray(input.resources) ? input.resources : [];
    const asServices = Array.isArray(input.services) ? input.services : [];
    const asActions = Array.isArray(input.actions) ? input.actions : [];
    const resources: ResourceInput[] = asResources.map((item): ResourceInput => {
      if (!isRecord(item) || typeof item.name !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(item.name) || (item.type !== "postgresql" && item.type !== "mysql" && item.type !== "mariadb" && item.type !== "valkey") || (item.pool !== undefined && item.pool !== "pgbouncer") || (item.pool === "pgbouncer" && item.type !== "postgresql")) throw new Error("A resource declaration is invalid");
      return { name: item.name, type: item.type, ...(item.pool === "pgbouncer" ? { pool: "pgbouncer" as const } : {}) };
    });
    const services: ServiceInput[] = asServices.map((item): ServiceInput => {
      if (!isRecord(item) || typeof item.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/.test(item.name) || (item.kind !== "web" && item.kind !== "bot" && item.kind !== "job")) throw new Error("A service declaration is invalid");
      const image = typeof item.image === "string" ? item.image : undefined;
      const git = isRecord(item.git) && typeof item.git.url === "string" ? { url: item.git.url, ...(typeof item.git.ref === "string" ? { ref: item.git.ref } : {}), ...(typeof item.git.subdirectory === "string" ? { subdirectory: item.git.subdirectory } : {}) } : undefined;
      if (Boolean(image) === Boolean(git)) throw new Error("A service needs one source");
      const map = (value: unknown) => isRecord(value) && Object.values(value).every((entry) => typeof entry === "string") ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, String(entry)])) : {};
      const limits = isRecord(item.limits) ? item.limits as ServiceSpec["limits"] : {};
      const submitted = { ...item, name: undefined } as Record<string, unknown>;
      if (submitted.rpc === null) delete submitted.rpc;
      if (submitted.rpcBindings === null) delete submitted.rpcBindings;
      // Stored normal form contains an empty domains array for a bot. The
      // public validator correctly forbids callers from supplying that field.
      if (item.kind === "bot" || item.kind === "job") delete submitted.domains;
      const validated = serviceSpec(submitted, true);
      if (!validated) throw new Error("A service declaration is invalid");
      const bindings = map(item.bindings);
      const variables = Object.hasOwn(item, "variables") ? map(item.variables) : undefined;
      if (variables) validateReferences(variables, bindings);
      return {
        name: item.name, kind: validated.kind, ...(image ? { image } : { git: git! }), ...(validated.port === undefined ? {} : { port: validated.port }),
        ...(Object.hasOwn(item, "domains") ? { domains: validated.domains } : {}), ...(Object.hasOwn(item, "bindings") ? { bindings } : {}),
        ...(variables === undefined ? {} : { variables }), ...(Object.hasOwn(item, "links") ? { links: map(item.links) } : {}),
        ...(Object.hasOwn(item, "preDeploy") && validated.preDeploy !== undefined ? { preDeploy: validated.preDeploy } : {}),
        ...(Object.hasOwn(item, "command") && validated.command !== undefined ? { command: validated.command } : {}),
        ...(Object.hasOwn(item, "volumes") ? { volumes: validated.volumes ?? [] } : {}),
        ...(Object.hasOwn(item, "rpc") ? { rpc: item.rpc === null ? null : validated.rpc } : {}),
        ...(Object.hasOwn(item, "rpcBindings") ? { rpcBindings: item.rpcBindings === null ? null : validated.rpcBindings } : {}),
        limits: validated.limits,
      };
    });
    const actions = asActions.map((item) => {
      if (!isRecord(item) || typeof item.serviceId !== "string" || !["start", "stop", "restart", "rollback"].includes(String(item.action))) throw new Error("A service action is invalid");
      return { serviceId: item.serviceId, action: item.action as ActionInput["action"] };
    });
    if (new Set(resources.map((item) => item.name)).size !== resources.length || new Set(services.map((item) => item.name)).size !== services.length) throw new Error("Resource and service names must be unique");
    return { environmentId: input.environmentId, ...(typeof input.sourceEnvironmentId === "string" ? { sourceEnvironmentId: input.sourceEnvironmentId } : {}), resources, services, actions };
  }

  private resolveSpec(service: ServiceInput, environmentId: string, preserveTarget = false): ServiceSpec {
    const current = this.services(environmentId).find((item) => item.name === service.name);
    const targetVariables = preserveTarget && current ? this.store.resources.revisionVariables(current.revisionId) : undefined;
    const variables = service.variables === undefined ? targetVariables ?? {} : service.variables;
    const logicalBindings = service.bindings === undefined && current
      ? Object.fromEntries(Object.entries(current.spec.bindings).map(([alias, id]) => [alias, this.resources(environmentId).find((resource) => resource.id === id)?.name ?? ""]))
      : service.bindings ?? {};
    validateReferences(variables, logicalBindings);
    const resources = new Map(this.resources(environmentId).map((item) => [item.name, item.id]));
    const bindings = Object.fromEntries(Object.entries(logicalBindings).map(([alias, name]) => {
      const id = resources.get(name);
      if (!id) throw new Error(`Binding ${alias} references an unknown resource`);
      return [alias, id];
    }));
    const links = service.links === undefined && current ? current.spec.links : service.links;
    const preDeploy = service.preDeploy === undefined && current ? current.spec.preDeploy : service.preDeploy;
    const rpc = service.rpc === undefined && current ? current.spec.rpc : service.rpc ?? undefined;
    const rpcBindings = service.rpcBindings === undefined && current ? current.spec.rpcBindings : service.rpcBindings ?? undefined;
    // A Change may omit volumes while changing an unrelated part of a service.
    // Keep the current declaration in that case. An explicit empty array is a
    // deliberate detach request and must reach the Agent as an empty spec.
    const volumes = (service.volumes === undefined && current ? current.spec.volumes : service.volumes) ?? [];
    const domains = service.domains === undefined && current ? current.spec.domains : service.domains ?? [];
    return { source: service.image ? { kind: "image", image: service.image } : { kind: "git", ...service.git! }, kind: service.kind, ...(service.port ? { port: service.port } : {}), domains, variables, bindings, ...(links && Object.keys(links).length ? { links } : {}), ...(preDeploy && preDeploy.length ? { preDeploy: [...preDeploy] } : {}), ...(volumes.length ? { volumes: copy(volumes) } : {}), ...(rpc ? { rpc } : {}), ...(rpcBindings && Object.keys(rpcBindings).length ? { rpcBindings } : {}), limits: service.limits } as ServiceSpec;
  }

  private changedFields(left: ServiceSpec, right: ServiceSpec): string[] {
    const normalizedLeft = this.normalizeSpec(left), normalizedRight = this.normalizeSpec(right);
    return ["source", "kind", "port", "domains", "variables", "bindings", "links", "preDeploy", "volumes", "rpc", "rpcBindings", "limits"].filter((field) => JSON.stringify(normalizedLeft[field as keyof ServiceSpec]) !== JSON.stringify(normalizedRight[field as keyof ServiceSpec]));
  }
  private normalizeSpec(spec: ServiceSpec): ServiceSpec {
    const normalized = copy(spec);
    if (!normalized.links || Object.keys(normalized.links).length === 0) delete normalized.links;
    if (!normalized.volumes || normalized.volumes.length === 0) delete normalized.volumes;
    if (!normalized.rpcBindings || Object.keys(normalized.rpcBindings).length === 0) delete normalized.rpcBindings;
    if (!normalized.rpc) delete normalized.rpc;
    return normalized;
  }
  private serviceInputFromCurrent(service: ReturnType<Changes["services"]>[number]): ServiceInput {
    const resources = this.resources(service.environmentId);
    return {
      name: service.name, kind: service.kind,
      ...(service.git ? { git: copy(service.git) } : { image: service.image }),
      ...(service.port ? { port: service.port } : {}), domains: copy(service.spec.domains),
      bindings: Object.fromEntries(Object.entries(service.bindings).map(([alias, id]) => [alias, resources.find((resource) => resource.id === id)?.name ?? ""])),
      ...(service.spec.links && Object.keys(service.spec.links).length ? { links: copy(service.spec.links) } : {}),
      ...(service.spec.preDeploy ? { preDeploy: copy(service.spec.preDeploy) } : {}),
      ...(service.spec.volumes?.length ? { volumes: copy(service.spec.volumes) } : {}),
      ...(service.spec.rpc ? { rpc: copy(service.spec.rpc) } : {}),
      ...(service.spec.rpcBindings && Object.keys(service.spec.rpcBindings).length ? { rpcBindings: copy(service.spec.rpcBindings) } : {}),
      limits: copy(service.limits),
    };
  }
  private servicesForId(serviceId: string): ReturnType<Changes["services"]>[number] | null {
    return this.store.state().services.find((service) => service.id === serviceId) as ReturnType<Changes["services"]>[number] | undefined ?? null;
  }
  private expandRpcProviders(payload: ChangePayload, environmentId: string): ChangePayload {
    const existing = new Map(this.services(environmentId).map((service) => [service.name, service]));
    const targets = new Set<string>();
    for (const input of payload.services) {
      const prior = existing.get(input.name)?.spec.rpcBindings ?? {};
      const next = input.rpcBindings === undefined ? prior : input.rpcBindings ?? {};
      if (JSON.stringify(prior) === JSON.stringify(next)) continue;
      for (const binding of Object.values(prior)) targets.add(binding.service);
      for (const binding of Object.values(next)) targets.add(binding.service);
    }
    const services = [...payload.services];
    for (const target of targets) {
      const provider = existing.get(target);
      if (provider && !services.some((service) => service.name === target)) services.push(this.serviceInputFromCurrent(provider));
    }
    return { ...payload, services };
  }
  private rpcRefreshProviders(payload: ChangePayload, environmentId: string): Set<string> {
    const existing = new Map(this.services(environmentId).map((service) => [service.name, service]));
    const targets = new Set<string>();
    for (const input of payload.services) {
      const prior = existing.get(input.name)?.spec.rpcBindings ?? {};
      const next = input.rpcBindings === undefined ? prior : input.rpcBindings ?? {};
      if (JSON.stringify(prior) === JSON.stringify(next)) continue;
      for (const binding of Object.values(prior)) targets.add(binding.service);
      for (const binding of Object.values(next)) targets.add(binding.service);
    }
    return targets;
  }
  private rpcDeclarations(payload: ChangePayload, environmentId: string): RpcServiceDeclaration[] {
    const existing = new Map(this.services(environmentId).map((service) => [service.name, service]));
    const overrides = new Map(payload.services.map((service) => [service.name, service]));
    const names = new Set([...existing.keys(), ...overrides.keys()]);
    return [...names].map((name) => {
      const current = existing.get(name);
      const input = overrides.get(name);
      return {
        name, kind: input?.kind ?? current!.kind,
        port: input?.port ?? current?.port,
        rpc: input?.rpc === undefined ? current?.spec.rpc : input.rpc ?? undefined,
        rpcBindings: input?.rpcBindings === undefined ? current?.spec.rpcBindings : input.rpcBindings ?? undefined,
      };
    });
  }
  private validateRpcGraph(payload: ChangePayload, environmentId: string): void {
    const prior = this.services(environmentId).map((service) => ({ name: service.name, kind: service.kind, port: service.port, rpc: service.spec.rpc, rpcBindings: service.spec.rpcBindings }));
    validateRpcEnvironment(this.rpcDeclarations(payload, environmentId), prior);
  }
  /** Returns only dependencies that need a newly queued provider revision.
   * Existing, already-applied providers do not unnecessarily delay callers. */
  private rpcOperationDependencies(payload: ChangePayload, environmentId: string, items: ChangeItem[]): Map<string, string[]> {
    const changing = new Set(items.filter((item) => item.kind === "service" && ["pending", "queued", "running"].includes(item.status) && (item.action === "create" || item.action === "update")).map((item) => item.name));
    const existing = new Map(this.services(environmentId).map((service) => [service.name, service]));
    const graph = new Map<string, string[]>();
    for (const caller of this.rpcDeclarations(payload, environmentId)) {
      if (!changing.has(caller.name)) continue;
      const priorBindings = existing.get(caller.name)?.spec.rpcBindings ?? {};
      // A binding replacement must not start its caller between adding the
      // new receiver grant and revoking the old one. Both receiver revisions
      // are providers for ordering purposes, even though the final runtime
      // declaration naturally contains only the new binding.
      const providers = [...new Set([
        ...Object.values(priorBindings).map((binding) => binding.service),
        ...Object.values(caller.rpcBindings ?? {}).map((binding) => binding.service),
      ].filter((provider) => changing.has(provider)))];
      if (providers.length) graph.set(caller.name, providers);
    }
    return graph;
  }
  /** Adds durable prerequisite rows and releases only the complete RPC group.
   * It is intentionally idempotent: tick() uses it to recover an interruption
   * after the Change row was written but before operations were activated. */
  private resumeRpcOperations(change: Change, items: ChangeItem[], payload: ChangePayload, dependencies = this.rpcOperationDependencies(payload, change.environmentId, items)): boolean {
    const participants = new Set([...dependencies.entries()].flatMap(([caller, providers]) => [caller, ...providers]));
    if (!participants.size) return false;
    const operationByName = new Map(items.filter((item) => item.kind === "service" && item.operationId && item.status === "queued").map((item) => [item.name, item.operationId!]));
    let changed = false;
    for (const [caller, providers] of dependencies) {
      const callerItem = items.find((item) => item.kind === "service" && item.name === caller);
      if (!callerItem || callerItem.status !== "queued" || !callerItem.operationId) continue;
      const failedProvider = providers.some((provider) => items.find((item) => item.kind === "service" && item.name === provider)?.status === "failed");
      if (failedProvider) {
        this.store.failBlockedOperation(callerItem.operationId);
        callerItem.status = "failed";
        callerItem.error = "A required RPC provider update could not be queued";
        changed = true;
        continue;
      }
      const prerequisites = providers
        .filter((provider) => !this.rpcInSameCycle(caller, provider, dependencies))
        .map((provider) => operationByName.get(provider))
        .filter((operation): operation is string => Boolean(operation));
      this.store.setOperationDependencies(callerItem.operationId, prerequisites);
    }
    this.store.activateOperations([...operationByName.entries()].filter(([name]) => participants.has(name)).map(([, operationId]) => operationId));
    return changed;
  }
  private rpcInSameCycle(caller: string, provider: string, graph: ReadonlyMap<string, readonly string[]>): boolean {
    const seen = new Set<string>();
    const visit = (current: string): boolean => {
      if (current === caller) return true;
      if (seen.has(current)) return false;
      seen.add(current);
      return (graph.get(current) ?? []).some(visit);
    };
    return visit(provider);
  }
  private resourceReady(environmentId: string, name: string): boolean {
    return this.resources(environmentId).find((resource) => resource.name === name)?.state === "running";
  }
  private services(environmentId: string): Array<ReturnType<Store["state"]>["services"][number] & { spec: ServiceSpec }> { return this.store.state().services.filter((item) => item.environmentId === environmentId) as Array<ReturnType<Store["state"]>["services"][number] & { spec: ServiceSpec }>; }
  /** Carries the private-App source constraint into environment syncs and
   * previews. A disconnected App source must never become an unauthenticated
   * ordinary Git clone merely because it was copied to another environment. */
  private copyGitHubAppSource(sourceEnvironmentId: string | undefined, name: string, targetServiceId: string): void {
    if (!sourceEnvironmentId) return;
    const source = this.services(sourceEnvironmentId).find((item) => item.name === name);
    if (!source || !this.store.requiresGitHubAppSource(source.id)) return;
    const repository = source.git ? githubRepository(source.git.url) : null;
    if (!repository) throw new Error("GitHub App source no longer has a valid GitHub repository");
    this.store.markGitHubAppSource(targetServiceId, repository);
  }
  private resources(environmentId: string) { return this.store.resources.listResources().filter((item) => item.environmentId === environmentId); }
  private serviceId(environmentId: string, name: string): string | null { return this.services(environmentId).find((item) => item.name === name)?.id ?? null; }
  private environment(id: string) { const environment = this.store.environment(id); if (!environment) throw new Error("Environment not found"); return environment; }
  private assertSync(target: ReturnType<Store["environment"]> & object, sourceId: string): void { const source = this.environment(sourceId); if (source.projectId !== (target as { projectId: string }).projectId) throw new Error("Environments can only sync within one project"); }
  private baseRevision(environmentId: string): string {
    const sharedVariables = this.store.sharedVariables.versionForEnvironment(environmentId);
    return revision({
      services: this.services(environmentId).map((item) => ({ id: item.id, revisionId: item.revisionId, desired: item.desired })),
      resources: this.resources(environmentId).map((item) => ({ id: item.id, name: item.name, type: item.type })),
      ...(sharedVariables ? { sharedVariables } : {}),
    });
  }
  private previewDomain(environmentId: string, serviceName: string): string { return `pr-${environmentId.slice(0, 8)}-${serviceName.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 50)}`.slice(0, 63).replace(/-+$/g, "") || `pr-${environmentId.slice(0, 8)}`; }
  private insert(change: Change, encryptedPayload: string): void { this.store.db.prepare("INSERT INTO changes(id, environment_id, source_environment_id, status, base_revision, spec_hash, encrypted_payload, items_json, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(change.id, change.environmentId, change.sourceEnvironmentId, change.status, change.baseRevision, change.specHash, encryptedPayload, JSON.stringify(change.items), change.expiresAt, change.createdAt, change.updatedAt); }
  private status(id: string, status: ChangeStatus): Change { this.store.db.prepare("UPDATE changes SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), id); return this.get(id)!; }
  private update(id: string, status: ChangeStatus, items: ChangeItem[]): void { this.store.db.prepare("UPDATE changes SET status = ?, items_json = ?, updated_at = ? WHERE id = ?").run(status, JSON.stringify(items), Date.now(), id); }
  private updateWithBase(id: string, status: ChangeStatus, items: ChangeItem[], baseRevision: string): void { this.store.db.prepare("UPDATE changes SET status = ?, items_json = ?, base_revision = ?, updated_at = ? WHERE id = ?").run(status, JSON.stringify(items), baseRevision, Date.now(), id); }
  private encryptedPayload(id: string): string { const row = this.store.db.prepare("SELECT encrypted_payload FROM changes WHERE id = ?").get(id) as { encrypted_payload: string } | undefined; if (!row) throw new Error("Change not found"); return row.encrypted_payload; }
  private resourceOperation(id: string): { state: string; error: string | null } | null { return this.store.db.prepare("SELECT state, error FROM resource_operations WHERE id = ?").get(id) as { state: string; error: string | null } | undefined ?? null; }
  private environmentsExpired(): Array<{ id: string }> { return this.store.db.prepare("SELECT id FROM environments WHERE source_environment_id IS NOT NULL AND closed_at IS NULL AND expires_at <= ?").all(Date.now()) as Array<{ id: string }>; }
  private map(row: Record<string, unknown>): Change { return { id: String(row.id), environmentId: String(row.environment_id), sourceEnvironmentId: row.source_environment_id as string | null, status: row.status as ChangeStatus, baseRevision: String(row.base_revision), specHash: String(row.spec_hash), expiresAt: Number(row.expires_at), items: JSON.parse(String(row.items_json)) as ChangeItem[], createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) }; }

  private atomic<T>(name: string, operation: () => T): T {
    const savepoint = `changes_${name}`;
    this.store.db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = operation();
      this.store.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      this.store.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      this.store.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      throw error;
    }
  }

  private validateLinkGraph(payload: ChangePayload, environmentId: string): void {
    const items = payload.services.map((service): ChangeItem => ({
      kind: "service",
      name: service.name,
      action: "create",
      status: "pending",
    }));
    this.orderedPending(items, payload, environmentId);
  }

  private orderedPending(items: ChangeItem[], payload: ChangePayload, environmentId: string): ChangeItem[] {
    const pending = items.filter((item) => item.status === "pending");
    const resourceItems = pending.filter((item) => item.kind === "resource");
    const serviceItems = pending.filter((item) => item.kind === "service");
    const serviceInputs = new Map(payload.services.map((item) => [item.name, item]));
    const existing = new Map(this.services(environmentId).map((item) => [item.name, item]));
    for (const [name, source] of serviceInputs) {
      for (const target of Object.values(source.links ?? {})) {
        const planned = serviceInputs.get(target);
        const known = planned ?? existing.get(target);
        if (!known) throw new Error(`Service link ${target} was not found in this environment`);
        const kind = planned?.kind ?? known!.kind;
        const port = planned?.port ?? known!.port;
        if (kind !== "web" || !port) throw new Error(`Service link ${target} must target a web service with a port`);
        if (target === name) throw new Error("A service cannot link to itself");
      }
    }
    return [...resourceItems, ...serviceItems];
  }
}
