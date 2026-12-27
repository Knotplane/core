/**
 * The small, portable public status-page contract shared by Knotplane Control
 * and the optional hosted status service. Keep this module free of Node APIs.
 */
export type PublicServiceState = "running" | "pending" | "stopped" | "failed" | "unknown";

export type PublicIncident = {
  /** Index into the published `services` list, never an internal service ID. */
  serviceIndex: number;
  startedAt: number;
  resolvedAt: number | null;
};

export type PublicStatus = {
  version: 1;
  title: string;
  generatedAt: number;
  services: Array<{ name: string; state: PublicServiceState }>;
  /** Omitted by v1 publishers. Readers normalize omission to an empty list. */
  incidents?: PublicIncident[];
};

const serviceStates = new Set<PublicServiceState>([
  "running", "pending", "stopped", "failed", "unknown",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const valueKeys = Object.keys(value);
  return valueKeys.length === keys.length && valueKeys.every((key) => keys.includes(key));
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 100 && value.trim() === value;
}

/**
 * Validates data which may have crossed a Control/hosted-status boundary.
 * The strict key checks deliberately make future contract changes explicit.
 */
export function parsePublicStatus(input: unknown): PublicStatus | null {
  if (!isRecord(input) ||
    (!hasOnlyKeys(input, ["version", "title", "generatedAt", "services"]) &&
      !hasOnlyKeys(input, ["version", "title", "generatedAt", "services", "incidents"]))) return null;
  if (input.version !== 1 || !isText(input.title)) return null;
  if (
    typeof input.generatedAt !== "number"
    || !Number.isSafeInteger(input.generatedAt)
    || input.generatedAt < 0
    || Number.isNaN(new Date(input.generatedAt).valueOf())
  ) return null;
  if (!Array.isArray(input.services) || input.services.length < 1 || input.services.length > 100) return null;

  const services: PublicStatus["services"] = [];
  for (const service of input.services) {
    if (!isRecord(service) || !hasOnlyKeys(service, ["name", "state"])) return null;
    if (!isText(service.name) || typeof service.state !== "string" || !serviceStates.has(service.state as PublicServiceState)) return null;
    services.push({ name: service.name, state: service.state as PublicServiceState });
  }
  const incidents: PublicIncident[] = [];
  if (input.incidents !== undefined) {
    if (!Array.isArray(input.incidents) || input.incidents.length > 120) return null;
    let previousStartedAt = Number.POSITIVE_INFINITY;
    for (const incident of input.incidents) {
      if (!isRecord(incident) || !hasOnlyKeys(incident, ["serviceIndex", "startedAt", "resolvedAt"])) return null;
      const { serviceIndex, startedAt, resolvedAt } = incident;
      if (typeof serviceIndex !== "number" || !Number.isSafeInteger(serviceIndex) || serviceIndex < 0 || serviceIndex >= services.length ||
        typeof startedAt !== "number" || !Number.isSafeInteger(startedAt) || startedAt < 0 || Number.isNaN(new Date(startedAt).valueOf()) ||
        startedAt > previousStartedAt) return null;
      if (resolvedAt !== null &&
        (typeof resolvedAt !== "number" || !Number.isSafeInteger(resolvedAt) || resolvedAt < startedAt || Number.isNaN(new Date(resolvedAt).valueOf()))) return null;
      incidents.push({
        serviceIndex,
        startedAt,
        resolvedAt,
      });
      previousStartedAt = startedAt;
    }
  }
  return { version: 1, title: input.title, generatedAt: input.generatedAt, services, incidents };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    "\"": "&quot;",
  })[character]!);
}

const labels: Record<PublicServiceState, string> = {
  running: "Running",
  pending: "Deploying",
  stopped: "Stopped",
  failed: "Disrupted",
  unknown: "Unknown",
};

