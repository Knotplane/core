import type { AgentClient } from "./agent-client.ts";
import type { Store } from "./store.ts";
import { collectRpcUsage } from "./rpc-runtime.ts";

export class Reconciler {
  private active = false;
  private readonly store: Store;
  private readonly agent: AgentClient;
  constructor(store: Store, agent: AgentClient) {
    this.store = store;
    this.agent = agent;
  }
  async reconcileOne(): Promise<void> {
    if (this.active) return;
    this.active = true;
    try {
      const operation = this.store.nextOperation();
      if (!operation) return;
      const service = this.store.serviceForOperation(operation);
      if (!service) {
        this.store.cancelOperation(operation);
        return;
      }
      let environment: Record<string, string> = {};
      if (operation.kind === "restart") {
        if (service.desired !== "running" || service.state !== "running" || !service.containerId) {
          this.store.failOperation(operation, "Only a running service with an active container can be restarted");
          return;
        }
      } else if (service.desired === "running") {
        try {
          environment = this.store.runtimeFor(service);
        } catch (error) {
          const message =
            error instanceof Error
              ? error.message
              : "Runtime bindings are unavailable";
          if (/^(Binding|Service link) .+ is unavailable$/.test(message)) {
            this.store.deferOperation(operation, message);
            return;
          }
          this.store.failOperation(
            operation,
            this.store.redactSecretsForService(service.id, message),
          );
          return;
        }
      }
      if (!this.store.startOperation(operation.id)) return;
      try {
        const input = {
          instanceId: this.store.instanceId(),
          projectId: service.projectId,
          environmentId: service.environmentId,
          serviceId: service.id,
          revisionId: service.revisionId,
          ...(isPrivateServiceName(service.name) ? { serviceName: service.name } : {}),
          source: service.spec.source,
          kind: service.spec.kind,
          ...(service.spec.port === undefined
            ? {}
            : { port: service.spec.port }),
          domains: service.spec.domains,
          env: environment,
          limits: service.spec.limits,
          ...(operation.kind === "restart" || operation.kind === "rollback" || !service.spec.preDeploy?.length
            ? {}
            : { preDeploy: service.spec.preDeploy }),
          desired: service.desired,
        };
        const result = operation.kind === "restart"
          ? await this.agent.restart({ ...input, containerId: service.containerId! })
          : await this.agent.reconcile(input);
        this.store.completeOperation(operation, result);
      } catch (error) {
        this.store.failOperation(
          operation,
          this.store.redactSecretsForService(
            service.id,
            error instanceof Error
              ? error.message.slice(0, 800)
              : "Agent reconciliation failed",
          ),
        );
      }
    } finally {
      this.active = false;
      // Receiver logs are authenticated again by collectRpcUsage and ingested
      // idempotently. Keep telemetry failure isolated from deployments.
      void collectRpcUsage(this.store, this.agent);
    }
  }
  start(intervalMs = 750): () => void {
    this.store.ensureRecoveryOperations();
    void this.reconcileOne();
    const timer = setInterval(() => void this.reconcileOne(), intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  }
}

function isPrivateServiceName(value: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
}
