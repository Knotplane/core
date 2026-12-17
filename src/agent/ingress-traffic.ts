import type { IngressTrafficBatch, IngressTrafficRow } from "../shared/ingress-traffic.ts";

const routerPattern = /^service-([0-9a-f]{32})@file$/i;
const minuteMs = 60_000;

type AccessLog = {
  RouterName?: unknown;
  DownstreamStatus?: unknown;
  DownstreamContentSize?: unknown;
  Duration?: unknown;
};

function serviceId(routerName: unknown): string | null {
  if (typeof routerName !== "string") return null;
  const match = routerPattern.exec(routerName);
  if (!match) return null;
  const id = match[1]!.toLowerCase();
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

function finite(value: unknown, minimum = 0): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum
    ? value
    : null;
}

function safeInteger(value: unknown, minimum = 0): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum
    ? value
    : null;
}

/** Reduces only Traefik's allowlisted fields. Request data never leaves Agent. */
export function aggregateIngressTraffic(log: string, since: number, until: number, lineLimit: number): IngressTrafficBatch {
  const rows = new Map<string, IngressTrafficRow>();
  const lines = log.split("\n").filter(Boolean);
  for (const line of lines.slice(0, lineLimit)) {
    let item: AccessLog;
    const match = /^(\S+)\s+(\{.*\})$/.exec(line);
    if (!match) continue;
    const timestamp = Date.parse(match[1]!);
    try {
      const parsed: unknown = JSON.parse(match[2]!);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      item = parsed as AccessLog;
    } catch { continue; }
    const id = serviceId(item.RouterName);
    const status = safeInteger(item.DownstreamStatus, 100);
    const bytes = safeInteger(item.DownstreamContentSize);
    const durationNs = finite(item.Duration);
    if (!id || !Number.isFinite(timestamp) || timestamp < since || timestamp >= until || !status || bytes === null || durationNs === null) continue;
    const minute = Math.floor(timestamp / minuteMs) * minuteMs;
    const key = `${id}:${minute}`;
    const row = rows.get(key) ?? { serviceId: id, minute, requests: 0, status2xx: 0, status3xx: 0, status4xx: 0, status5xx: 0, responses403: 0, responses429: 0, bytes: 0, durationMs: 0 };
    const durationMs = row.durationMs + durationNs / 1_000_000;
    if (!Number.isSafeInteger(row.bytes + bytes) || !Number.isFinite(durationMs)) continue;
    row.requests += 1;
    if (status >= 200 && status < 300) row.status2xx += 1;
    else if (status >= 300 && status < 400) row.status3xx += 1;
    else if (status >= 400 && status < 500) row.status4xx += 1;
    else if (status >= 500 && status < 600) row.status5xx += 1;
    if (status === 403) row.responses403 += 1;
    if (status === 429) row.responses429 += 1;
    row.bytes += bytes;
    row.durationMs = durationMs;
    rows.set(key, row);
  }
  return { until, truncated: lines.length >= lineLimit, rows: [...rows.values()].sort((left, right) => left.minute - right.minute || left.serviceId.localeCompare(right.serviceId)) };
}
