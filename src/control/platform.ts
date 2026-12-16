import { createHash, randomUUID } from "node:crypto";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";
import { Groups, type GroupCleanupTask } from "./groups.ts";

export class ApprovalRequired extends Error {
  readonly plan: { id: string; specHash: string; expiresAt: number };
  constructor(plan: { id: string; specHash: string; expiresAt: number }) { super("Platform action requires approval"); this.plan = plan; }
}

type Module = { install(store: PlatformDeps["store"]): void; execute(context: PlatformContext, domain: string, action: string, input: Record<string, unknown>): Promise<unknown>; tick(deps: PlatformDeps): Promise<void> };
const modules: Record<string, string> = {
  databases: "data-plane", documents: "data-plane", buckets: "data-plane", sites: "data-plane", snapshots: "data-plane",
  queues: "automation", cron: "automation", mail: "automation", actors: "automation", workflows: "automation", templates: "automation",
  policies: "recovery", pitr: "recovery", alerts: "recovery",
  workers: "runtime", sessions: "runtime", functions: "runtime", usage: "runtime", bindings: "runtime",
  "app-tools": "app-tools",
  scale: "scaling", plugins: "extensions", mcp: "extensions",
  s3: "s3-storage",
  access: "route-policies", "rate-limits": "route-policies", "http-cache": "route-policies",
  streams: "event-streams", pipelines: "event-streams", analytics: "event-streams",
  secrets: "config-services", flags: "config-services",
  "ai-gateway": "ai-services", vectors: "ai-services",
  images: "media-tools", browser: "media-tools",
};
const readActions = new Set(["list", "get", "status", "logs", "listRecords", "getRow", "usage", "inspect", "listObjects", "versions"]);

