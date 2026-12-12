import { createHash, randomUUID } from "node:crypto";
import type { ResourceType } from "./resources.ts";
import type { ServiceSpec } from "./types.ts";
import { Store } from "./store.ts";
import { serviceSpec } from "./service-spec.ts";
import { validateReferences } from "./references.ts";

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
  action: "create" | "update" | "noop" | "retain" | "start" | "stop" | "rollback";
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

type ResourceInput = { name: string; type: ResourceType };
type ServiceInput = Omit<ServiceSpec, "source" | "bindings" | "variables" | "domains"> & {
  name: string;
  image?: string;
  git?: { url: string; ref?: string; subdirectory?: string };
  bindings?: Record<string, string>;
  variables?: Record<string, string>;
  domains?: string[];
  /** Alias to a logical web service in the same environment. */
  links?: Record<string, string>;
};
type ActionInput = { serviceId: string; action: "start" | "stop" | "rollback" };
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

/**
 * Durable, encrypted declarations for protected deployments.  It deliberately
 * advances a service only after approval, then waits for the regular agent
 * operation to settle before recording the item outcome.
 */
export class Changes {
  private readonly store: Store;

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

  plan(input: unknown, internalSync = false): Change {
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
    this.validateLinkGraph(payload, environment.id);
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

  act(id: string, action: string, specHash: string): Change {
    const change = this.get(id);
    if (!change) throw new Error("Change not found");
    if (change.specHash !== specHash) throw new Error("Change specification has changed");
    if (this.environment(change.environmentId).closedAt) throw new Error("Environment is closed");
    if (Date.now() > change.expiresAt && ["awaiting_approval", "validated", "approved"].includes(change.status)) {
      this.status(id, "discarded");
      throw new Error("Change has expired");
    }
    if (action === "approve") {
      if (change.status !== "awaiting_approval") throw new Error("Change cannot be approved");
      return this.status(id, "approved");
    }
    if (action === "reject") {
      if (!["awaiting_approval", "approved"].includes(change.status)) throw new Error("Change cannot be rejected");
      return this.status(id, "rejected");
    }
    if (action === "discard") {
      if (["applying", "applied"].includes(change.status)) throw new Error("Change cannot be discarded");
      return this.status(id, "discarded");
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

  /** Records terminal operation states and advances the next dependency group. */
  tick(): void {
    for (const change of this.list().filter((item) => item.status === "applying")) {
      if (Date.now() > change.expiresAt || this.environment(change.environmentId).closedAt) {
        this.update(change.id, "discarded", change.items);
        continue;
      }
      let dirty = false;
      const items = copy(change.items);
      for (const item of items) {
        if ((item.status !== "queued" && item.status !== "running") || !item.operationId) continue;
        const operation = item.kind === "service"
          ? this.store.getOperation(item.operationId)
          : this.resourceOperation(item.operationId);
        if (!operation) continue;
        if (operation.state === "succeeded") {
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
      return;
    }
    const payload = givenPayload ?? this.payload(this.store.vault.decrypt<unknown>(this.encryptedPayload(change.id)));
    const resourcesReady = items.filter((item) => item.kind === "resource").every((item) => item.status === "applied" || item.action === "noop" || item.action === "retain");
    let dirty = false;
    for (const item of this.orderedPending(items, payload, change.environmentId)) {
      if (item.status !== "pending") continue;
      if (item.kind === "service" && !resourcesReady) continue;
      if (item.kind === "service" && !this.linksReady(item.name, payload, change.environmentId)) {
        if (this.linkTargetIsBlocked(item.name, payload, change.environmentId)) {
          item.status = "failed";
          item.error = "A linked upstream service is stopped or failed";
          dirty = true;
        }
        continue;
      }
      try {
        item.attempt = (item.attempt ?? 0) + 1;
        const operationId = this.enqueue(item, payload, change.environmentId, change.id);
        item.operationId = operationId;
        item.status = "queued";
        dirty = true;
      } catch (error) {
        item.status = "failed";
        item.error = error instanceof Error ? error.message.slice(0, 800) : "Could not queue change";
        dirty = true;
      }
    }
    this.updateWithBase(change.id, "applying", items, this.baseRevision(change.environmentId));
  }

  private enqueue(item: ChangeItem, payload: ChangePayload, environmentId: string, changeId: string): string {
    if (item.kind === "resource") {
      if (item.action === "create") {
        const resource = payload.resources.find((entry) => entry.name === item.name)!;
        const existing = this.resources(environmentId).find((entry) => entry.name === resource.name);
        if (existing) return this.store.resources.retryResource(existing.id);
        return this.store.resources.createResource(environmentId, resource.name, resource.type).operationId;
      }
      if (item.action === "retain" || item.action === "noop") return "";
      throw new Error(`Resource ${item.action} is not supported`);
    }
    if (item.action === "retain" || item.action === "noop") return "";
    if (item.action === "start" || item.action === "stop" || item.action === "rollback") {
      const action = payload.actions.find((entry) => entry.serviceId === this.serviceId(environmentId, item.name));
      const id = action?.serviceId ?? this.serviceId(environmentId, item.name);
      if (!id) throw new Error("Service was not found");
      return item.action === "rollback" ? this.store.rollback(id, `change:${changeId}:${item.name}:rollback:${item.attempt}`).operationId : this.store.setDesired(id, item.action === "start" ? "running" : "stopped", `change:${changeId}:${item.name}:${item.action}:${item.attempt}`).operationId;
    }
    const service = payload.services.find((entry) => entry.name === item.name)!;
    const spec = this.resolveSpec(service, environmentId, true);
    const id = this.serviceId(environmentId, item.name);
    return id
      ? this.store.deploy(id, spec, `change:${changeId}:${item.name}:deploy:${item.attempt}`).operationId
      : this.store.createService(environmentId, item.name, spec, `change:${changeId}:${item.name}:create:${item.attempt}`).operationId;
  }

  private diff(payload: ChangePayload, environmentId: string): ChangeItem[] {
    const existingResources = new Map(this.resources(environmentId).map((item) => [item.name, item]));
    const existingServices = new Map(this.services(environmentId).map((item) => [item.name, item]));
    const items: ChangeItem[] = [];
    for (const resource of payload.resources) {
      const current = existingResources.get(resource.name);
      if (current && current.type !== resource.type)
        throw new Error("Changing a resource type requires a new resource name");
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
          const same = JSON.stringify(desired) === JSON.stringify(currentSpec);
          items.push({ kind: "service", name: service.name, action: same ? "noop" : "update", status: same ? "applied" : "pending", ...(same ? {} : { fields: this.changedFields(desired, currentSpec) }) });
        }
      }
    }
    if (payload.sourceEnvironmentId) for (const current of existingServices.values()) if (!payload.services.some((item) => item.name === current.name)) items.push({ kind: "service", name: current.name, action: "retain", status: "retained" });
    for (const action of payload.actions) {
      const service = this.services(environmentId).find((entry) => entry.id === action.serviceId);
      if (!service) throw new Error("Action service does not belong to its environment");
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
      resources: sourceResources.map((item): ResourceInput => ({ name: item.name, type: item.type })),
      services: sourceServices.map((service): ServiceInput => ({
        name: service.name,
        kind: service.kind as ServiceSpec["kind"],
        ...(service.git ? { git: copy(service.git) } : { image: service.image }),
        ...(service.port ? { port: service.port } : {}),
        ...(preview && service.kind === "web" ? { domains: [`${this.previewDomain(targetId, service.name)}.localhost`] } : {}),
        bindings: Object.fromEntries(Object.entries(service.bindings).map(([alias, id]) => [alias, sourceResources.find((item) => item.id === id)?.name ?? ""])),
        ...(service.links ? { links: copy(service.links) } : {}),
        limits: copy(service.limits),
      })),
      actions: [],
    };
  }

  private payload(input: unknown): ChangePayload {
    if (!isRecord(input) || typeof input.environmentId !== "string") throw new Error("A change environment is required");
    const asResources = Array.isArray(input.resources) ? input.resources : [];
    const asServices = Array.isArray(input.services) ? input.services : [];
    const asActions = Array.isArray(input.actions) ? input.actions : [];
    const resources: ResourceInput[] = asResources.map((item): ResourceInput => {
      if (!isRecord(item) || typeof item.name !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(item.name) || (item.type !== "postgresql" && item.type !== "valkey")) throw new Error("A resource declaration is invalid");
      return { name: item.name, type: item.type };
    });
    const services: ServiceInput[] = asServices.map((item): ServiceInput => {
      if (!isRecord(item) || typeof item.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/.test(item.name) || (item.kind !== "web" && item.kind !== "bot")) throw new Error("A service declaration is invalid");
      const image = typeof item.image === "string" ? item.image : undefined;
      const git = isRecord(item.git) && typeof item.git.url === "string" ? { url: item.git.url, ...(typeof item.git.ref === "string" ? { ref: item.git.ref } : {}), ...(typeof item.git.subdirectory === "string" ? { subdirectory: item.git.subdirectory } : {}) } : undefined;
      if (Boolean(image) === Boolean(git)) throw new Error("A service needs one source");
      const map = (value: unknown) => isRecord(value) && Object.values(value).every((entry) => typeof entry === "string") ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, String(entry)])) : {};
      const limits = isRecord(item.limits) ? item.limits as ServiceSpec["limits"] : {};
      const submitted = { ...item, name: undefined } as Record<string, unknown>;
      // Stored normal form contains an empty domains array for a bot. The
      // public validator correctly forbids callers from supplying that field.
      if (item.kind === "bot") delete submitted.domains;
      const validated = serviceSpec(submitted, true);
      if (!validated) throw new Error("A service declaration is invalid");
      const bindings = map(item.bindings);
      const variables = Object.hasOwn(item, "variables") ? map(item.variables) : undefined;
      if (variables) validateReferences(variables, bindings);
      return { name: item.name, kind: validated.kind, ...(image ? { image } : { git: git! }), ...(validated.port === undefined ? {} : { port: validated.port }), ...(Object.hasOwn(item, "domains") ? { domains: validated.domains } : {}), ...(Object.hasOwn(item, "bindings") ? { bindings } : {}), ...(variables === undefined ? {} : { variables }), ...(Object.hasOwn(item, "links") ? { links: map(item.links) } : {}), limits: validated.limits };
    });
    const actions = asActions.map((item) => {
      if (!isRecord(item) || typeof item.serviceId !== "string" || !["start", "stop", "rollback"].includes(String(item.action))) throw new Error("A service action is invalid");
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
    const domains = service.domains === undefined && current ? current.spec.domains : service.domains ?? [];
    return { source: service.image ? { kind: "image", image: service.image } : { kind: "git", ...service.git! }, kind: service.kind, ...(service.port ? { port: service.port } : {}), domains, variables, bindings, ...(links && Object.keys(links).length ? { links } : {}), limits: service.limits } as ServiceSpec;
  }

  private changedFields(left: ServiceSpec, right: ServiceSpec): string[] {
    return ["source", "kind", "port", "domains", "variables", "bindings", "links", "limits"].filter((field) => JSON.stringify(left[field as keyof ServiceSpec]) !== JSON.stringify(right[field as keyof ServiceSpec]));
  }
  private services(environmentId: string): Array<ReturnType<Store["state"]>["services"][number] & { spec: ServiceSpec }> { return this.store.state().services.filter((item) => item.environmentId === environmentId) as Array<ReturnType<Store["state"]>["services"][number] & { spec: ServiceSpec }>; }
  private resources(environmentId: string) { return this.store.resources.listResources().filter((item) => item.environmentId === environmentId); }
  private serviceId(environmentId: string, name: string): string | null { return this.services(environmentId).find((item) => item.name === name)?.id ?? null; }
  private environment(id: string) { const environment = this.store.environment(id); if (!environment) throw new Error("Environment not found"); return environment; }
  private assertSync(target: ReturnType<Store["environment"]> & object, sourceId: string): void { const source = this.environment(sourceId); if (source.projectId !== (target as { projectId: string }).projectId) throw new Error("Environments can only sync within one project"); }
  private baseRevision(environmentId: string): string { return revision({ services: this.services(environmentId).map((item) => ({ id: item.id, revisionId: item.revisionId, desired: item.desired })), resources: this.resources(environmentId).map((item) => ({ id: item.id, name: item.name, type: item.type })) }); }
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
    const byName = new Map(serviceItems.map((item) => [item.name, item]));
    const serviceInputs = new Map(payload.services.map((item) => [item.name, item]));
    const existing = new Map(this.services(environmentId).map((item) => [item.name, item]));
    const result: ChangeItem[] = [];
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (name: string): void => {
      if (visited.has(name)) return;
      if (visiting.has(name)) throw new Error("Service links contain a cycle");
      visiting.add(name);
      const source = serviceInputs.get(name);
      for (const target of Object.values(source?.links ?? {})) {
        const planned = serviceInputs.get(target);
        const known = planned ?? existing.get(target);
        if (!known) throw new Error(`Service link ${target} was not found in this environment`);
        const kind = planned?.kind ?? known!.kind;
        const port = planned?.port ?? known!.port;
        if (kind !== "web" || !port) throw new Error(`Service link ${target} must target a web service with a port`);
        if (target === name) throw new Error("A service cannot link to itself");
        if (byName.has(target)) visit(target);
      }
      visiting.delete(name);
      visited.add(name);
      const item = byName.get(name);
      if (item) result.push(item);
    };
    for (const item of serviceItems) visit(item.name);
    return [...resourceItems, ...result];
  }

  private linksReady(name: string, payload: ChangePayload, environmentId: string): boolean {
    const source = payload.services.find((item) => item.name === name);
    if (!source?.links || Object.keys(source.links).length === 0) return true;
    const services = new Map(this.services(environmentId).map((item) => [item.name, item]));
    return Object.values(source.links).every((target) => services.get(target)?.state === "running");
  }

  private linkTargetIsBlocked(name: string, payload: ChangePayload, environmentId: string): boolean {
    const source = payload.services.find((item) => item.name === name);
    if (!source?.links) return false;
    const services = new Map(this.services(environmentId).map((item) => [item.name, item]));
    return Object.values(source.links).some((target) => {
      const service = services.get(target);
      return service?.state === "failed" || service?.state === "stopped" || service?.desired === "stopped";
    });
  }
}
