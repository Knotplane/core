import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const renewalWindowMs = 30 * 24 * 60 * 60_000;

export const tunnelOriginServerName = "tunnel-origin.knotplane.internal";
export const tunnelOriginCaPath = "/etc/cloudflared/tunnel-ca/ca.pem";
export const tunnelOriginCertificateDirectory = "/etc/traefik/tunnel-origin";

export type TunnelOriginTlsResult = {
  connectorVersion: string;
  activationRequired: boolean;
};

export type TunnelOriginTlsOptions = {
  routeDirectory?: string;
  originDirectory?: string;
  caDirectory?: string;
  caKeyDirectory?: string;
  command?: (file: string, args: string[]) => Promise<void>;
  certificateIsValid?: (path: string, minimumValidityMs: number) => Promise<boolean>;
};

type Authority = { generation: string; certificate: string; key: string };
type OriginCertificate = { certificate: string; key: string; caGeneration: string };

/**
 * Owns the private TLS chain between cloudflared and Traefik. CA updates are
 * staged. cloudflared first restarts against a bundle containing both CA
 * generations, then the Traefik route switches to the new leaf certificate.
 */
export class TunnelOriginTls {
  private readonly routeDirectory: string;
  private readonly originDirectory: string;
  private readonly caDirectory: string;
  private readonly caKeyDirectory: string;
  private readonly command: (file: string, args: string[]) => Promise<void>;
  private readonly certificateIsValid: (path: string, minimumValidityMs: number) => Promise<boolean>;
  private pending: Promise<TunnelOriginTlsResult> | null = null;

  constructor(options: TunnelOriginTlsOptions = {}) {
    this.routeDirectory = options.routeDirectory ?? process.env.KNOTPLANE_ROUTE_DIRECTORY ?? ".data/routes";
    this.originDirectory = options.originDirectory ?? process.env.KNOTPLANE_TUNNEL_ORIGIN_DIRECTORY ?? "/tunnel-origin";
    this.caDirectory = options.caDirectory ?? process.env.KNOTPLANE_TUNNEL_CA_DIRECTORY ?? "/tunnel-ca";
    this.caKeyDirectory = options.caKeyDirectory ?? process.env.KNOTPLANE_TUNNEL_CA_KEY_DIRECTORY ?? "/tunnel-ca-key";
    this.command = options.command ?? (async (file, args) => { await execFile(file, args); });
    this.certificateIsValid = options.certificateIsValid ?? certificateIsValid;
  }

  ensure(): Promise<TunnelOriginTlsResult> {
    if (this.pending) return this.pending;
    const work = this.ensureOnce();
    this.pending = work;
    void work.finally(() => { if (this.pending === work) this.pending = null; }).catch(() => undefined);
    return work;
  }

  async activate(): Promise<boolean> {
    const staged = await readState<OriginCertificate>(join(this.originDirectory, "pending.json"), validOrigin);
    if (!staged) return false;
    const authority = await this.authority();
    if (!authority || staged.caGeneration !== authority.generation ||
      !await this.validOrigin(staged, authority) || !await this.certificateKeyMatch(
        join(this.originDirectory, staged.certificate),
        join(this.originDirectory, staged.key),
      )) {
      throw new Error("Staged Tunnel origin certificate is invalid");
    }
    await atomicWrite(join(this.originDirectory, "current.json"), JSON.stringify(staged) + "\n");
    await this.publishRoute(staged);
    await this.refreshCaBundle([authority]);
    await fs.rm(join(this.originDirectory, "pending.json"), { force: true });
    return true;
  }

  private async ensureOnce(): Promise<TunnelOriginTlsResult> {
    await Promise.all([
      fs.mkdir(this.routeDirectory, { recursive: true, mode: 0o755 }),
      fs.mkdir(this.originDirectory, { recursive: true, mode: 0o700 }),
      fs.mkdir(this.caDirectory, { recursive: true, mode: 0o755 }),
      fs.mkdir(this.caKeyDirectory, { recursive: true, mode: 0o700 }),
    ]);
    let authority = await this.authority();
    const validAuthority = authority && await this.validAuthority(authority);
    if (!validAuthority) {
      const replacement = await this.createAuthority();
      authority = replacement;
      await this.refreshCaBundle();
      const leaf = await this.createOriginCertificate(replacement);
      const current = await readState<OriginCertificate>(join(this.originDirectory, "current.json"), validOrigin);
      if (current) {
        await atomicWrite(join(this.originDirectory, "pending.json"), JSON.stringify(leaf) + "\n");
        return { connectorVersion: "transition:" + replacement.generation, activationRequired: true };
      }
      await atomicWrite(join(this.originDirectory, "current.json"), JSON.stringify(leaf) + "\n");
      await this.publishRoute(leaf);
      return { connectorVersion: "active:" + replacement.generation, activationRequired: false };
    }
    if (!authority) throw new Error("Tunnel origin CA certificate is unavailable");

    const staged = await readState<OriginCertificate>(join(this.originDirectory, "pending.json"), validOrigin);
    if (staged) {
      if (staged.caGeneration !== authority.generation || !await this.validOrigin(staged, authority)) {
        const replacement = await this.createOriginCertificate(authority);
        await atomicWrite(join(this.originDirectory, "pending.json"), JSON.stringify(replacement) + "\n");
      }
      await this.refreshCaBundle();
      return { connectorVersion: "transition:" + authority.generation, activationRequired: true };
    }

    const current = await readState<OriginCertificate>(join(this.originDirectory, "current.json"), validOrigin);
    if (!current || current.caGeneration !== authority.generation || !await this.validOrigin(current, authority)) {
      const replacement = await this.createOriginCertificate(authority);
      if (current && current.caGeneration !== authority.generation) {
        await this.refreshCaBundle();
        await atomicWrite(join(this.originDirectory, "pending.json"), JSON.stringify(replacement) + "\n");
        return { connectorVersion: "transition:" + authority.generation, activationRequired: true };
      }
      await atomicWrite(join(this.originDirectory, "current.json"), JSON.stringify(replacement) + "\n");
      await this.publishRoute(replacement);
    } else {
      await this.publishRoute(current);
    }
    return { connectorVersion: "active:" + authority.generation, activationRequired: false };
  }

