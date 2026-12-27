import type { Store } from "./store.ts";
import type { CloudflareTunnelStatus } from "./types.ts";

const tunnelOriginServerName = "tunnel-origin.knotplane.internal";
const tunnelOriginCaPath = "/etc/cloudflared/tunnel-ca/ca.pem";

type CloudflareResponse<T> = { success: boolean; errors?: Array<{ message?: string }>; result: T };

type Tunnel = { id: string; name?: string };
type DnsRecord = { id: string; name: string; type: string; content: string };
type TunnelStatus = { status?: unknown; connections?: unknown };

class CloudflareApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/**
 * Reconciles Knotplane's owned Cloudflare objects without adopting existing
 * DNS records. The API token remains encrypted in Store and is used only for
 * the individual request that needs it.
 */
export class CloudflareReconciler {
  private readonly store: Store;
  private readonly fetcher: typeof fetch;
  private syncing: Promise<void> | null = null;
  private tunnelPending: Promise<{ tunnelId: string; tunnelToken: string }> | null = null;
  constructor(
    store: Store,
    fetcher: typeof fetch = fetch,
  ) { this.store = store; this.fetcher = fetcher; }

  /** Creates or retrieves the connector credential without publishing a route. */
  async prepareService(domains: readonly string[]): Promise<{ tunnelId: string; tunnelToken: string }> {
    const credentials = this.store.cloudflareCredentials();
    if (!credentials) throw new Error("Cloudflare networking is not configured");
    for (const hostname of domains) this.assertZoneHostname(hostname, credentials.zoneName);
    return this.ensureTunnel(credentials);
  }

  connector(): { tunnelId: string; tunnelToken: string } | null {
    const credentials = this.store.cloudflareCredentials();
    return credentials?.tunnelId && credentials.tunnelToken
      ? { tunnelId: credentials.tunnelId, tunnelToken: credentials.tunnelToken }
      : null;
  }

  /** Reconciles only revisions which are already running and applied. */
  async reconcileRoutes(): Promise<void> {
    if (this.syncing) return this.syncing;
    const work = this.reconcileRoutesOnce();
    this.syncing = work;
    try { await work; } finally { if (this.syncing === work) this.syncing = null; }
  }

  private async reconcileRoutesOnce(): Promise<void> {
    const credentials = this.store.cloudflareCredentials();
    if (!credentials) return;
    const routes = this.store.cloudflareRoutes();
    for (const route of routes) this.assertZoneHostname(route.hostname, credentials.zoneName);
    if (!credentials.tunnelId && routes.length === 0 && this.store.cloudflareDnsRecords().length === 0 && !this.store.hasCloudflareDesiredService()) return;
    const { tunnelId } = await this.ensureTunnel(credentials);
    const desired = new Map(routes.map((route) => [route.hostname, route.serviceId]));
    const ownedByHostname = new Map(this.store.cloudflareDnsRecords().map((record) => [record.hostname, record]));
    const recordsToCreate: Array<{ hostname: string; serviceId: string }> = [];
    for (const [hostname, serviceId] of desired) {
      const owned = ownedByHostname.get(hostname);
      if (owned) {
        const remote = await this.dnsRecord(credentials, owned.recordId);
        if (owned.serviceId === serviceId && this.isOwnedRecord(remote, hostname, tunnelId)) continue;
        this.store.removeCloudflareDnsRecord(hostname);
      }
      const existing = await this.request<DnsRecord[]>(credentials.apiToken, "GET", `/zones/${credentials.zoneId}/dns_records?type=CNAME&name=${encodeURIComponent(hostname)}`);
      if (existing.length > 0) throw new Error(`Cloudflare DNS record already exists for ${hostname}`);
      recordsToCreate.push({ hostname, serviceId });
    }
    // A hostname reaches the Tunnel configuration only after its CNAME is
    // confirmed Knotplane-owned. A user-owned collision cannot be published.
    for (const { hostname, serviceId } of recordsToCreate) {
      const record = await this.request<DnsRecord>(credentials.apiToken, "POST", `/zones/${credentials.zoneId}/dns_records`, {
        type: "CNAME", name: hostname, content: `${tunnelId}.cfargotunnel.com`, proxied: true, comment: "Managed by Knotplane",
      });
      this.store.saveCloudflareDnsRecord(hostname, record.id, serviceId);
    }
    await this.request(credentials.apiToken, "PUT", `/accounts/${credentials.accountId}/cfd_tunnel/${tunnelId}/configurations`, {
      config: {
        ingress: [
          ...routes.map((route) => ({
            hostname: route.hostname,
            service: "https://ingress:443",
            originRequest: {
              httpHostHeader: route.hostname,
              originServerName: tunnelOriginServerName,
              caPool: tunnelOriginCaPath,
            },
          })),
          { service: "http_status:404" },
        ],
      },
    });
    for (const record of this.store.cloudflareDnsRecords()) {
      if (desired.get(record.hostname) === record.serviceId) continue;
      const remote = await this.dnsRecord(credentials, record.recordId);
      if (!remote) { this.store.removeCloudflareDnsRecord(record.hostname); continue; }
      if (!this.isOwnedRecord(remote, record.hostname, tunnelId)) { this.store.removeCloudflareDnsRecord(record.hostname); continue; }
      await this.request(credentials.apiToken, "DELETE", `/zones/${credentials.zoneId}/dns_records/${record.recordId}`);
      this.store.removeCloudflareDnsRecord(record.hostname);
    }
  }

