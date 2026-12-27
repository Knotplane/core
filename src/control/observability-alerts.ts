import { randomUUID } from "node:crypto";
import type { Store } from "./store.ts";

const attemptMaximum = 8;
const requestTimeoutMs = 8_000;

export interface ObservabilityAlertIssue {
  id: string;
  observabilityProjectId?: string;
  projectId: string;
  recurrenceGeneration?: number;
  fingerprint: string;
  level: string;
  representativeEvent: { message: string };
}

type RouteRow = { observability_project_id: string; project_id: string; encrypted_endpoint: string; enabled: number };
type DeliveryRow = { id: string; issue_id: string; observability_project_id: string; project_id: string; generation: number; fingerprint: string; level: string; message: string; attempts: number };

/** Opt-in outbound webhook delivery for new Observability Issues. The endpoint
 * is encrypted at rest, constrained to the operator allowlist, and delivery
 * failures are retried without changing ingestion or application execution. */
export class ObservabilityAlerts {
  private ticking = false;
  private readonly store: Store;
  private readonly fetcher: typeof fetch;
  constructor(store: Store, fetcher: typeof fetch = fetch) {
    this.store = store;
    this.fetcher = fetcher;
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS observability_alert_routes_v2 (
        observability_project_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        encrypted_endpoint TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS observability_alert_deliveries_v2 (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL,
        observability_project_id TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','delivered','failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(issue_id,generation)
      );
      CREATE INDEX IF NOT EXISTS observability_alert_delivery_ready_v2 ON observability_alert_deliveries_v2(status,next_attempt_at);
    `);
  }

  /** Migrates a legacy project-wide route only when it maps to one app. */
  migrateLegacy(projects: Array<{ id: string; projectId: string }>): void {
    const legacy = this.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='observability_alert_routes'").get();
    if (!legacy) return;
    const routes = this.store.db.prepare("SELECT project_id,encrypted_endpoint,enabled,created_at,updated_at FROM observability_alert_routes").all() as Array<{project_id:string;encrypted_endpoint:string;enabled:number;created_at:number;updated_at:number}>;
    for (const route of routes) {
      const matches = projects.filter((project) => project.projectId === route.project_id);
      if (matches.length !== 1) continue;
      const project = matches[0]!;
      this.store.db.prepare("INSERT OR IGNORE INTO observability_alert_routes_v2(observability_project_id,project_id,encrypted_endpoint,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(project.id,route.project_id,route.encrypted_endpoint,route.enabled,route.created_at,route.updated_at);
      const deliveries = this.store.db.prepare("SELECT issue_id,fingerprint,level,message,status,attempts,next_attempt_at,last_error,created_at,updated_at FROM observability_alert_deliveries WHERE project_id=?").all(route.project_id) as Array<{issue_id:string;fingerprint:string;level:string;message:string;status:string;attempts:number;next_attempt_at:number;last_error:string|null;created_at:number;updated_at:number}>;
      for (const delivery of deliveries) this.store.db.prepare("INSERT OR IGNORE INTO observability_alert_deliveries_v2(id,issue_id,observability_project_id,project_id,generation,fingerprint,level,message,status,attempts,next_attempt_at,last_error,created_at,updated_at) VALUES(?,?,?,?,0,?,?,?,?,?,?,?,?,?)").run(randomUUID(),delivery.issue_id,project.id,route.project_id,delivery.fingerprint,delivery.level,delivery.message,delivery.status,delivery.attempts,delivery.next_attempt_at,delivery.last_error,delivery.created_at,delivery.updated_at);
    }
  }

  configure(observabilityProjectId: string, projectIdOrEndpoint: string, endpointOrEnabled?: string | boolean, explicitEnabled = true): { configured: true; enabled: boolean } {
    const scoped = typeof endpointOrEnabled === "string";
    const projectId = scoped ? projectIdOrEndpoint : observabilityProjectId;
    const endpoint = scoped ? endpointOrEnabled : projectIdOrEndpoint;
    const enabled = scoped ? explicitEnabled : typeof endpointOrEnabled === "boolean" ? endpointOrEnabled : true;
    if (!this.store.db.prepare("SELECT 1 FROM projects WHERE id=?").get(projectId) || !allowedEndpoint(endpoint)) throw new Error("Observability alert endpoint is invalid");
    const now = Date.now();
    this.store.db.prepare(`INSERT INTO observability_alert_routes_v2(observability_project_id,project_id,encrypted_endpoint,enabled,created_at,updated_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(observability_project_id) DO UPDATE SET project_id=excluded.project_id,encrypted_endpoint=excluded.encrypted_endpoint,enabled=excluded.enabled,updated_at=excluded.updated_at`)
      .run(observabilityProjectId, projectId, this.store.resources.vault.encrypt({ endpoint }), enabled ? 1 : 0, now, now);
    return { configured: true, enabled };
  }
  remove(observabilityProjectId: string): boolean { return Number(this.store.db.prepare("DELETE FROM observability_alert_routes_v2 WHERE observability_project_id=?").run(observabilityProjectId).changes) === 1; }
  route(observabilityProjectId: string): { configured: boolean; enabled?: boolean } { const row=this.store.db.prepare("SELECT enabled FROM observability_alert_routes_v2 WHERE observability_project_id=?").get(observabilityProjectId) as {enabled:number}|undefined; return row?{configured:true,enabled:row.enabled===1}:{configured:false}; }
  queue(issue: ObservabilityAlertIssue): void {
    if (!validIssue(issue)) return;
    const observabilityProjectId = issue.observabilityProjectId ?? issue.projectId;
    const generation = issue.recurrenceGeneration ?? 0;
    const route = this.store.db.prepare("SELECT enabled FROM observability_alert_routes_v2 WHERE observability_project_id=? AND project_id=?").get(observabilityProjectId, issue.projectId) as {enabled:number}|undefined;
    if (!route?.enabled) return;
    const now=Date.now();
    this.store.db.prepare(`INSERT OR IGNORE INTO observability_alert_deliveries_v2(id,issue_id,observability_project_id,project_id,generation,fingerprint,level,message,status,attempts,next_attempt_at,last_error,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,'pending',0,?,NULL,?,?)`).run(randomUUID(),issue.id,observabilityProjectId,issue.projectId,generation,issue.fingerprint,issue.level,issue.representativeEvent.message.slice(0,8_000),now,now,now);
  }
  async tick(now=Date.now()): Promise<void> {
    if (this.ticking) return; this.ticking=true;
    try {
      const deliveries=this.store.db.prepare("SELECT id,issue_id,observability_project_id,project_id,generation,fingerprint,level,message,attempts FROM observability_alert_deliveries_v2 WHERE status='pending' AND next_attempt_at<=? ORDER BY created_at LIMIT 20").all(now) as DeliveryRow[];
      for (const delivery of deliveries) await this.deliver(delivery,now);
    } finally { this.ticking=false; }
  }
  private async deliver(delivery: DeliveryRow, now: number): Promise<void> {
    const route=this.store.db.prepare("SELECT observability_project_id,project_id,encrypted_endpoint,enabled FROM observability_alert_routes_v2 WHERE observability_project_id=? AND project_id=?").get(delivery.observability_project_id,delivery.project_id) as RouteRow|undefined;
    if(!route || route.enabled!==1) { this.store.db.prepare("UPDATE observability_alert_deliveries_v2 SET status='failed',last_error='route unavailable',updated_at=? WHERE id=?").run(now,delivery.id); return; }
    let endpoint: string;
    try { endpoint=this.store.resources.vault.decrypt<{endpoint:string}>(route.encrypted_endpoint).endpoint; if(!allowedEndpoint(endpoint)) throw new Error("invalid"); }
    catch { this.store.db.prepare("UPDATE observability_alert_deliveries_v2 SET status='failed',last_error='route unavailable',updated_at=? WHERE id=?").run(now,delivery.id); return; }
    const controller=new AbortController(); const timer=setTimeout(()=>controller.abort(),requestTimeoutMs);
    try {
      const response=await this.fetcher(endpoint,{method:"POST",headers:{"content-type":"application/json","user-agent":"Knotplane-Control"},body:JSON.stringify({id:randomUUID(),type:"observability.issue.created",issue:{id:delivery.issue_id,fingerprint:delivery.fingerprint,level:delivery.level,message:delivery.message}}),signal:controller.signal});
      if(!response.ok) throw new Error("delivery failed");
      this.store.db.prepare("UPDATE observability_alert_deliveries_v2 SET status='delivered',attempts=attempts+1,last_error=NULL,updated_at=? WHERE id=?").run(now,delivery.id);
    } catch {
      const attempts=delivery.attempts+1;
      if(attempts>=attemptMaximum) this.store.db.prepare("UPDATE observability_alert_deliveries_v2 SET status='failed',attempts=?,last_error='delivery failed',updated_at=? WHERE id=?").run(attempts,now,delivery.id);
      else this.store.db.prepare("UPDATE observability_alert_deliveries_v2 SET attempts=?,next_attempt_at=?,last_error='delivery failed',updated_at=? WHERE id=?").run(attempts,now+Math.min(15*60_000,5_000*2**Math.min(attempts,8)),now,delivery.id);
    } finally { clearTimeout(timer); }
  }
}

function allowedEndpoint(value: string): boolean { try { const url=new URL(value); const allowed=(process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST??"").split(",").map(x=>x.trim().toLowerCase()).filter(Boolean); return url.protocol==="https:"&&allowed.some(host=>url.hostname===host||url.hostname.endsWith(`.${host}`)); } catch{return false;} }
function validIssue(issue: ObservabilityAlertIssue): boolean { return /^[0-9a-f-]{36}$/i.test(issue.id)&&/^[0-9a-f-]{36}$/i.test(issue.projectId)&&typeof issue.fingerprint==="string"&&typeof issue.level==="string"&&typeof issue.representativeEvent?.message==="string"; }
