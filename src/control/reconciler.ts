import { DeployFailure } from "../shared/deploy-diagnostics.ts";
import type { AgentClient } from "./agent-client.ts";
import type { Store } from "./store.ts";
import { collectRpcUsage } from "./rpc-runtime.ts";
import type { GitHubSource, PreparedGitHubSource } from "./github-source.ts";
import {
  hasRoutePolicies,
  publicRouteTarget,
  synchronizeService,
} from "./route-policies.ts";
import { CloudflareReconciler } from "./cloudflare.ts";

export class Reconciler {
  private active = false;
  private readonly store: Store;
  private readonly agent: AgentClient;
  private readonly githubSource: GitHubSource | null;
  private readonly cloudflare: CloudflareReconciler;
  constructor(
    store: Store,
    agent: AgentClient,
    githubSource: GitHubSource | null = null,
    cloudflare: CloudflareReconciler = new CloudflareReconciler(store),
  ) {
    this.store = store;
    this.agent = agent;
    this.githubSource = githubSource;
    this.cloudflare = cloudflare;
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
        if (
          service.desired !== "running" || service.state !== "running" ||
          !service.containerId
        ) {
          this.store.failOperation(
            operation,
            "Only a running service with an active container can be restarted",
          );
          return;
        }
      } else if (service.desired === "running") {
        try {
          environment = this.store.runtimeFor(service);
        } catch (error) {
          const message = error instanceof Error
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
      let cloudflareTunnel: { tunnelId: string; tunnelToken: string } | null = null;
      if (service.desired === "running" && service.spec.exposure?.kind === "cloudflare") {
        try {
          cloudflareTunnel = await this.cloudflare.prepareService(service.spec.domains);
          await this.agent.ensureCloudflareConnector({ tunnelId: cloudflareTunnel.tunnelId, token: cloudflareTunnel.tunnelToken });
        } catch (error) {
          this.store.deferOperation(operation, error instanceof Error ? error.message : "Cloudflare Tunnel is unavailable", 30_000);
          return;
        }
      }
      if (!this.store.startOperation(operation.id)) return;
      let githubSource: PreparedGitHubSource | null = null;
      try {
        let policyEnabled = hasRoutePolicies(this.store, service.id);
        let policyTarget = policyEnabled
          ? publicRouteTarget(this.store, service.id)
          : undefined;
        if (service.desired === "running" && policyEnabled && !policyTarget) {
          await synchronizeService(this.store, this.agent, service);
          policyEnabled = hasRoutePolicies(this.store, service.id);
          policyTarget = policyEnabled
            ? publicRouteTarget(this.store, service.id)
            : undefined;
          if (!policyTarget) {
            throw new Error("Route policy proxy target is unavailable");
          }
        }
        // A restart uses its existing image. Downloads happen only for a new
        // desired running revision and are cleaned up as soon as Agent returns.
        if (operation.kind !== "restart" && service.desired === "running") {
          if (this.githubSource) {
            githubSource = await this.githubSource.prepare(service);
          }
          if (
            service.spec.source.kind === "git" &&
            this.store.requiresGitHubAppSource(service.id) && !githubSource
          ) {
            throw new Error("GitHub App source connection is unavailable");
          }
        }
        const input = {
          instanceId: this.store.instanceId(),
          projectId: service.projectId,
          environmentId: service.environmentId,
          serviceId: service.id,
          revisionId: service.revisionId,
          ...(isPrivateServiceName(service.name)
            ? { serviceName: service.name }
            : {}),
          source: githubSource?.source ?? service.spec.source,
          kind: service.spec.kind,
          ...(service.spec.port === undefined
            ? {}
            : { port: service.spec.port }),
          domains: service.spec.domains,
          ...(service.spec.exposure ? { exposure: service.spec.exposure } : {}),
          ...(cloudflareTunnel ? { cloudflareTunnel: { tunnelId: cloudflareTunnel.tunnelId, token: cloudflareTunnel.tunnelToken } } : {}),
          env: environment,
          limits: service.spec.limits,
          ...(service.spec.volumes?.length
            ? { volumes: service.spec.volumes }
            : {}),
          ...(policyTarget ? { publicRouteTarget: policyTarget } : {}),
          ...(operation.kind === "restart" || operation.kind === "rollback" ||
              !service.spec.preDeploy?.length
            ? {}
            : { preDeploy: service.spec.preDeploy }),
          ...(service.spec.command?.length
            ? { command: service.spec.command }
            : {}),
          ...(githubSource ? { githubArchive: githubSource.archive } : {}),
          desired: service.desired,
        };
        const result = operation.kind === "restart"
          ? await this.agent.restart({
            ...input,
            containerId: service.containerId!,
          })
          : await this.agent.reconcile(input);
        // Keep the existing policy proxy serving the prior healthy revision
        // while the normal reconciler starts the candidate. Only after it is
        // ready and Traefik still targets the proxy do we atomically replace
        // the proxy with one aimed at this revision.
        if (policyEnabled) {
          await synchronizeService(this.store, this.agent, service);
        }
        this.store.completeOperation(operation, result);
        // Public Cloudflare state is driven only by an applied revision. A
        // failed candidate therefore cannot displace the prior public route.
        if (service.spec.exposure?.kind === "cloudflare" || this.store.cloudflareDnsRecords().some((record) => record.serviceId === service.id)) {
          await this.cloudflare.reconcileRoutes().catch(() => undefined);
        }
      } catch (error) {
        if (error instanceof DeployFailure) {
          try {
            this.store.recordDeploymentDiagnostic(operation, error.diagnostic);
          } catch {
            // A failed diagnostic write must not prevent failure bookkeeping.
          }
        }
        this.store.failOperation(
          operation,
          this.store.redactSecretsForService(
            service.id,
            error instanceof Error
              ? error.message.slice(0, 800)
              : "Agent reconciliation failed",
          ),
        );
      } finally {
        if (githubSource) await this.githubSource?.remove(githubSource.archive);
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
    const cloudflareTimer = setInterval(() => void this.reconcileCloudflare().catch(() => undefined), 30_000);
    cloudflareTimer.unref();
    void this.reconcileCloudflare().catch(() => undefined);
    return () => { clearInterval(timer); clearInterval(cloudflareTimer); };
  }
  private async reconcileCloudflare(): Promise<void> {
    await this.cloudflare.reconcileRoutes();
    const connector = this.cloudflare.connector();
    if (connector) await this.agent.ensureCloudflareConnector({ tunnelId: connector.tunnelId, token: connector.tunnelToken });
  }
}

function isPrivateServiceName(value: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
}
