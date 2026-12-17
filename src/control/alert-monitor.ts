import { statfs } from "node:fs/promises";
import { connect } from "node:tls";
import type { Store } from "./store.ts";

export type RuntimeAlert = {
  key: string;
  event: "service.failed" | "storage.low" | "tls.expiring";
  environmentId: string;
  subjectId: string;
  occurredAt: number;
};

export type RuntimeAlertProbe = {
  freeBytes(dataDirectory: string): Promise<number | null>;
  certificateExpiry(host: string, port: number, servername: string): Promise<number | null>;
};

export type RuntimeAlertConfig = {
  minimumFreeBytes: number;
  tlsIngressHost: string | null;
  tlsIngressPort: number;
  tlsWarningMs: number;
  monitorIntervalMs: number;
  tlsProbeLimit: number;
};

const defaultTlsWarningMs = 21 * 24 * 60 * 60_000;
const defaultMonitorIntervalMs = 60_000;
const defaultTlsProbeLimit = 8;

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** The TLS peer is always the local ingress, never a user-provided URL. */
export function runtimeAlertConfig(environment = process.env): RuntimeAlertConfig {
  const configured = environment.KNOTPLANE_ALERT_TLS_INGRESS_HOST?.trim() ?? "";
  const tlsIngressHost = configured === "ingress" || configured === "127.0.0.1" || configured === "::1"
    ? configured || null
    : null;
  return {
    minimumFreeBytes: positiveInteger(environment.KNOTPLANE_ALERT_MIN_FREE_BYTES, 0),
    tlsIngressHost,
    tlsIngressPort: positiveInteger(environment.KNOTPLANE_ALERT_TLS_INGRESS_PORT, 443),
    tlsWarningMs: positiveInteger(environment.KNOTPLANE_ALERT_TLS_WARNING_MS, defaultTlsWarningMs),
    monitorIntervalMs: positiveInteger(environment.KNOTPLANE_ALERT_MONITOR_INTERVAL_MS, defaultMonitorIntervalMs),
    tlsProbeLimit: Math.min(64, positiveInteger(environment.KNOTPLANE_ALERT_TLS_PROBE_LIMIT, defaultTlsProbeLimit)),
  };
}

export const defaultRuntimeAlertProbe: RuntimeAlertProbe = {
  async freeBytes(dataDirectory) {
    try {
      const value = await statfs(dataDirectory);
      const free = BigInt(value.bavail) * BigInt(value.bsize);
      return free <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(free) : Number.MAX_SAFE_INTEGER;
    } catch {
      return null;
    }
  },
  certificateExpiry(host, port, servername) {
    return new Promise((resolve) => {
      const socket = connect({ host, port, servername, rejectUnauthorized: false });
      const finish = (value: number | null) => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(value);
      };
      socket.setTimeout(5_000, () => finish(null));
      socket.once("error", () => finish(null));
      socket.once("secureConnect", () => {
        const certificate = socket.getPeerCertificate();
        const expiry = typeof certificate.valid_to === "string"
          ? Date.parse(certificate.valid_to)
          : Number.NaN;
        finish(Number.isFinite(expiry) ? expiry : null);
      });
    });
  },
};

/**
 * Collects coarse health facts only. It returns no error text, URLs,
 * certificate subject data, filesystem paths, or service configuration.
 */
export async function collectRuntimeAlerts(
  store: Store,
  config = runtimeAlertConfig(),
  probe: RuntimeAlertProbe = defaultRuntimeAlertProbe,
  now = Date.now(),
): Promise<RuntimeAlert[]> {
  const alerts: RuntimeAlert[] = [];
  const environments = store.state().environments.filter((environment) => !environment.closedAt);
  const activeEnvironmentIds = new Set(environments.map((environment) => environment.id));
  for (const service of store.state().services) {
    if (activeEnvironmentIds.has(service.environmentId) && service.state === "failed") {
      alerts.push({
        key: `service:${service.id}`,
        event: "service.failed",
        environmentId: service.environmentId,
        subjectId: service.id,
        occurredAt: now,
      });
    }
  }
  if (config.minimumFreeBytes > 0) {
    const free = await probe.freeBytes(store.dataDir);
    if (free !== null && free < config.minimumFreeBytes) {
      for (const environment of environments) {
        alerts.push({
          key: `storage:${environment.id}`,
          event: "storage.low",
          environmentId: environment.id,
          subjectId: environment.id,
          occurredAt: now,
        });
      }
    }
  }
  if (!config.tlsIngressHost) return alerts;
  const tlsTargets: Array<{ serviceId: string; environmentId: string; domain: string }> = [];
  for (const service of store.state().services) {
    if (!activeEnvironmentIds.has(service.environmentId) || service.kind !== "web" || service.state !== "running") continue;
    for (const domain of service.domains) {
      // The name is used only as SNI against the fixed ingress. Keep invalid
      // configuration from becoming an unexpected protocol payload.
      const normalized = domain.trim().toLowerCase();
      if (normalized.length === 0 || normalized.length > 253 || /[\s/\\]/.test(normalized)) continue;
      tlsTargets.push({ serviceId: service.id, environmentId: service.environmentId, domain: normalized });
    }
  }
  // A bounded batch puts an upper limit on sockets per monitoring sweep. The
  // default probe has its own five-second socket timeout.
  for (const target of tlsTargets.slice(0, config.tlsProbeLimit)) {
    const expiry = await probe.certificateExpiry(config.tlsIngressHost, config.tlsIngressPort, target.domain);
    if (expiry !== null && expiry > now && expiry - now <= config.tlsWarningMs) {
      alerts.push({
        key: `tls:${target.serviceId}:${target.domain}`,
        event: "tls.expiring",
        environmentId: target.environmentId,
        subjectId: target.serviceId,
        occurredAt: now,
      });
    }
  }
  return alerts;
}