function summary(services: PublicStatus["services"], stale: boolean): { label: string; detail: string; state: PublicServiceState } {
  if (stale) return {
    label: "Status unavailable",
    detail: "Knotplane has stopped receiving status updates. Current service status is unknown.",
    state: "unknown",
  };
  if (services.some((service) => service.state === "failed")) return {
    label: "Service disruption",
    detail: "Knotplane is reporting a runtime failure for one or more services.",
    state: "failed",
  };
  if (services.some((service) => service.state === "unknown")) return {
    label: "Status unknown",
    detail: "Knotplane cannot currently confirm the runtime state of one or more services.",
    state: "unknown",
  };
  if (services.some((service) => service.state === "pending")) return {
    label: "Service changes in progress",
    detail: "Knotplane is applying a service change. One or more services may be starting or stopping.",
    state: "pending",
  };
  if (services.some((service) => service.state === "stopped")) return {
    label: "Some services stopped",
    detail: "Knotplane reports one or more services as stopped.",
    state: "stopped",
  };
  return {
    label: "All services running",
    detail: "Knotplane reports every published service as running.",
    state: "running",
  };
}

function formatTime(timestamp: number): string {
  return new Date(timestamp).toISOString().replace(/\.\d{3}Z$/, " UTC").replace("T", " ");
}

function stateIcon(state: PublicServiceState): string {
  if (state === "running") return '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="6.1"/><path d="m7.2 10.1 1.8 1.8 3.9-4"/></svg>';
  if (state === "pending") return '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3.6v2.7M10 13.7v2.7M16.4 10h-2.7M6.3 10H3.6"/><circle cx="10" cy="10" r="3.7"/></svg>';
  if (state === "failed") return '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3.4 17 16.1H3L10 3.4Z"/><path d="M10 7.5v4.1M10 14.1h.01"/></svg>';
  if (state === "stopped") return '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="5" y="5" width="10" height="10" rx="1.4"/></svg>';
  return '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="6.1"/><path d="M10 7.1v3.4M10 13.1h.01"/></svg>';
}