  private async authority(): Promise<Authority | null> {
    return readState<Authority>(join(this.caKeyDirectory, "current.json"), validAuthority);
  }

  private async validAuthority(authority: Authority): Promise<boolean> {
    const certificate = join(this.caDirectory, authority.certificate);
    const key = join(this.caKeyDirectory, authority.key);
    return await present(certificate) && await present(key) &&
      await this.certificateIsValid(certificate, renewalWindowMs) &&
      await this.certificateKeyMatch(certificate, key);
  }

  private async validOrigin(origin: OriginCertificate, authority?: Authority): Promise<boolean> {
    const certificate = join(this.originDirectory, origin.certificate);
    const key = join(this.originDirectory, origin.key);
    return await present(certificate) && await present(key) &&
      await this.certificateIsValid(certificate, renewalWindowMs) &&
      await this.certificateKeyMatch(certificate, key) &&
      (authority === undefined || await this.certificateTrustedBy(certificate, authority));
  }

  private async createAuthority(): Promise<Authority> {
    const generation = randomUUID();
    const certificate = "ca-" + generation + ".pem";
    const key = "ca-key-" + generation + ".pem";
    const certificatePath = join(this.caDirectory, certificate);
    const keyPath = join(this.caKeyDirectory, key);
    try {
      await this.command("openssl", [
        "req", "-x509", "-newkey", "rsa:3072", "-nodes", "-sha256", "-days", "3650",
        "-keyout", keyPath, "-out", certificatePath, "-subj", "/CN=Knotplane Tunnel Origin CA",
      ]);
      await Promise.all([fs.chmod(keyPath, 0o600), fs.chmod(certificatePath, 0o644)]);
      const authority = { generation, certificate, key };
      await atomicWrite(join(this.caKeyDirectory, "current.json"), JSON.stringify(authority) + "\n");
      return authority;
    } catch (error) {
      await Promise.all([fs.rm(certificatePath, { force: true }), fs.rm(keyPath, { force: true })]);
      throw error;
    }
  }

