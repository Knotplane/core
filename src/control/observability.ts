import type { Store } from "./store.ts";

type FetchLike = typeof fetch;

function prometheusLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

export type MetricPoint = { name: string; value: number; labels?: Record<string, string> };

/** Metadata-only operational metrics. Values, logs and request payloads are
 * intentionally excluded so this is safe to expose to an owner collector. */
export function metricPoints(store: Store): MetricPoint[] {
  const points: MetricPoint[] = [];
  const serviceRows = store.db.prepare(`SELECT environment_id, state, COUNT(*) AS count FROM services GROUP BY environment_id, state`).all() as Array<Record<string, unknown>>;
  for (const row of serviceRows) points.push({ name: "knotplane_services", value: Number(row.count), labels: { environment_id: String(row.environment_id), state: String(row.state) } });
  const operationRows = store.db.prepare(`SELECT state, COUNT(*) AS count FROM operations GROUP BY state`).all() as Array<Record<string, unknown>>;
  for (const row of operationRows) points.push({ name: "knotplane_operations", value: Number(row.count), labels: { state: String(row.state) } });
  const resourceRows = store.db.prepare(`SELECT environment_id, state, type, COUNT(*) AS count FROM resources GROUP BY environment_id, state, type`).all() as Array<Record<string, unknown>>;
  for (const row of resourceRows) points.push({ name: "knotplane_resources", value: Number(row.count), labels: { environment_id: String(row.environment_id), state: String(row.state), type: String(row.type) } });
  const audit = store.db.prepare("SELECT COUNT(*) AS count FROM audit_events").get() as { count: number };
  points.push({ name: "knotplane_audit_events_total", value: Number(audit.count) });
  return points;
}

export function prometheusMetrics(store: Store): string {
  const points = metricPoints(store);
  const descriptions: Record<string, string> = {
    knotplane_services: "Knotplane services grouped by current state.",
    knotplane_operations: "Knotplane deployment operations grouped by current state.",
    knotplane_resources: "Knotplane resources grouped by current state and type.",
    knotplane_audit_events_total: "Knotplane retained audit event count.",
  };
  return Object.entries(descriptions).flatMap(([name, help]) => {
    const group = points.filter((point) => point.name === name);
    return [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, ...group.map((point) => `${point.name}${point.labels && Object.keys(point.labels).length ? `{${Object.entries(point.labels).map(([key, value]) => `${key}="${prometheusLabel(value)}"`).join(",")}}` : ""} ${point.value}`)];
  }).join("\n") + "\n";
}

export function auditMetadata(store: Store, limit = 100): Array<{ id: string; actor: string; action: string; targetId: string | null; createdAt: number }> {
  const bounded = Math.max(1, Math.min(500, limit));
  return (store.db.prepare(`SELECT id, actor, action, target_id, created_at FROM audit_events ORDER BY created_at DESC, id DESC LIMIT ?`).all(bounded) as Array<Record<string, unknown>>)
    .map((row) => ({ id: String(row.id), actor: String(row.actor), action: String(row.action), targetId: row.target_id === null ? null : String(row.target_id), createdAt: Number(row.created_at) }));
}

function collectorAllowed(endpoint: string): URL {
  const allowed = (process.env.KNOTPLANE_OTLP_METRICS_ALLOWLIST ?? "").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  let parsed: URL;
  try { parsed = new URL(endpoint); } catch { throw new Error("Metrics collector endpoint is invalid"); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || !allowed.some((host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`)))
    throw new Error("Metrics collector endpoint is not allowed");
  return parsed;
}

/** Sends safe aggregate metric points using the OTLP HTTP JSON resource-metrics
 * envelope. The endpoint is operator-controlled and allowlisted. */
export async function exportOtlpMetrics(store: Store, fetcher: FetchLike = fetch): Promise<{ exported: number }> {
  const raw = process.env.KNOTPLANE_OTLP_METRICS_ENDPOINT;
  if (!raw) throw new Error("Metrics collector is not configured");
  const endpoint = collectorAllowed(raw);
  const now = `${Date.now() * 1_000_000}`;
  const points = metricPoints(store);
  const body = {
    resourceMetrics: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "knotplane-control" } }] }, scopeMetrics: [{ scope: { name: "knotplane.control" }, metrics: points.map((point) => ({ name: point.name, gauge: { dataPoints: [{ attributes: Object.entries(point.labels ?? {}).map(([key, value]) => ({ key, value: { stringValue: value } })), asDouble: point.value, timeUnixNano: now }] } })) }] }],
  };
  const response = await fetcher(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("Metrics collector rejected the export");
  store.auditEvent("owner", "observability.metrics_exported", null, String(points.length));
  return { exported: points.length };
}