/** Renders a complete standalone page without scripts or external resources. */
export function statusHtml(snapshot: PublicStatus, stale = false): string {
  const current = summary(snapshot.services, stale);
  const incidents = snapshot.incidents ?? [];
  const cards = snapshot.services.map((service) => {
    const state = stale ? "unknown" : service.state;
    return `<li class="service"><article class="service-row state-${state}"><span class="service-state-icon" aria-hidden="true">${stateIcon(state)}</span><strong class="service-name">${escapeHtml(service.name)}</strong><span class="badge badge-${state}">${labels[state]}</span></article></li>`;
  }).join("");
  const incidentRows = incidents.map((incident) => {
    const service = snapshot.services[incident.serviceIndex]!;
    const isOngoing = incident.resolvedAt === null;
    const label = isOngoing ? (stale ? "Last recorded ongoing" : "Ongoing") : "Resolved";
    const times = isOngoing
      ? `<span>Started ${formatTime(incident.startedAt)}</span>`
      : `<span>Started ${formatTime(incident.startedAt)}</span><span>Resolved ${formatTime(incident.resolvedAt!)}</span>`;
    return `<li class="incident"><article class="incident-row ${isOngoing ? "incident-ongoing" : "incident-resolved"}"><span class="incident-icon" aria-hidden="true">${stateIcon(isOngoing ? "pending" : "running")}</span><span class="incident-copy"><strong>${escapeHtml(service.name)}</strong><span class="incident-times">${times}</span></span><span class="incident-status">${label}</span></article></li>`;
  }).join("");
  const title = escapeHtml(snapshot.title);
  const refreshed = formatTime(snapshot.generatedAt);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="60">
  <meta name="robots" content="noindex">
  <title>${title} status · Knotplane</title>
  <style>
    :root { --kp-base:#0d0e11; --kp-canvas:#101114; --kp-panel:#141518; --kp-raised:#1a1b1f; --kp-line:#2c2e34; --kp-border-hover:#363940; --kp-fg:#f3f4f6; --kp-secondary:#a1a5ae; --kp-muted:#8d929e; --kp-info:#83b4fa; --kp-good:#6dc6a0; --kp-bad:#ef8587; --kp-warning:#e1b276; color-scheme: dark; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background:var(--kp-base); color:var(--kp-fg); }
    * { box-sizing: border-box; }
    body { margin: 0; min-width: 320px; background:var(--kp-base); }
    .shell-header { height: 51px; border-bottom: 1px solid var(--kp-line); background:var(--kp-base); }
    .shell-header-inner { align-items: center; display: flex; height: 100%; justify-content: space-between; margin: 0 auto; max-width: 1240px; padding: 0 20px; }
    .brand { align-items: center; color:var(--kp-fg); display: inline-flex; font-size: 13px; font-weight: 680; gap: 9px; letter-spacing: -.01em; min-width: 0; }
    .brand-mark { align-items: center; background: #eceef1; border-radius: 7px; color: #111216; display: grid; flex: 0 0 auto; height: 28px; place-items: center; width: 28px; }
    .brand-mark svg { fill: none; height: 19px; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.65; width: 19px; }
    .brand-divider { background:var(--kp-line); height: 18px; margin: 0 10px; width: 1px; }
    .brand-status { color:var(--kp-secondary); font-size: 12px; font-weight: 560; }
    .canvas { background:var(--kp-base); min-height: calc(100vh - 51px); padding: 30px 20px 44px; }
    main { margin: 0 auto; max-width: 860px; }
    .status-head { align-items: center; display: flex; gap: 24px; justify-content: space-between; margin: 0 0 18px; }
    .kicker { color:var(--kp-muted); font-size: 10px; font-weight: 700; letter-spacing: .09em; margin: 0 0 6px; text-transform: uppercase; }
    h1 { color:var(--kp-fg); font-size: clamp(22px, 3vw, 30px); font-weight: 680; letter-spacing: -.035em; line-height: 1.12; margin: 0; overflow-wrap: anywhere; }
    .overview { align-items: center; background:var(--kp-panel); border: 1px solid var(--kp-line); border-radius: 7px; display: flex; gap: 10px; max-width: 420px; padding: 9px 10px; }
    .overview-state { color:var(--kp-secondary); flex: 0 0 auto; height: 18px; width: 18px; }
    .overview-state svg { fill: none; height: 18px; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.65; width: 18px; }
    .overview-copy { min-width: 0; }
    .overview-copy strong { color:var(--kp-fg); display: block; font-size: 12px; font-weight: 650; line-height: 1.25; }
    .overview-copy span { color:var(--kp-secondary); display: block; font-size: 11px; line-height: 1.35; margin-top: 2px; }
    .overview.state-running .overview-state { color:var(--kp-good); }.overview.state-pending .overview-state { color:var(--kp-warning); }.overview.state-stopped .overview-state { color:#b7bcc5; }.overview.state-failed .overview-state { color:var(--kp-bad); }.overview.state-unknown .overview-state { color:#a99ae5; }
    .service-area { background:var(--kp-panel); border: 1px solid var(--kp-line); border-radius: 8px; overflow: hidden; }
    .services-title { border-bottom: 1px solid var(--kp-line); color:var(--kp-fg); font-size: 12px; font-weight: 680; margin: 0; padding: 13px 14px; }
    ul { list-style: none; margin: 0; padding: 0; }
    .service { min-width: 0; }
    .service + .service { border-top: 1px solid var(--kp-line); }
    .service-row { align-items: center; display: flex; gap: 9px; min-height: 53px; padding: 10px 14px; }
    .service-state-icon { display: inline-flex; flex: 0 0 auto; height: 16px; width: 16px; }.service-state-icon svg { fill:none; height:16px; stroke:currentColor; stroke-linecap:round; stroke-linejoin:round; stroke-width:1.65; width:16px; }.state-running .service-state-icon { color:var(--kp-good); }.state-pending .service-state-icon { color:var(--kp-warning); }.state-stopped .service-state-icon { color:#b7bcc5; }.state-failed .service-state-icon { color:var(--kp-bad); }.state-unknown .service-state-icon { color:#a99ae5; }
    .service-name { color:var(--kp-fg); font-size: 12px; font-weight: 650; letter-spacing: -.01em; line-height: 1.32; min-width: 0; overflow-wrap: anywhere; }
    .badge { display: inline-block; font-size: 12px; font-weight: 620; line-height: 1.2; margin-left: auto; min-width: 82px; padding-left: 16px; text-align: left; }
    .badge-running { color:#a9d7c1; }.badge-pending { color:#ecc98e; }.badge-stopped { color:#b7bcc5; }.badge-failed { color:#f3a9aa; }.badge-unknown { color:#c5b9ef; }
    .metadata { align-items: center; color:var(--kp-muted); display: flex; font-size: 12px; gap: 8px; justify-content: space-between; line-height: 1.45; margin: 12px 2px 0; }
    .metadata time { color:var(--kp-secondary); white-space: nowrap; }
    .incident-area { background:var(--kp-panel); border: 1px solid var(--kp-line); border-radius: 8px; margin-top: 16px; overflow: hidden; }
    .incident + .incident { border-top:1px solid var(--kp-line); }.incident-row { align-items:center; display:flex; gap:9px; min-height:58px; padding:10px 14px; }.incident-icon { display:inline-flex; flex:0 0 auto; height:16px; width:16px; }.incident-icon svg { fill:none; height:16px; stroke:currentColor; stroke-linecap:round; stroke-linejoin:round; stroke-width:1.65; width:16px; }.incident-ongoing .incident-icon,.incident-ongoing .incident-status { color:var(--kp-warning); }.incident-resolved .incident-icon,.incident-resolved .incident-status { color:var(--kp-good); }.incident-copy { display:grid; gap:2px; min-width:0; }.incident-copy strong { color:var(--kp-fg); font-size:12px; font-weight:650; line-height:1.25; overflow-wrap:anywhere; }.incident-times { color:var(--kp-muted); display:flex; flex-wrap:wrap; font-size:11px; line-height:1.3; }.incident-times span + span::before { content:" · "; }.incident-status { font-size:12px; font-weight:620; line-height:1.2; margin-left:auto; min-width:82px; padding-left:16px; text-align:left; }
    .incident-empty { color:var(--kp-muted); font-size:12px; margin:0; padding:16px 14px; }
    .history-note { border-top:1px solid var(--kp-line); color:var(--kp-muted); font-size:11px; line-height:1.45; margin:0; padding:10px 14px; }
    @media (max-width: 650px) { .shell-header-inner { padding: 0 12px; }.brand-divider,.brand-status { display: none; }.canvas { min-height: calc(100vh - 51px); padding: 18px 12px 30px; }.status-head { align-items: stretch; display: grid; gap: 12px; grid-template-columns:minmax(0,1fr); justify-content:stretch; margin-bottom: 14px; }.overview { max-width: none; }.services-title { padding: 12px; }.service-row { min-height: 50px; padding: 9px 12px; }.badge { padding-left: 10px; }.incident-area { margin-top:12px; }.incident-row { align-items:start; min-height:64px; padding:10px 12px; }.incident-icon { margin-top:2px; }.incident-copy { padding-right:4px; }.incident-times { display:grid; gap:1px; font-size:10px; }.incident-times span + span::before { content:none; }.incident-status { min-width:82px; padding-left:10px; }.metadata { align-items: start; flex-direction: column; gap: 2px; margin-top: 10px; }.metadata time { white-space: normal; } }
  </style>
</head>
<body>
  <header class="shell-header"><div class="shell-header-inner"><div class="brand"><span class="brand-mark"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4.5 4.5h3.2l4.6 5.5 3.7-4.1"/><path d="M4.5 15.5h3.2L12.3 10l3.7 4.1"/><circle cx="4.3" cy="4.5" r="1.1"/><circle cx="4.3" cy="15.5" r="1.1"/><circle cx="16.1" cy="5.9" r="1.1"/><circle cx="16.1" cy="14.1" r="1.1"/></svg></span><span>Knotplane</span><span class="brand-divider"></span><span class="brand-status">Public status</span></div></div></header>
  <div class="canvas"><main>
    <section class="status-head" aria-labelledby="project-title"><div><p class="kicker">Project status</p><h1 id="project-title">${title}</h1></div><div class="overview state-${current.state}" aria-labelledby="overall-status"><span class="overview-state">${stateIcon(current.state)}</span><div class="overview-copy"><strong id="overall-status">${current.label}</strong><span>${current.detail}</span></div></div></section>
    <section class="service-area" aria-labelledby="services-title"><h2 class="services-title" id="services-title">Services</h2><ul>${cards}</ul></section>
    <section class="incident-area" aria-labelledby="incidents-title"><h2 class="services-title" id="incidents-title">Incident history</h2>${incidents.length ? `<ul>${incidentRows}</ul>${stale ? '<p class="history-note">Source updates are unavailable. Unresolved incidents may have changed.</p>' : ""}` : '<p class="incident-empty">No published incident history yet.</p>'}</section>
    <div class="metadata"><span>Runtime state only. HTTP availability is not measured.</span><span>Status generated at: <time datetime="${new Date(snapshot.generatedAt).toISOString()}">${refreshed}</time></span></div>
  </main></div>
</body>
</html>`;
}

/** Conservative response headers for a public, dynamic status document. */
export function statusHeaders(): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  };
}
