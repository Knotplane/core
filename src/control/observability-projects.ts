import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { Store } from "./store.ts";

const publicKeyPattern = /^kp_obs_[A-Za-z0-9_-]{22,}$/;
const eventIdPattern = /^[A-Za-z0-9_-]{8,160}$/;
const hexShaPattern = /^[0-9a-f]{7,64}$/i;
const safeNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,79}$/;
const maxEventBytes = 64 * 1024;
const maxMessageLength = 8_000;
const maxTags = 24;
const maxFrames = 80;
const maxSourceMapBytes = 5 * 1024 * 1024;
const maxEventsPerMinute = 1_000;
const maxBytesPerMinute = 8 * 1024 * 1024;
const maxNewIssuesPerMinute = 200;
const maxRetainedEventsPerProject = 10_000;
const maxPendingPerProject = 100;
const maxPendingTotal = 1_000;

export type ObservabilityProject = {
  id: string;
  name: string;
  projectId: string;
  environmentId: string | null;
  nativeServiceId: string | null;
  retentionDays: number;
  status: "active" | "disabled";
  lastSeenAt: number | null;
  stats: IngestionStats;
};
export type IngestionStats = { accepted: number; aggregated: number; sampled: number; invalid: number; rateLimited: number; quotaExceeded: number; queueFull: number; lastSeenAt: number | null; state: "waiting" | "ok" | "partial" | "unavailable" };
export type IssueStatus = "unresolved" | "resolved" | "ignored";
export type ObservabilityIssue = { id: string; projectId: string; environment: string | null; fingerprint: string; fingerprintVersion: number; level: string; status: IssueStatus; firstSeen: number; lastSeen: number; occurrenceCount: number; recurrenceGeneration: number; representativeEvent: ErrorEvent; lastRelease: string | null; assignee: string | null };
export type ErrorEvent = { eventId: string; timestamp: number; receivedAt: number; level: string; message: string; exception: { type: string; value: string; stack: string | null } | null; frames: Array<{ filename: string; line: number | null; column: number | null; function: string | null }>; environment: string | null; release: string | null; tags: Record<string, string>; traceId: string | null };
export type IngestPayload = { eventId: string; timestamp?: unknown; level?: unknown; message?: unknown; exception?: unknown; frames?: unknown; environment?: unknown; release?: unknown; tags?: unknown; traceId?: unknown };
export type IngestResult = { eventId: string; accepted: true; issueId: string; deduplicated: boolean };
type ProjectRow = { id: string; name: string; project_id: string; environment_id: string | null; native_service_id: string | null; retention_days: number; status: "active" | "disabled"; last_seen_at: number | null };
type KeyRow = { id: string; observability_project_id: string; public_key: string; secret_hash: string; browser_public: number; allowed_origins_json: string; revoked_at: number | null };
type QueuedIngest = { run(): IngestResult; resolve(value: IngestResult): void; reject(error: unknown): void };

function sha256(value: string): string { return createHash("sha256").update(value).digest("base64url"); }
function secret(): string { return randomBytes(32).toString("base64url"); }
function publicKey(): string { return `kp_obs_${randomBytes(18).toString("base64url")}`; }
function boundedString(value: unknown, maximum: number): string | null { return typeof value === "string" && value.length > 0 && value.length <= maximum ? value : null; }
function numberAt(value: unknown, fallback: number): number { const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN; return Number.isSafeInteger(number) && number > 0 && number < 9_007_199_254_740_991 ? number : fallback; }
function json(value: unknown): string { return JSON.stringify(value); }
function parse<T>(value: string | null, fallback: T): T { try { return value ? JSON.parse(value) as T : fallback; } catch { return fallback; } }
function redacted(value: string): string { return value.replace(/(?:authorization|cookie|set-cookie|password|api[_-]?key|token|secret)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]").replace(/(?:sk|pk)_[A-Za-z0-9_-]{12,}/g, "[redacted]"); }
function allowedOrigins(value: unknown): string[] | null { if (!Array.isArray(value) || value.length < 1 || value.length > 20 || !value.every((origin) => typeof origin === "string")) return null; const origins = [...new Set(value as string[])]; return origins.every((origin) => { try { const url = new URL(origin); return url.origin === origin && (url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)); } catch { return false; } }) ? origins : null; }
function githubRepository(value: string): string | null {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(value);
  return match?.[1] ?? null;
}

/** Separate, bounded event store. It intentionally contains no foreign keys into
 * control.sqlite, allowing event retention and recovery to be managed apart. */