export class Platform {
  readonly groups: Groups;
  private readonly loaded = new Map<string, Promise<Module>>();
  private readonly installed = new Set<string>();
  private groupCleanupRun: Promise<void> | null = null;
  readonly deps: PlatformDeps;
  constructor(deps: PlatformDeps) {
    this.deps = deps;
    this.groups = new Groups(deps.store);
    deps.store.db.exec("CREATE TABLE IF NOT EXISTS platform_approvals (id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL, domain TEXT NOT NULL, action TEXT NOT NULL, spec_hash TEXT NOT NULL, encrypted_input TEXT NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL);");
  }
  async executeOwner(domain: string, action: string, input: Record<string, unknown>): Promise<unknown> {
    const context = this.ownerContext(input);
    if (context.protected && !this.isReadAction(domain, action)) {
      const approval = input.approval;
      if (!approval || typeof approval !== "object" || Array.isArray(approval)) throw new ApprovalRequired(this.plan(context.context, domain, action, input));
      const verified = this.approve(context.context, domain, action, approval as Record<string, unknown>);
      return this.dispatch(verified.context, domain, action, verified.input);
    }
    return this.dispatch(context.context, domain, action, input);
  }
  async executeCapability(token: string, domain: string, action: string, input: Record<string, unknown>): Promise<unknown> {
    const environmentId = typeof input.environmentId === "string" ? input.environmentId : "";
    const groupId = typeof input.groupId === "string" ? input.groupId : "";
    const audience = typeof input.audience === "string" ? input.audience : undefined;
    const environment = this.groups.assertActiveEnvironment(environmentId);
    if (environment.protected && !this.isReadAction(domain, action)) throw new Error("Capability writes to protected environments require owner approval");
    const grant = this.groups.authorize(token, environmentId, groupId, domain + "." + action, audience);
    if (!grant) throw new Error("Capability is invalid, expired, revoked, or out of scope");
    return this.dispatch({ ...this.deps, environmentId, projectId: environment.projectId, groupId, owner: false, audience: grant.audience }, domain, action, input);
  }
  async tick(): Promise<void> {
    this.groups.expire();
    await this.processGroupCleanup();
    const unique = [...new Set(Object.values(modules))];
    await Promise.all(unique.map(async (name) => { try { await (await this.module(name)).tick(this.deps); } catch {} }));
  }
  private ownerContext(input: Record<string, unknown>): { context: PlatformContext; protected: boolean } {
    const environmentId = typeof input.environmentId === "string" ? input.environmentId : "";
    const environment = this.groups.assertActiveEnvironment(environmentId);
    const groupId = typeof input.groupId === "string" ? input.groupId : environmentId;
    if (groupId !== environmentId) {
      const group = this.groups.get(groupId);
      if (!group || group.environmentId !== environmentId || group.state !== "active") throw new Error("Group is unavailable in this environment");
    }
    return { context: { ...this.deps, environmentId, projectId: environment.projectId, groupId, owner: true }, protected: environment.protected };
  }
  private async dispatch(context: PlatformContext, domain: string, action: string, input: Record<string, unknown>): Promise<unknown> {
    if (domain === "groups") return this.groupsAction(context, action, input);
    if (domain === "grants") return this.grantsAction(context, action, input);
    if (domain === "bindings" && action === "invoke") {
      const bindingId = typeof input.bindingId === "string" ? input.bindingId : "";
      const runtime = await import("./runtime.ts");
      const target = runtime.prepareBindingInvocation(context, bindingId, input.input);
      return this.dispatch(context, target.domain, target.action, target.input);
    }
    if (domain === "app-tools" && action === "invoke") {
      const tools = await import("./app-tools.ts");
      const target = tools.prepareInvocation(context, input);
      return { tool: target.tool, result: await this.dispatch(context, target.domain, target.action, target.input) };
    }
    const name = modules[domain];
    if (!name) throw new Error("Unsupported platform domain");
    const result = await (await this.module(name)).execute(context, domain, action, input);
    const target = domain === "workers" && action === "run" ? this.workerBindingTarget(result) : null;
    const appTool = domain === "workers" && action === "run" ? await this.workerAppToolTarget(context, input, result) : null;
    if (target && appTool) throw new Error("A runtime worker may request only one binding or application tool");
    if (target) {
      return { ...(result as Record<string, unknown>), bindingResult: await this.dispatch(context, target.domain, target.action, target.input) };
    }
    if (appTool) return { ...(result as Record<string, unknown>), appToolResult: { tool: appTool.tool, result: await this.dispatch(context, appTool.domain, appTool.action, appTool.input) } };
    return result;
  }
  private isReadAction(domain: string, action: string): boolean {
    return readActions.has(action) || (domain === "app-tools" && action === "invoke") ||
      (domain === "analytics" && action === "query") ||
      (domain === "flags" && action === "evaluate") ||
      (domain === "vectors" && (action === "search" || action === "query")) ||
      (domain === "access" && action === "issue") ||
      (domain === "secrets" && action === "read");
  }
  private async workerAppToolTarget(context: PlatformContext, input: Record<string, unknown>, result: unknown) {
    if (typeof input.workerId !== "string") return null;
    return (await import("./app-tools.ts")).prepareWorkerInvocation(context, input.workerId, result);
  }
  private async groupsAction(context: PlatformContext, action: string, input: Record<string, unknown>): Promise<unknown> {
    if (!context.owner) throw new Error("Group administration requires an owner session");
    if (action === "list") return { groups: this.groups.list(context.environmentId) };
    if (action === "create") return this.groups.create(context.environmentId, input);
    const id = typeof input.id === "string" ? input.id : context.groupId;
    const group = this.groups.get(id); if (!group || group.environmentId !== context.environmentId) throw new Error("Group not found in this environment");
    if (action === "update") return this.groups.update(id, input);
    if (action === "delete") {
      const result = this.groups.delete(id);
      await this.processGroupCleanup();
      return result;
    }
    throw new Error("Unsupported group action");
  }
  private grantsAction(context: PlatformContext, action: string, input: Record<string, unknown>): unknown {
    if (!context.owner) throw new Error("Grant administration requires an owner session");
    const groupId = typeof input.groupId === "string" ? input.groupId : context.groupId;
    const group = this.groups.get(groupId); if (!group || group.environmentId !== context.environmentId) throw new Error("Group not found in this environment");
    if (action === "list") return { capabilities: this.groups.listCapabilities(groupId) };
    if (action === "issue") return this.groups.issue(groupId, input);
    if (action === "revoke") { if (typeof input.id !== "string") throw new Error("Capability id is required"); this.groups.revoke(groupId, input.id); return { revoked: true }; }
    if (action === "share") return this.groups.issueShare(groupId, input);
    if (action === "revokeShare") { if (typeof input.id !== "string") throw new Error("Share id is required"); this.groups.revokeShare(groupId, input.id); return { revoked: true }; }
    throw new Error("Unsupported grant action");
  }
  private plan(context: PlatformContext, domain: string, action: string, raw: Record<string, unknown>): { id: string; specHash: string; expiresAt: number } {
    const { approval: _approval, ...input } = raw;
    const encrypted = this.deps.store.vault.encrypt(input);
    const specHash = createHash("sha256").update(JSON.stringify({ environmentId: context.environmentId, groupId: context.groupId, domain, action, encrypted })).digest("hex");
    const plan = { id: randomUUID(), specHash, expiresAt: Date.now() + 15 * 60_000 };
    this.deps.store.db.prepare("INSERT INTO platform_approvals(id, environment_id, group_id, domain, action, spec_hash, encrypted_input, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)").run(plan.id, context.environmentId, context.groupId, domain, action, specHash, encrypted, plan.expiresAt, Date.now());
    return plan;
  }
  private approve(context: PlatformContext, domain: string, action: string, approval: Record<string, unknown>): { context: PlatformContext; input: Record<string, unknown> } {
    if (typeof approval.id !== "string" || typeof approval.specHash !== "string") throw new Error("Approval id and specHash are required");
    const row = this.deps.store.db.prepare("SELECT encrypted_input FROM platform_approvals WHERE id = ? AND environment_id = ? AND group_id = ? AND domain = ? AND action = ? AND spec_hash = ? AND expires_at > ? AND consumed_at IS NULL").get(approval.id, context.environmentId, context.groupId, domain, action, approval.specHash, Date.now()) as { encrypted_input: string } | undefined;
    if (!row) throw new Error("Platform approval is invalid or expired");
    this.deps.store.db.prepare("UPDATE platform_approvals SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL").run(Date.now(), approval.id);
    return { context, input: this.deps.store.vault.decrypt<Record<string, unknown>>(row.encrypted_input) };
  }
  private module(name: string): Promise<Module> {
    let loaded = this.loaded.get(name);
    if (!loaded) {
      loaded = (import("./" + name + ".ts") as Promise<Module>).then((module) => {
        if (!this.installed.has(name)) { module.install(this.deps.store); this.installed.add(name); }
        return module;
      });
      this.loaded.set(name, loaded);
    }
    return loaded;
  }
  private workerBindingTarget(result: unknown): { domain: string; action: string; input: Record<string, unknown> } | null {
    if (result === null || typeof result !== "object" || Array.isArray(result)) return null;
    const run = result as Record<string, unknown>;
    if (run.status !== "succeeded" || run.idempotencyReplay === true || !Object.hasOwn(run, "bindingIntent")) return null;
    const intent = run.bindingIntent;
    if (intent === null || typeof intent !== "object" || Array.isArray(intent)) return null;
    const candidate = intent as Record<string, unknown>;
    if (typeof candidate.domain !== "string" || typeof candidate.action !== "string" || candidate.input === null || typeof candidate.input !== "object" || Array.isArray(candidate.input)) return null;
    return { domain: candidate.domain, action: candidate.action, input: candidate.input as Record<string, unknown> };
  }
  private processGroupCleanup(): Promise<void> {
    if (this.groupCleanupRun) return this.groupCleanupRun;
    const running = this.runGroupCleanup();
    this.groupCleanupRun = running;
    void running.finally(() => {
      if (this.groupCleanupRun === running) this.groupCleanupRun = null;
    });
    return running;
  }
  private async runGroupCleanup(): Promise<void> {
    for (const task of this.groups.pendingCleanup()) {
      this.groups.noteCleanupAttempt(task.groupId, task.adapter);
      try {
        const module = await this.module(task.adapter) as Module & Record<string, unknown>;
        const cleanup = typeof module.cleanupGroup === "function" ? module.cleanupGroup : module.removeGroup;
        if (typeof cleanup !== "function") throw new Error("Group cleanup adapter is unavailable");
        // Scaling needs the Agent and ordinary reconciler to remove its wake
        // proxy before it releases the durable policy. The other adapters are
        // local control-plane data cleanup only.
        if (task.adapter === "scaling" || task.adapter === "route-policies")
          await (cleanup as (deps: PlatformDeps, id: string) => unknown)(this.deps, task.groupId);
        else
          await (cleanup as (store: PlatformDeps["store"], id: string) => unknown)(this.deps.store, task.groupId);
        this.groups.completeCleanup(task.groupId, task.adapter);
      } catch (error) {
        this.groups.failCleanup(task.groupId, task.adapter, error);
      }
    }
  }
}
