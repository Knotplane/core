import type { AgentClient } from "./agent-client.ts";
import type { ResourceStore } from "./resources.ts";
import type { Store } from "./store.ts";

export class ResourceReconciler {
  private active = false;
  private readonly resources: ResourceStore;
  private readonly store: Store;
  private readonly agent: AgentClient;
  constructor(resources: ResourceStore, store: Store, agent: AgentClient) {
    this.resources = resources;
    this.store = store;
    this.agent = agent;
  }
  async reconcileOne(): Promise<void> {
    if (this.active) return;
    this.active = true;
    try {
      const operation = this.resources.nextOperation();
      if (!operation || !this.resources.startOperation(operation.id)) return;
      const resource = this.resources.resourceRuntime(operation.resourceId);
      if (!resource) {
        this.resources.failOperation(
          operation,
          "Resource disappeared before reconciliation",
        );
        return;
      }
      try {
        const result = await this.agent.reconcileResource({
          instanceId: this.store.instanceId(),
          projectId: resource.projectId,
          environmentId: resource.environmentId,
          resourceId: resource.id,
          revisionId: resource.revisionId,
          name: resource.name,
          type: resource.type,
          credentials: resource.credentials,
          desired: resource.desired,
          pitrEnabled: resource.pitrEnabled,
          poolEnabled: resource.poolEnabled,
        });
        this.resources.completeOperation(operation, result);
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message.slice(0, 800)
            : "Resource reconciliation failed";
        this.resources.failOperation(
          operation,
          this.resources.redactError(operation.resourceId, message),
        );
      }
    } finally {
      this.active = false;
    }
  }
  start(intervalMs = 750): () => void {
    this.resources.recoverPendingOperations();
    void this.reconcileOne();
    const timer = setInterval(() => void this.reconcileOne(), intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  }
}