  private ensureTunnel(credentials: NonNullable<ReturnType<Store["cloudflareCredentials"]>>): Promise<{ tunnelId: string; tunnelToken: string }> {
    if (this.tunnelPending) return this.tunnelPending;
    const work = this.ensureTunnelOnce(credentials);
    this.tunnelPending = work;
    void work.finally(() => { if (this.tunnelPending === work) this.tunnelPending = null; }).catch(() => undefined);
    return work;
  }

  private async ensureTunnelOnce(credentials: NonNullable<ReturnType<Store["cloudflareCredentials"]>>): Promise<{ tunnelId: string; tunnelToken: string }> {
    if (!credentials.tunnelId && !credentials.tunnelSuffix) credentials = { ...credentials, tunnelSuffix: this.store.ensureCloudflareTunnelSuffix(credentials) };
    let tunnelId = credentials.tunnelId;
    let tunnelToken = credentials.tunnelToken;
    // A Control restart can happen after Cloudflare accepted the create
    // request but before the ID reached SQLite. The persisted provisioning
    // marker is deliberately retained across that restart: look up the
    // exact configured name first, so retrying does not create a second
    // Tunnel. A missing remote object means the previous attempt never
    // completed and may safely be retried.
    if (!tunnelId && credentials.provisioning) {
      const recovered = await this.findProvisionedTunnel(credentials);
      if (recovered) {
        tunnelId = recovered.id;
        this.store.saveCloudflareTunnelId(tunnelId, credentials);
      } else {
        this.store.clearCloudflareTunnelProvision(credentials);
      }
    }
    if (!tunnelId) {
      this.store.beginCloudflareTunnelProvision(credentials);
      try {
        const tunnel = await this.request<Tunnel>(credentials.apiToken, "POST", `/accounts/${credentials.accountId}/cfd_tunnel`, { name: this.remoteTunnelName(credentials), config_src: "cloudflare" });
        tunnelId = tunnel.id;
        // Persist the remote ID before requesting its connector credential. A
        // response loss or token API outage can then retry the same Tunnel.
        this.store.saveCloudflareTunnelId(tunnelId, credentials);
      } catch (error) {
        this.store.clearCloudflareTunnelProvision(credentials);
        throw error;
      }
    }
    if (!tunnelToken) {
      tunnelToken = await this.request<string>(credentials.apiToken, "GET", `/accounts/${credentials.accountId}/cfd_tunnel/${tunnelId}/token`);
      this.store.saveCloudflareTunnel(tunnelId, tunnelToken, credentials);
    }
    return { tunnelId, tunnelToken };
  }

  private async findProvisionedTunnel(credentials: NonNullable<ReturnType<Store["cloudflareCredentials"]>>): Promise<Tunnel | null> {
    const remoteName = this.remoteTunnelName(credentials);
    const tunnels = await this.request<Tunnel[]>(credentials.apiToken, "GET", `/accounts/${credentials.accountId}/cfd_tunnel?name=${encodeURIComponent(remoteName)}`);
    const matches = tunnels.filter((tunnel) => tunnel.name === remoteName);
    if (matches.length > 1) throw new Error(`Multiple Cloudflare Tunnels match ${credentials.tunnelName}; rename or remove the duplicates before retrying`);
    return matches[0] ?? null;
  }

  private remoteTunnelName(credentials: NonNullable<ReturnType<Store["cloudflareCredentials"]>>): string {
    if (!credentials.tunnelSuffix) throw new Error("Cloudflare Tunnel suffix is unavailable");
    return `${credentials.tunnelName}-${credentials.tunnelSuffix}`;
  }

  private assertZoneHostname(hostname: string, zoneName: string): void {
    const normalized = hostname.toLowerCase();
    if (!normalized.endsWith(`.${zoneName}`)) throw new Error(`Cloudflare hostname must be a subdomain of ${zoneName}`);
  }

  private isOwnedRecord(record: DnsRecord | null, hostname: string, tunnelId: string): boolean {
    return record?.type === "CNAME" && record.name.toLowerCase() === hostname && record.content.toLowerCase() === `${tunnelId}.cfargotunnel.com`;
  }

  private async dnsRecord(credentials: NonNullable<ReturnType<Store["cloudflareCredentials"]>>, recordId: string): Promise<DnsRecord | null> {
    try { return await this.request<DnsRecord>(credentials.apiToken, "GET", `/zones/${credentials.zoneId}/dns_records/${recordId}`); }
    catch (error) { if (error instanceof CloudflareApiError && error.status === 404) return null; throw error; }
  }

  /** Reads Cloudflare's actual connector view without treating an API outage as healthy. */
  async status(): Promise<CloudflareTunnelStatus | null> {
    const checkedAt = Date.now();
    try {
      const credentials = this.store.cloudflareCredentials();
      if (!credentials?.tunnelId) return null;
      const tunnel = await this.request<TunnelStatus>(credentials.apiToken, "GET", `/accounts/${credentials.accountId}/cfd_tunnel/${credentials.tunnelId}`);
      const connections = Array.isArray(tunnel.connections) ? tunnel.connections.length : null;
      const reported = typeof tunnel.status === "string" ? tunnel.status.toLowerCase() : "";
      return { state: connections !== null && connections > 0 && (reported === "healthy" || reported === "") ? "healthy" : "degraded", connections, checkedAt };
    } catch {
      return { state: "unknown", connections: null, checkedAt };
    }
  }

  private async request<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.fetcher(`https://api.cloudflare.com/client/v4${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let value: CloudflareResponse<T>;
    try { value = await response.json() as CloudflareResponse<T>; } catch { throw new Error(`Cloudflare API returned HTTP ${response.status}`); }
    if (!response.ok || !value.success) throw new CloudflareApiError(response.status, value.errors?.[0]?.message?.slice(0, 300) || `Cloudflare API returned HTTP ${response.status}`);
    return value.result;
  }
}