export class Observability {
  readonly db: DatabaseSync;
  private readonly store: Store;
  private issueObserver: ((issue: ObservabilityIssue) => void) | null = null;
  private readonly parsedSourceMaps = new Map<string, ParsedSourceMap | null>();
  private readonly pending = new Map<string, QueuedIngest[]>();
  private readonly pendingProjects: string[] = [];
  private pendingCount = 0;
  private processingPending = false;
  constructor(store: Store) {
    this.store = store;
    this.db = new DatabaseSync(join(store.dataDir, "observability.sqlite"));
    // The event store has a hard 100 MiB page budget. Retention plus sample
    // caps normally keep it far below this boundary, while max_page_count is
    // the final disk safeguard if a project sends novel fingerprints forever.
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA max_page_count=25600;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS observability_projects (id TEXT PRIMARY KEY,name TEXT NOT NULL,project_id TEXT NOT NULL,environment_id TEXT,native_service_id TEXT,retention_days INTEGER NOT NULL CHECK(retention_days BETWEEN 1 AND 90),status TEXT NOT NULL CHECK(status IN ('active','disabled')),last_seen_at INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS observability_projects_scope ON observability_projects(project_id, environment_id);
      CREATE TABLE IF NOT EXISTS observability_keys (id TEXT PRIMARY KEY,observability_project_id TEXT NOT NULL REFERENCES observability_projects(id) ON DELETE CASCADE,public_key TEXT NOT NULL UNIQUE,secret_hash TEXT NOT NULL,browser_public INTEGER NOT NULL DEFAULT 0,allowed_origins_json TEXT NOT NULL DEFAULT '[]',revoked_at INTEGER,created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS obs_event_ids (observability_project_id TEXT NOT NULL,event_id TEXT NOT NULL,issue_id TEXT NOT NULL,received_at INTEGER NOT NULL,PRIMARY KEY(observability_project_id,event_id));
      CREATE INDEX IF NOT EXISTS obs_event_ids_retention ON obs_event_ids(received_at);
      CREATE TABLE IF NOT EXISTS obs_issues (id TEXT PRIMARY KEY,observability_project_id TEXT NOT NULL REFERENCES observability_projects(id) ON DELETE CASCADE,environment TEXT,fingerprint_version INTEGER NOT NULL,fingerprint TEXT NOT NULL,level TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('unresolved','resolved','ignored')),first_seen INTEGER NOT NULL,last_seen INTEGER NOT NULL,occurrence_count INTEGER NOT NULL,recurrence_generation INTEGER NOT NULL DEFAULT 0,representative_event_json TEXT NOT NULL,last_release TEXT,assignee TEXT,UNIQUE(observability_project_id,environment,fingerprint_version,fingerprint));
      CREATE INDEX IF NOT EXISTS obs_issues_list ON obs_issues(observability_project_id,status,last_seen DESC);
      CREATE TABLE IF NOT EXISTS obs_events (id TEXT PRIMARY KEY,observability_project_id TEXT NOT NULL REFERENCES observability_projects(id) ON DELETE CASCADE,issue_id TEXT NOT NULL REFERENCES obs_issues(id) ON DELETE CASCADE,event_id TEXT NOT NULL,received_at INTEGER NOT NULL,event_json TEXT NOT NULL,UNIQUE(observability_project_id,event_id));
      CREATE INDEX IF NOT EXISTS obs_events_retention ON obs_events(observability_project_id,received_at);
      CREATE INDEX IF NOT EXISTS obs_events_project ON obs_events(observability_project_id);
      CREATE TABLE IF NOT EXISTS obs_buckets (observability_project_id TEXT NOT NULL REFERENCES observability_projects(id) ON DELETE CASCADE,issue_id TEXT NOT NULL REFERENCES obs_issues(id) ON DELETE CASCADE,minute INTEGER NOT NULL,observed_count INTEGER NOT NULL,retained_count INTEGER NOT NULL,sampled_count INTEGER NOT NULL,dropped_count INTEGER NOT NULL,PRIMARY KEY(observability_project_id,issue_id,minute));
      CREATE TABLE IF NOT EXISTS obs_ingestion_stats (observability_project_id TEXT NOT NULL REFERENCES observability_projects(id) ON DELETE CASCADE,minute INTEGER NOT NULL,accepted INTEGER NOT NULL DEFAULT 0,aggregated INTEGER NOT NULL DEFAULT 0,sampled INTEGER NOT NULL DEFAULT 0,invalid INTEGER NOT NULL DEFAULT 0,rate_limited INTEGER NOT NULL DEFAULT 0,quota_exceeded INTEGER NOT NULL DEFAULT 0,queue_full INTEGER NOT NULL DEFAULT 0,bytes INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(observability_project_id,minute));
      CREATE INDEX IF NOT EXISTS obs_stats_retention ON obs_ingestion_stats(minute);
      CREATE TABLE IF NOT EXISTS obs_releases (id TEXT PRIMARY KEY,observability_project_id TEXT NOT NULL REFERENCES observability_projects(id) ON DELETE CASCADE,version TEXT NOT NULL,environment TEXT,commit_sha TEXT,repository TEXT,pull_number INTEGER,deployment_id TEXT,native_service_id TEXT,created_at INTEGER NOT NULL,UNIQUE(observability_project_id,version,environment));
      CREATE TABLE IF NOT EXISTS obs_source_maps (id TEXT PRIMARY KEY,release_id TEXT NOT NULL REFERENCES obs_releases(id) ON DELETE CASCADE,artifact TEXT NOT NULL,encrypted_content TEXT NOT NULL,created_at INTEGER NOT NULL,UNIQUE(release_id,artifact));
    `);
    try { this.db.exec("ALTER TABLE obs_event_ids ADD COLUMN issue_id TEXT"); } catch { /* Current installations already have the column. */ }
    try { this.db.exec("ALTER TABLE observability_keys ADD COLUMN browser_public INTEGER NOT NULL DEFAULT 0"); } catch { /* Current installations already have the column. */ }
    try { this.db.exec("ALTER TABLE observability_keys ADD COLUMN allowed_origins_json TEXT NOT NULL DEFAULT '[]'"); } catch { /* Current installations already have the column. */ }
    try { this.db.exec("ALTER TABLE obs_issues ADD COLUMN recurrence_generation INTEGER NOT NULL DEFAULT 0"); } catch { /* Current installations already have the column. */ }
  }
  close(): void { this.db.close(); }
  setIssueObserver(observer: ((issue: ObservabilityIssue) => void) | null): void { this.issueObserver = observer; }
  createProject(input: { name: string; projectId: string; environmentId?: string | null; nativeServiceId?: string | null; retentionDays?: number }): ObservabilityProject {
    if (!safeNamePattern.test(input.name) || !this.store.db.prepare("SELECT 1 FROM projects WHERE id=?").get(input.projectId)) throw new Error("Observability project is invalid");
    const environmentId = input.environmentId ?? null;
    if (environmentId && !this.store.db.prepare("SELECT 1 FROM environments WHERE id=? AND project_id=?").get(environmentId, input.projectId)) throw new Error("Environment is invalid");
    const nativeServiceId = input.nativeServiceId ?? null;
    if (nativeServiceId && !this.store.db.prepare("SELECT 1 FROM services s JOIN environments e ON e.id=s.environment_id WHERE s.id=? AND e.project_id=? AND s.environment_id=COALESCE(?, s.environment_id)").get(nativeServiceId, input.projectId, environmentId)) throw new Error("Native service is invalid");
    const retentionDays = input.retentionDays ?? 30;
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 90) throw new Error("Retention must be between 1 and 90 days");
    const now = Date.now(), id = randomUUID();
    this.db.prepare("INSERT INTO observability_projects(id,name,project_id,environment_id,native_service_id,retention_days,status,last_seen_at,created_at,updated_at) VALUES(?,?,?,?,?,?, 'active',NULL,?,?)").run(id,input.name,input.projectId,environmentId,nativeServiceId,retentionDays,now,now);
    return this.project(id)!;
  }
  project(id: string): ObservabilityProject | null { const row = this.db.prepare("SELECT * FROM observability_projects WHERE id=?").get(id) as ProjectRow | undefined; return row ? this.toProject(row) : null; }
  list(projectIds?: Set<string>): ObservabilityProject[] { const rows = this.db.prepare("SELECT * FROM observability_projects ORDER BY updated_at DESC").all() as ProjectRow[]; return rows.filter((row) => !projectIds || projectIds.has(row.project_id)).map((row) => this.toProject(row)); }
  updateProject(id: string, input: { name?: string; retentionDays?: number; status?: "active" | "disabled" }): ObservabilityProject | null { const current = this.project(id); if (!current) return null; const name=input.name ?? current.name, days=input.retentionDays ?? current.retentionDays, status=input.status ?? current.status; if(!safeNamePattern.test(name)||!Number.isInteger(days)||days<1||days>90||!['active','disabled'].includes(status)) throw new Error("Observability project update is invalid"); this.db.prepare("UPDATE observability_projects SET name=?,retention_days=?,status=?,updated_at=? WHERE id=?").run(name,days,status,Date.now(),id); return this.project(id); }
  createKey(projectId: string, input: { browser?: boolean; allowedOrigins?: unknown } = {}): { id: string; publicKey: string; secret: string | null; browser: boolean; allowedOrigins: string[] } { if(!this.project(projectId)) throw new Error("Observability project not found"); const browser=input.browser===true, origins=browser?allowedOrigins(input.allowedOrigins):[]; if(browser&&!origins)throw new Error("Browser ingest origins are invalid"); const value=secret(), entry={id:randomUUID(),publicKey:publicKey(),secret:browser?null:value,browser,allowedOrigins:origins??[]}; this.db.prepare("INSERT INTO observability_keys(id,observability_project_id,public_key,secret_hash,browser_public,allowed_origins_json,revoked_at,created_at) VALUES(?,?,?,?,?,?,NULL,?)").run(entry.id,projectId,entry.publicKey,sha256(value),browser?1:0,json(entry.allowedOrigins),Date.now()); return entry; }
  revokeKey(projectId: string, keyId: string): boolean { return this.db.prepare("UPDATE observability_keys SET revoked_at=? WHERE id=? AND observability_project_id=? AND revoked_at IS NULL").run(Date.now(),keyId,projectId).changes > 0; }
  /** A bounded round-robin admission queue. Callers wait for persistence, so a
   * crash produces a retryable transport failure and never claims acceptance. */
  enqueue(publicKeyValue: string, secretValue: string | null, payload: IngestPayload, payloadBytes: number, origin: string | null = null): Promise<IngestResult> {
    const project = this.authenticatedProject(publicKeyValue, secretValue, origin);
    const projectQueue = this.pending.get(project.id) ?? [];
    if (projectQueue.length >= maxPendingPerProject || this.pendingCount >= maxPendingTotal) { this.stat(project.id, Date.now(), "queue_full", 1); return Promise.reject(new ObservabilityError("Ingest queue is full", 503, true)); }
    return new Promise((resolve, reject) => {
      projectQueue.push({ run: () => this.ingest(publicKeyValue, secretValue, payload, payloadBytes, Date.now(), origin), resolve, reject });
      this.pending.set(project.id, projectQueue); this.pendingCount += 1;
      if (projectQueue.length === 1) this.pendingProjects.push(project.id);
      queueMicrotask(() => this.pump());
    });
  }
  ingest(publicKeyValue: string, secretValue: string | null, payload: IngestPayload, payloadBytes: number, now=Date.now(), origin: string | null = null): IngestResult {
    const project=this.authenticatedProject(publicKeyValue, secretValue, origin);
    if(payloadBytes<1 || payloadBytes>maxEventBytes) { this.stat(project.id,now,"invalid",1); throw new ObservabilityError("Event exceeds size limit",413,false); }
    const normalized=this.normalize(payload,now); if(!normalized) { this.stat(project.id,now,"invalid",1); throw new ObservabilityError("Event is invalid",400,false); }
    const nativeRelease = project.nativeServiceId ? this.nativeRelease(project.nativeServiceId) : null;
    const withNativeRelease = nativeRelease && !normalized.release ? { ...normalized, release: nativeRelease.version } : normalized;
    if (nativeRelease) this.createRelease(project.id, { version: nativeRelease.version, environment: withNativeRelease.environment ?? undefined, commitSha: nativeRelease.commitSha ?? undefined, repository: nativeRelease.repository ?? undefined, deploymentId: nativeRelease.revisionId, nativeServiceId: project.nativeServiceId! });
    const event=this.symbolicate(project.id, withNativeRelease);
    this.prune(project,now);
    const minute=Math.floor(now/60_000)*60_000, used=this.db.prepare("SELECT accepted+aggregated AS events,bytes FROM obs_ingestion_stats WHERE observability_project_id=? AND minute=?").get(project.id,minute) as {events:number;bytes:number}|undefined;
    if((used?.events??0)>=maxEventsPerMinute || (used?.bytes??0)+payloadBytes>maxBytesPerMinute) { this.stat(project.id,now,"rate_limited",1); throw new ObservabilityError("Project ingest quota exceeded",429,true); }
    const prospectiveFingerprint = this.fingerprint(event);
    const knownIssue = this.db.prepare("SELECT 1 FROM obs_issues WHERE observability_project_id=? AND environment=? AND fingerprint_version=1 AND fingerprint=?").get(project.id,event.environment ?? "",prospectiveFingerprint);
    if (!knownIssue && Number((this.db.prepare("SELECT COUNT(*) AS count FROM obs_issues WHERE observability_project_id=? AND first_seen>=?").get(project.id, minute) as {count:number}).count) >= maxNewIssuesPerMinute) { this.stat(project.id,now,"quota_exceeded",1); throw new ObservabilityError("New issue budget exceeded",429,true); }
    this.db.exec("SAVEPOINT obs_ingest");
    try {
      const exists=this.db.prepare("SELECT 1 FROM obs_event_ids WHERE observability_project_id=? AND event_id=?").get(project.id,event.eventId);
      if(exists) { this.db.exec("RELEASE SAVEPOINT obs_ingest"); const issue=this.db.prepare("SELECT issue_id FROM obs_event_ids WHERE observability_project_id=? AND event_id=?").get(project.id,event.eventId) as {issue_id:string}|undefined; return {eventId:event.eventId,accepted:true,issueId:issue?.issue_id??"",deduplicated:true}; }
      const fingerprint=this.fingerprint(event); const environment = event.environment ?? ""; const existing=this.db.prepare("SELECT id,status,last_release FROM obs_issues WHERE observability_project_id=? AND environment=? AND fingerprint_version=1 AND fingerprint=?").get(project.id,environment,fingerprint) as {id:string;status:IssueStatus;last_release:string|null}|undefined;
      const issueId=existing?.id??randomUUID(); const created = !existing;
      const recurred = Boolean(existing && existing.status === "resolved" && event.release && event.release !== existing.last_release);
      if(existing) this.db.prepare("UPDATE obs_issues SET last_seen=?,occurrence_count=occurrence_count+1,last_release=?,status=CASE WHEN ? THEN 'unresolved' ELSE status END,recurrence_generation=recurrence_generation+? WHERE id=?").run(now,event.release,recurred ? 1 : 0,recurred ? 1 : 0,issueId);
      else this.db.prepare("INSERT INTO obs_issues(id,observability_project_id,environment,fingerprint_version,fingerprint,level,status,first_seen,last_seen,occurrence_count,representative_event_json,last_release,assignee) VALUES(?,?,?,?,?,?, 'unresolved',?,?,1,?,?,NULL)").run(issueId,project.id,environment,1,fingerprint,event.level,now,now,json(event),event.release);
      this.db.prepare("INSERT INTO obs_event_ids(observability_project_id,event_id,issue_id,received_at) VALUES(?,?,?,?)").run(project.id,event.eventId,issueId,now);
      const count=this.db.prepare("SELECT COUNT(*) AS count FROM obs_events WHERE observability_project_id=? AND issue_id=?").get(project.id,issueId) as {count:number};
      const projectEventCount=this.db.prepare("SELECT COUNT(*) AS count FROM obs_events WHERE observability_project_id=?").get(project.id) as {count:number}; const retained=count.count<8 && projectEventCount.count<maxRetainedEventsPerProject;
      if(retained) this.db.prepare("INSERT INTO obs_events(id,observability_project_id,issue_id,event_id,received_at,event_json) VALUES(?,?,?,?,?,?)").run(randomUUID(),project.id,issueId,event.eventId,now,json(event));
      this.db.prepare("INSERT INTO obs_buckets(observability_project_id,issue_id,minute,observed_count,retained_count,sampled_count,dropped_count) VALUES(?,?,?,1,?,?,0) ON CONFLICT(observability_project_id,issue_id,minute) DO UPDATE SET observed_count=observed_count+1,retained_count=retained_count+excluded.retained_count,sampled_count=sampled_count+excluded.sampled_count").run(project.id,issueId,minute,retained?1:0,retained?0:1);
      this.stat(project.id,now,retained?"accepted":"aggregated",1,payloadBytes); this.db.prepare("UPDATE observability_projects SET last_seen_at=?,updated_at=? WHERE id=?").run(now,now,project.id);
      this.db.exec("RELEASE SAVEPOINT obs_ingest");
      if (created || recurred) { try { this.issueObserver?.(this.issue(project.id, issueId)!); } catch { /* Alerts must never affect application ingestion. */ } }
      return {eventId:event.eventId,accepted:true,issueId,deduplicated:false};
    } catch(error) { this.db.exec("ROLLBACK TO SAVEPOINT obs_ingest; RELEASE SAVEPOINT obs_ingest"); throw error; }
  }
  issues(projectId:string,input:{status?:string;environment?:string;query?:string;limit?:number}={}):ObservabilityIssue[] { const limit=Math.min(Math.max(input.limit??100,1),100); const clauses=["observability_project_id=?"],values:Array<string|number|null>=[projectId]; if(input.status && ['unresolved','resolved','ignored'].includes(input.status)){clauses.push("status=?");values.push(input.status);} if(input.environment){clauses.push("environment=?");values.push(input.environment);} if(input.query){clauses.push("(fingerprint LIKE ? OR representative_event_json LIKE ?)");values.push(`%${input.query.slice(0,100)}%`,`%${input.query.slice(0,100)}%`);} const rows=this.db.prepare(`SELECT * FROM obs_issues WHERE ${clauses.join(' AND ')} ORDER BY last_seen DESC LIMIT ?`).all(...values,limit) as Array<Record<string,unknown>>; return rows.map(row=>this.toIssue(row)); }
  issue(projectId:string,issueId:string):ObservabilityIssue|null { const row=this.db.prepare("SELECT * FROM obs_issues WHERE id=? AND observability_project_id=?").get(issueId,projectId) as Record<string,unknown>|undefined; return row?this.toIssue(row):null; }
  issueById(issueId:string):ObservabilityIssue|null { const row=this.db.prepare("SELECT * FROM obs_issues WHERE id=?").get(issueId) as Record<string,unknown>|undefined; return row?this.toIssue(row):null; }
  projectForIssue(issueId:string):ObservabilityProject|null { const row=this.db.prepare("SELECT p.* FROM observability_projects p JOIN obs_issues i ON i.observability_project_id=p.id WHERE i.id=?").get(issueId) as ProjectRow|undefined; return row?this.toProject(row):null; }
  actOnIssue(projectId:string,issueId:string,input:{action:"resolve"|"ignore"|"reopen"|"assign";assignee?:string}):ObservabilityIssue|null { const issue=this.issue(projectId,issueId);if(!issue)return null; const next=input.action==='resolve'?'resolved':input.action==='ignore'?'ignored':input.action==='reopen'?'unresolved':issue.status;const assignee=input.action==='assign'&&typeof input.assignee==='string'?input.assignee.slice(0,160):issue.assignee;this.db.prepare("UPDATE obs_issues SET status=?,assignee=? WHERE id=?").run(next,assignee,issueId);return this.issue(projectId,issueId); }
  createRelease(projectId:string,input:{version:string;environment?:string;commitSha?:string;repository?:string;pullNumber?:number;deploymentId?:string;nativeServiceId?:string}):Record<string,unknown> { if(!this.project(projectId)||!boundedString(input.version,160))throw new Error("Release is invalid");if(input.commitSha&&!hexShaPattern.test(input.commitSha))throw new Error("Commit SHA is invalid");if(input.pullNumber!==undefined&&(!Number.isInteger(input.pullNumber)||input.pullNumber<1))throw new Error("Pull request is invalid"); const existing=this.db.prepare("SELECT id FROM obs_releases WHERE observability_project_id=? AND version=? AND environment IS ?").get(projectId,input.version,input.environment??null) as {id:string}|undefined;const id=existing?.id??randomUUID();this.db.prepare("INSERT INTO obs_releases(id,observability_project_id,version,environment,commit_sha,repository,pull_number,deployment_id,native_service_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(observability_project_id,version,environment) DO UPDATE SET commit_sha=excluded.commit_sha,repository=excluded.repository,pull_number=excluded.pull_number,deployment_id=excluded.deployment_id,native_service_id=excluded.native_service_id").run(id,projectId,input.version,input.environment??null,input.commitSha??null,input.repository??null,input.pullNumber??null,input.deploymentId??null,input.nativeServiceId??null,Date.now());return this.release(id)!; }
  releases(projectId:string):Record<string,unknown>[] { return (this.db.prepare("SELECT * FROM obs_releases WHERE observability_project_id=? ORDER BY created_at DESC LIMIT 100").all(projectId) as Array<Record<string,unknown>>).map(row=>this.releaseRow(row)); }
  release(id:string):Record<string,unknown>|null { const row=this.db.prepare("SELECT * FROM obs_releases WHERE id=?").get(id) as Record<string,unknown>|undefined;return row?this.releaseRow(row):null; }
  putSourceMap(projectId:string,input:{releaseId:string;artifact:string;content:string}):{id:string} { const release=this.db.prepare("SELECT id FROM obs_releases WHERE id=? AND observability_project_id=?").get(input.releaseId,projectId);if(!release||!boundedString(input.artifact,512)||Buffer.byteLength(input.content,'utf8')>maxSourceMapBytes)throw new Error("Source map is invalid");const id=randomUUID();this.db.prepare("INSERT INTO obs_source_maps(id,release_id,artifact,encrypted_content,created_at) VALUES(?,?,?,?,?) ON CONFLICT(release_id,artifact) DO UPDATE SET encrypted_content=excluded.encrypted_content,created_at=excluded.created_at").run(id,input.releaseId,input.artifact,this.store.resources.vault.encrypt({content:input.content}),Date.now());return{id}; }
  sourceMap(projectId:string,releaseId:string,artifact:string):string|null { const row=this.db.prepare("SELECT encrypted_content FROM obs_source_maps sm JOIN obs_releases r ON r.id=sm.release_id WHERE sm.release_id=? AND sm.artifact=? AND r.observability_project_id=?").get(releaseId,artifact,projectId) as {encrypted_content:string}|undefined;return row?this.store.resources.vault.decrypt<{content:string}>(row.encrypted_content).content:null; }
  browserOrigin(publicKeyValue: string, origin: string | null): string | null { if(!origin||!publicKeyPattern.test(publicKeyValue))return null; const row=this.db.prepare("SELECT browser_public,allowed_origins_json FROM observability_keys WHERE public_key=? AND revoked_at IS NULL").get(publicKeyValue) as Pick<KeyRow,"browser_public"|"allowed_origins_json">|undefined; return row?.browser_public===1&&parse<string[]>(row.allowed_origins_json,[]).includes(origin)?origin:null; }
  private authenticatedProject(publicKeyValue: string, secretValue: string | null, origin: string | null): ObservabilityProject {
    const key=this.db.prepare("SELECT * FROM observability_keys WHERE public_key=? AND revoked_at IS NULL").get(publicKeyValue) as KeyRow | undefined;
    const browserAllowed = key?.browser_public === 1 && origin !== null && parse<string[]>(key.allowed_origins_json,[]).includes(origin);
    if(!key || !publicKeyPattern.test(publicKeyValue) || !(secretValue ? sha256(secretValue)===key.secret_hash : browserAllowed)) throw new ObservabilityError("Invalid ingest credentials",401,false);
    const project=this.project(key.observability_project_id); if(!project || project.status!=="active") throw new ObservabilityError("Ingest is unavailable",403,false);
    return project;
  }
  private pump(): void {
    if (this.processingPending) return;
    const projectId = this.pendingProjects.shift(); if (!projectId) return;
    const queue = this.pending.get(projectId); const item = queue?.shift();
    if (!item) { this.pending.delete(projectId); return; }
    this.pendingCount -= 1;
    if (queue?.length) this.pendingProjects.push(projectId); else this.pending.delete(projectId);
    this.processingPending = true;
    Promise.resolve().then(item.run).then(item.resolve, item.reject).finally(() => { this.processingPending = false; queueMicrotask(() => this.pump()); });
  }
  private toProject(row:ProjectRow):ObservabilityProject { return {id:row.id,name:row.name,projectId:row.project_id,environmentId:row.environment_id,nativeServiceId:row.native_service_id,retentionDays:row.retention_days,status:row.status,lastSeenAt:row.last_seen_at,stats:this.stats(row.id)}; }
  private stats(projectId:string):IngestionStats { const project=this.db.prepare("SELECT last_seen_at FROM observability_projects WHERE id=?").get(projectId) as {last_seen_at:number|null}|undefined; const now=Date.now(), row=this.db.prepare("SELECT COALESCE(SUM(accepted),0) accepted,COALESCE(SUM(aggregated),0) aggregated,COALESCE(SUM(sampled),0) sampled,COALESCE(SUM(invalid),0) invalid,COALESCE(SUM(rate_limited),0) rate_limited,COALESCE(SUM(quota_exceeded),0) quota_exceeded,COALESCE(SUM(queue_full),0) queue_full FROM obs_ingestion_stats WHERE observability_project_id=? AND minute>=?").get(projectId,now-24*60*60_000) as Record<string,number|null>; const lastSeenAt=project?.last_seen_at??null; const constrained=Number(row.rate_limited)+Number(row.quota_exceeded)+Number(row.queue_full)>0; const state=lastSeenAt===null?"waiting":lastSeenAt<now-15*60_000?"unavailable":constrained?"partial":"ok";return{accepted:Number(row.accepted),aggregated:Number(row.aggregated),sampled:Number(row.sampled),invalid:Number(row.invalid),rateLimited:Number(row.rate_limited),quotaExceeded:Number(row.quota_exceeded),queueFull:Number(row.queue_full),lastSeenAt,state}; }
  private toIssue(row:Record<string,unknown>):ObservabilityIssue { const environment=row.environment===null?null:String(row.environment); return {id:String(row.id),projectId:String(row.observability_project_id),environment:environment||null,fingerprint:String(row.fingerprint),fingerprintVersion:Number(row.fingerprint_version),level:String(row.level),status:row.status as IssueStatus,firstSeen:Number(row.first_seen),lastSeen:Number(row.last_seen),occurrenceCount:Number(row.occurrence_count),recurrenceGeneration:Number(row.recurrence_generation ?? 0),representativeEvent:parse(String(row.representative_event_json),{} as ErrorEvent),lastRelease:row.last_release===null?null:String(row.last_release),assignee:row.assignee===null?null:String(row.assignee)}; }
  private releaseRow(row:Record<string,unknown>):Record<string,unknown>{return{id:row.id,projectId:row.observability_project_id,version:row.version,environment:row.environment,commitSha:row.commit_sha,repository:row.repository,pullNumber:row.pull_number,deploymentId:row.deployment_id,nativeServiceId:row.native_service_id,createdAt:row.created_at};}
  private stat(projectId:string,now:number,column:"accepted"|"aggregated"|"sampled"|"invalid"|"rate_limited"|"quota_exceeded"|"queue_full",count:number,bytes=0):void{const minute=Math.floor(now/60_000)*60_000;this.db.prepare(`INSERT INTO obs_ingestion_stats(observability_project_id,minute,${column},bytes) VALUES(?,?,?,?) ON CONFLICT(observability_project_id,minute) DO UPDATE SET ${column}=${column}+excluded.${column},bytes=bytes+excluded.bytes`).run(projectId,minute,count,bytes);}
  private fingerprint(event:ErrorEvent):string{return sha256(json({type:event.exception?.type??"Error",message:(event.exception?.value??event.message).replace(/\d+/g,"#").slice(0,500),frames:event.frames.slice(0,5).map(frame=>[frame.filename,frame.function])}));}
  /** Source maps never leave this store. The parser maps only generated
   * coordinates that match an authenticated release artifact. Invalid maps
   * leave the original frame untouched so reporting remains fail-open. */
  private symbolicate(projectId: string, event: ErrorEvent): ErrorEvent {
    if (!event.release || event.frames.length === 0) return event;
    const release = this.db.prepare("SELECT id FROM obs_releases WHERE observability_project_id=? AND version=? AND (environment=? OR environment IS NULL) ORDER BY environment IS NULL LIMIT 1").get(projectId, event.release, event.environment ?? "") as {id:string}|undefined;
    if (!release) return event;
    const maps = this.db.prepare("SELECT id,artifact,encrypted_content FROM obs_source_maps WHERE release_id=?").all(release.id) as Array<{id:string;artifact:string;encrypted_content:string}>;
    if (maps.length === 0) return event;
    const frames = event.frames.map((frame) => {
      if (frame.line === null || frame.column === null) return frame;
      const map = maps.find((candidate) => candidate.artifact === frame.filename || candidate.artifact === basename(frame.filename));
      if (!map) return frame;
      const parsed = this.parsedMap(map);
      const original = parsed ? originalPosition(parsed, frame.line, frame.column) : null;
      return original ? { ...frame, filename: redacted(original.source), line: original.line, column: original.column, function: original.name ? redacted(original.name) : frame.function } : frame;
    });
    return { ...event, frames };
  }
  private parsedMap(row: {id:string;encrypted_content:string}): ParsedSourceMap | null {
    if (this.parsedSourceMaps.has(row.id)) return this.parsedSourceMaps.get(row.id) ?? null;
    let parsed: ParsedSourceMap | null = null;
    try { parsed = parseSourceMap(this.store.resources.vault.decrypt<{content:string}>(row.encrypted_content).content); } catch { /* Invalid source maps are not applied. */ }
    this.parsedSourceMaps.set(row.id, parsed); return parsed;
  }
  private nativeRelease(serviceId: string): { version: string; revisionId: string; commitSha: string | null; repository: string | null } | null {
    const row = this.store.db.prepare("SELECT s.revision_id,r.spec_json FROM services s JOIN revisions r ON r.id=s.revision_id WHERE s.id=?").get(serviceId) as {revision_id:string;spec_json:string}|undefined;
    if (!row) return null;
    const spec = parse<{source?:{kind?:unknown;ref?:unknown;url?:unknown}}>(row.spec_json, {});
    const commitSha = spec.source?.kind === "git" && typeof spec.source.ref === "string" && hexShaPattern.test(spec.source.ref) ? spec.source.ref.toLowerCase() : null;
    const repository = spec.source?.kind === "git" && typeof spec.source.url === "string" ? githubRepository(spec.source.url) : null;
    return { version: commitSha ?? row.revision_id, revisionId: row.revision_id, commitSha, repository };
  }
  private normalize(payload:IngestPayload,now:number):ErrorEvent|null { const eventId=boundedString(payload.eventId,160);const message=boundedString(payload.message,maxMessageLength);if(!eventId||!eventIdPattern.test(eventId)||!message)return null;const level=boundedString(payload.level,32)??"error";const exception=payload.exception&&typeof payload.exception==='object'&&!Array.isArray(payload.exception)?payload.exception as Record<string,unknown>:null;const frames=Array.isArray(payload.frames)?payload.frames.slice(0,maxFrames).flatMap((frame)=>{if(!frame||typeof frame!=="object")return[];const item=frame as Record<string,unknown>,filename=boundedString(item.filename,1024);return filename?[{filename:redacted(filename),line:Number.isSafeInteger(item.line)?Number(item.line):null,column:Number.isSafeInteger(item.column)?Number(item.column):null,function:boundedString(item.function,512)}]:[]}):[];const tags:Record<string,string>={};if(payload.tags&&typeof payload.tags==='object'&&!Array.isArray(payload.tags))for(const [key,value] of Object.entries(payload.tags).slice(0,maxTags)){if(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(key)&&typeof value==='string'&&value.length<=256)tags[key]=redacted(value);}return{eventId,timestamp:numberAt(payload.timestamp,now),receivedAt:now,level,message:redacted(message),exception:exception?{type:redacted(boundedString(exception.type,256)??"Error"),value:redacted(boundedString(exception.value,maxMessageLength)??message),stack:typeof exception.stack==='string'?redacted(exception.stack.slice(0,maxMessageLength)):null}:null,frames,environment:boundedString(payload.environment,80),release:boundedString(payload.release,160),tags,traceId:boundedString(payload.traceId,160)}; }
  private prune(project:ObservabilityProject,now:number):void { const cutoff=now-project.retentionDays*24*60*60_000;this.db.prepare("DELETE FROM obs_events WHERE observability_project_id=? AND received_at<?").run(project.id,cutoff);this.db.prepare("DELETE FROM obs_event_ids WHERE observability_project_id=? AND received_at<?").run(project.id,cutoff);this.db.prepare("DELETE FROM obs_buckets WHERE observability_project_id=? AND minute<?").run(project.id,cutoff);this.db.prepare("DELETE FROM obs_ingestion_stats WHERE observability_project_id=? AND minute<?").run(project.id,cutoff);this.db.prepare("DELETE FROM obs_releases WHERE observability_project_id=? AND created_at<?").run(project.id,cutoff); }
}
export class ObservabilityError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  constructor(message: string, status: number, retryable: boolean) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

type SourceMapSegment = { generatedColumn: number; source: number; originalLine: number; originalColumn: number; name: number | null };
type ParsedSourceMap = { sources: string[]; names: string[]; lines: SourceMapSegment[][] };

function basename(value: string): string { const normalized = value.split(/[?#]/, 1)[0] ?? value; return normalized.slice(normalized.lastIndexOf("/") + 1); }

/** A small Source Map v3 decoder. It intentionally implements only the
 * generated-to-original lookup used by stack frames, which avoids exposing or
 * evaluating any source map supplied by an application. */
function parseSourceMap(content: string): ParsedSourceMap | null {
  if (Buffer.byteLength(content, "utf8") > maxSourceMapBytes) return null;
  const map = JSON.parse(content) as { version?: unknown; sources?: unknown; names?: unknown; mappings?: unknown; sourceRoot?: unknown };
  if (map.version !== 3 || !Array.isArray(map.sources) || !Array.isArray(map.names) || typeof map.mappings !== "string" || map.mappings.length > maxSourceMapBytes) return null;
  const root = typeof map.sourceRoot === "string" && map.sourceRoot.length <= 2_048 ? map.sourceRoot : "";
  const sources = map.sources.map((source) => typeof source === "string" && source.length <= 4_096 ? root + source : null);
  const names = map.names.map((name) => typeof name === "string" && name.length <= 1_024 ? name : null);
  if (sources.some((source) => source === null) || names.some((name) => name === null)) return null;
  const lines: SourceMapSegment[][] = [];
  let previousSource = 0, previousOriginalLine = 0, previousOriginalColumn = 0, previousName = 0;
  for (const encodedLine of map.mappings.split(";")) {
    const segments: SourceMapSegment[] = []; let previousGeneratedColumn = 0;
    for (const segment of encodedLine.split(",")) {
      if (!segment) continue;
      const fields = decodeVlq(segment);
      if (fields.length !== 1 && fields.length !== 4 && fields.length !== 5) return null;
      previousGeneratedColumn += fields[0]!;
      if (fields.length === 1) continue;
      previousSource += fields[1]!; previousOriginalLine += fields[2]!; previousOriginalColumn += fields[3]!;
      if (previousSource < 0 || previousSource >= sources.length || previousOriginalLine < 0 || previousOriginalColumn < 0) return null;
      if (fields.length === 5) { previousName += fields[4]!; if (previousName < 0 || previousName >= names.length) return null; }
      segments.push({ generatedColumn: previousGeneratedColumn, source: previousSource, originalLine: previousOriginalLine, originalColumn: previousOriginalColumn, name: fields.length === 5 ? previousName : null });
    }
    lines.push(segments);
  }
  return { sources: sources as string[], names: names as string[], lines };
}
function decodeVlq(encoded: string): number[] {
  const values: number[] = []; let value = 0, shift = 0;
  for (const char of encoded) {
    const digit = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(char);
    if (digit < 0) return [];
    value += (digit & 31) << shift;
    if (digit & 32) { shift += 5; if (shift > 30) return []; continue; }
    values.push(value & 1 ? -(value >> 1) : value >> 1); value = 0; shift = 0;
  }
  return shift === 0 ? values : [];
}
function originalPosition(map: ParsedSourceMap, generatedLine: number, generatedColumn: number): { source: string; line: number; column: number; name: string | null } | null {
  const segments = map.lines[generatedLine - 1]; if (!segments?.length || generatedColumn < 0) return null;
  let selected: SourceMapSegment | null = null;
  for (const segment of segments) { if (segment.generatedColumn > generatedColumn) break; selected = segment; }
  if (!selected) return null;
  return { source: map.sources[selected.source]!, line: selected.originalLine + 1, column: selected.originalColumn, name: selected.name === null ? null : map.names[selected.name]! };
}