  private async createOriginCertificate(authority: Authority): Promise<OriginCertificate> {
    const suffix = randomUUID();
    const certificate = "origin-cert-" + suffix + ".pem";
    const key = "origin-key-" + suffix + ".pem";
    const request = join(this.originDirectory, "origin-" + suffix + ".csr");
    const extensions = join(this.originDirectory, "origin-" + suffix + ".ext");
    const certificatePath = join(this.originDirectory, certificate);
    const keyPath = join(this.originDirectory, key);
    try {
      await this.command("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-sha256", "-keyout", keyPath, "-out", request, "-subj", "/CN=" + tunnelOriginServerName]);
      await atomicWrite(extensions, "subjectAltName=DNS:" + tunnelOriginServerName + "\nextendedKeyUsage=serverAuth\nkeyUsage=digitalSignature,keyEncipherment\n");
      await this.command("openssl", [
        "x509", "-req", "-sha256", "-days", "825", "-in", request,
        "-CA", join(this.caDirectory, authority.certificate),
        "-CAkey", join(this.caKeyDirectory, authority.key),
        "-CAcreateserial", "-CAserial", join(this.caKeyDirectory, "ca-" + authority.generation + ".srl"),
        "-out", certificatePath, "-extfile", extensions,
      ]);
      await Promise.all([fs.chmod(keyPath, 0o600), fs.chmod(certificatePath, 0o644)]);
      return { certificate, key, caGeneration: authority.generation };
    } catch (error) {
      await Promise.all([fs.rm(certificatePath, { force: true }), fs.rm(keyPath, { force: true })]);
      throw error;
    } finally {
      await Promise.all([fs.rm(request, { force: true }), fs.rm(extensions, { force: true })]);
    }
  }

  async cleanup(): Promise<void> {
    if (await readState<OriginCertificate>(join(this.originDirectory, "pending.json"), validOrigin)) return;
    const authority = await this.authority();
    const origin = await readState<OriginCertificate>(join(this.originDirectory, "current.json"), validOrigin);
    if (!authority || !origin) return;
    const caNames = await fs.readdir(this.caDirectory);
    await Promise.all(caNames.filter((name) => /^ca-[0-9a-f-]+\.pem$/i.test(name) && name !== authority.certificate)
      .map((name) => fs.rm(join(this.caDirectory, name), { force: true })));
    const keyNames = await fs.readdir(this.caKeyDirectory);
    await Promise.all(keyNames.filter((name) => (/^ca-key-[0-9a-f-]+\.pem$/i.test(name) && name !== authority.key) || /^ca-[0-9a-f-]+\.srl$/i.test(name))
      .map((name) => fs.rm(join(this.caKeyDirectory, name), { force: true })));
    const originNames = await fs.readdir(this.originDirectory);
    await Promise.all(originNames.filter((name) => (/^origin-cert-[0-9a-f-]+\.pem$/i.test(name) && name !== origin.certificate) || (/^origin-key-[0-9a-f-]+\.pem$/i.test(name) && name !== origin.key))
      .map((name) => fs.rm(join(this.originDirectory, name), { force: true })));
  }

  private async refreshCaBundle(authorities?: Authority[]): Promise<void> {
    const names = authorities
      ? authorities.map((authority) => authority.certificate)
      : (await fs.readdir(this.caDirectory)).filter((name) => /^ca-[0-9a-f-]+\.pem$/i.test(name)).sort();
    const certificates = await Promise.all(names.map((name) => fs.readFile(join(this.caDirectory, name), "utf8")));
    if (certificates.length === 0) throw new Error("Tunnel origin CA certificate is unavailable");
    await atomicWrite(join(this.caDirectory, "ca.pem"), certificates.join("\n"));
    await fs.chmod(join(this.caDirectory, "ca.pem"), 0o644);
  }

  private async publishRoute(origin: OriginCertificate): Promise<void> {
    await atomicWrite(
      join(this.routeDirectory, "knotplane-tunnel-origin.yml"),
      "# Managed by Knotplane Agent. Do not edit.\ntls:\n  certificates:\n    - certFile: " + tunnelOriginCertificateDirectory + "/" + origin.certificate + "\n      keyFile: " + tunnelOriginCertificateDirectory + "/" + origin.key + "\n",
    );
  }

  private async certificateKeyMatch(certificate: string, key: string): Promise<boolean> {
    try {
      const [certificateModulus, keyModulus] = await Promise.all([
        execFile("openssl", ["x509", "-noout", "-modulus", "-in", certificate]),
        execFile("openssl", ["rsa", "-noout", "-modulus", "-in", key]),
      ]);
      return certificateModulus.stdout === keyModulus.stdout;
    } catch { return false; }
  }

  private async certificateTrustedBy(certificate: string, authority: Authority): Promise<boolean> {
    try {
      await execFile("openssl", ["verify", "-CAfile", join(this.caDirectory, authority.certificate), certificate]);
      return true;
    } catch { return false; }
  }
}

function validAuthority(value: Record<string, unknown>): value is Authority {
  return typeof value.generation === "string" && safeFile(value.certificate, "ca-") && safeFile(value.key, "ca-key-");
}

function validOrigin(value: Record<string, unknown>): value is OriginCertificate {
  return typeof value.caGeneration === "string" && safeFile(value.certificate, "origin-cert-") && safeFile(value.key, "origin-key-");
}

function safeFile(value: unknown, prefix: string): value is string {
  return typeof value === "string" && basename(value) === value && value.startsWith(prefix) && value.endsWith(".pem");
}

async function readState<T>(path: string, validate: (value: Record<string, unknown>) => boolean): Promise<T | null> {
  try {
    const value = JSON.parse(await fs.readFile(path, "utf8")) as Record<string, unknown>;
    return validate(value) ? value as T : null;
  } catch { return null; }
}

async function present(path: string): Promise<boolean> {
  try { await fs.access(path, constants.R_OK); return true; } catch { return false; }
}

async function certificateIsValid(path: string, minimumValidityMs: number): Promise<boolean> {
  try {
    await execFile("openssl", ["x509", "-checkend", String(Math.ceil(minimumValidityMs / 1_000)), "-noout", "-in", path]);
    return true;
  } catch { return false; }
}

async function atomicWrite(path: string, value: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + "." + process.pid + "." + Date.now() + ".tmp";
  await fs.writeFile(temporary, value, { mode: 0o600 });
  await fs.rename(temporary, path);
}
