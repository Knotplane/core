import { promises as dns } from "node:dns";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";

const managedRouteFile = "knotplane-admin.yml";
const hostnamePattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export interface AdminBootstrap {
  readonly publicIp: string | null;
  readonly enabled: boolean;
  isIpOrigin(origin: string): boolean;
  isPasskeyOrigin(origin: string): boolean;
  validateDomain(value: unknown): Promise<string | null>;
  publish(domain?: string): void;
}

export interface AdminBootstrapOptions {
  publicIp?: string;
  routeDirectory?: string;
  resolve4?: (hostname: string) => Promise<string[]>;
}

export function isPublicIpv4(value: string | undefined): value is string {
  if (!value || !isIPv4(value)) return false;
  const octets = value.split(".").map(Number);
  if (octets.join(".") !== value) return false;
  if (octets.some((part) => part > 255)) return false;
  const [a, b, c] = octets;
  if (a === 0 || a >= 224 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

export function adminDomain(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const hostname = value.trim().toLowerCase().replace(/\.$/, "");
  if (!hostnamePattern.test(hostname) || hostname.length > 253 || hostname === "localhost" || hostname.endsWith(".local") || isPublicIpv4(hostname)) return null;
  return hostname;
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function config(publicIp: string, domain?: string): string {
  const domainRouter = domain ? `
    knotplane-admin-domain:
      rule: Host(${yamlString(domain)})
      priority: 2147482646
      service: knotplane-admin
      entryPoints:
        - websecure
      middlewares:
        - knotplane-admin-domain-origin
      tls:
        certResolver: letsencrypt` : "";
  return `# Managed by Knotplane Control. Do not edit.
http:
  routers:
    knotplane-admin-ip:
      rule: Host(${yamlString(publicIp)})
      priority: 2147482647
      service: knotplane-admin
      entryPoints:
        - websecure
      middlewares:
        - knotplane-admin-ip-origin
      tls: {}${domainRouter}
  middlewares:
    knotplane-admin-ip-origin:
      headers:
        customRequestHeaders:
          X-Knotplane-Admin-Origin: ${yamlString(`https://${publicIp}`)}${domain ? `
    knotplane-admin-domain-origin:
      headers:
        customRequestHeaders:
          X-Knotplane-Admin-Origin: ${yamlString(`https://${domain}`)}` : ""}
  services:
    knotplane-admin:
      loadBalancer:
        servers:
          - url: "http://control:4310"
tls:
  stores:
    default:
      defaultGeneratedCert:
        resolver: ipcert
        domain:
          main: ${yamlString(publicIp)}
`;
}

class DisabledAdminBootstrap implements AdminBootstrap {
  public readonly publicIp = null;
  public readonly enabled = false;
  isIpOrigin(_origin: string): boolean { return false; }
  isPasskeyOrigin(_origin: string): boolean { return false; }
  async validateDomain(_value: unknown): Promise<string | null> { return null; }
  publish(_domain?: string): void {}
}

class EnabledAdminBootstrap implements AdminBootstrap {
  public readonly enabled = true;
  public readonly publicIp: string;
  private readonly routeFile: string;
  private readonly resolve4: (hostname: string) => Promise<string[]>;

  constructor(publicIp: string, routeDirectory: string, resolve4: (hostname: string) => Promise<string[]>) {
    if (!isAbsolute(routeDirectory) || resolve(routeDirectory) !== routeDirectory) throw new Error("KNOTPLANE_ADMIN_ROUTE_DIRECTORY must be an absolute normalized path");
    this.publicIp = publicIp;
    this.routeFile = join(routeDirectory, managedRouteFile);
    this.resolve4 = resolve4;
  }

  isIpOrigin(origin: string): boolean { return origin === `https://${this.publicIp}`; }

  isPasskeyOrigin(origin: string): boolean {
    return origin === `https://${this.publicIp}`;
  }

  async validateDomain(value: unknown): Promise<string | null> {
    const domain = adminDomain(value);
    if (!domain) return null;
    try {
      const addresses = await this.resolve4(domain);
      return addresses.length > 0 && addresses.every((address) => address === this.publicIp) ? domain : null;
    } catch {
      return null;
    }
  }

  publish(domain?: string): void {
    mkdirSync(dirname(this.routeFile), { recursive: true, mode: 0o755 });
    const temporary = `${this.routeFile}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(temporary, config(this.publicIp, domain), { encoding: "utf8", mode: 0o600 });
      renameSync(temporary, this.routeFile);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}

export function adminBootstrapFromEnvironment(options: AdminBootstrapOptions = {}): AdminBootstrap {
  const publicIp = options.publicIp ?? process.env.KNOTPLANE_ADMIN_IP?.trim();
  const routeDirectory = options.routeDirectory ?? process.env.KNOTPLANE_ADMIN_ROUTE_DIRECTORY?.trim();
  if (!publicIp) {
    if (routeDirectory) {
      if (!isAbsolute(routeDirectory) || resolve(routeDirectory) !== routeDirectory) throw new Error("KNOTPLANE_ADMIN_ROUTE_DIRECTORY must be an absolute normalized path");
      rmSync(join(routeDirectory, managedRouteFile), { force: true });
    }
    return new DisabledAdminBootstrap();
  }
  if (!isPublicIpv4(publicIp)) throw new Error("KNOTPLANE_ADMIN_IP must be a public IPv4 address");
  if (!routeDirectory) throw new Error("KNOTPLANE_ADMIN_ROUTE_DIRECTORY is required with KNOTPLANE_ADMIN_IP");
  return new EnabledAdminBootstrap(publicIp, routeDirectory, options.resolve4 ?? dns.resolve4);
}

/**
 * A public-IP install can prepublish a DNS-backed RP before an owner exists.
 * This value comes only from host configuration, never a browser request.
 */
export async function resolvePasskeyAdminDomain(
  bootstrap: AdminBootstrap, origin: string | undefined, existingDomain: string | null,
): Promise<string | undefined> {
  if (!bootstrap.enabled || !origin) return undefined;
  const url = new URL(origin);
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return undefined;
  if (url.protocol !== "https:" || url.port || adminDomain(url.hostname) !== url.hostname) {
    throw new Error("Managed admin passkeys require a public HTTPS domain on port 443 (or loopback)");
  }
  if (existingDomain && existingDomain !== url.hostname) {
    throw new Error("Configured WebAuthn origin does not match the existing managed admin domain");
  }
  if (!existingDomain && await bootstrap.validateDomain(url.hostname) !== url.hostname) {
    throw new Error("Managed admin WebAuthn domain must resolve directly to KNOTPLANE_ADMIN_IP before startup");
  }
  return url.hostname;
}
