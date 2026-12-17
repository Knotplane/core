import type { AgentClient } from "./agent-client.ts";
import type { Store } from "./store.ts";
import type { IngressTrafficBatch } from "../shared/ingress-traffic.ts";

const retentionMs = 24 * 60 * 60 * 1_000;
const pollIntervalMs = 15_000;
const serviceIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type TrafficBucket = {
  minute: number;
  requests: number;
  status2xx: number;
  status3xx: number;
  status4xx: number;
  status5xx: number;
  responses403: number;
  responses429: number;
  bytes: number;
  durationMs: number;
};
export type TrafficEvent = {
  minute: number;
  kind: "request_spike" | "many_403" | "many_429" | "many_5xx";
  count: number;
};
export type TrafficResponse = {
  serviceId: string;
  from: number;
  until: number;
  lastCollectedAt: number | null;
  state: "waiting" | "ok" | "partial" | "unavailable";
  buckets: TrafficBucket[];
  events: TrafficEvent[];
};

type StateRow = {
  cursor_until: number | null;
  last_collected_at: number | null;
  state: TrafficResponse["state"];
};

function boundedInteger(value: unknown): number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

function boundedNumber(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function validBatch(batch: IngressTrafficBatch): boolean {
  return Number.isSafeInteger(batch.until) && batch.until > 0 &&
    typeof batch.truncated === "boolean" && Array.isArray(batch.rows) &&
    batch.rows.length <= 20_000 && batch.rows.every((row) =>
      serviceIdPattern.test(row.serviceId) &&
      Number.isSafeInteger(row.minute) && row.minute >= 0 && row.minute % 60_000 === 0 &&
      [row.requests, row.status2xx, row.status3xx, row.status4xx, row.status5xx, row.responses403, row.responses429, row.bytes]
        .every((value) => Number.isSafeInteger(value) && value >= 0) && Number.isFinite(row.durationMs) && row.durationMs >= 0 &&
      row.status2xx + row.status3xx + row.status4xx + row.status5xx <= row.requests &&
      row.responses403 <= row.status4xx && row.responses429 <= row.status4xx,
    );
}

function eventsFor(buckets: TrafficBucket[]): TrafficEvent[] {
  return buckets.flatMap((bucket) => {
    const events: TrafficEvent[] = [];
    // These are traffic signals only. They do not identify an attack or a cause.
    if (bucket.requests >= 100) events.push({ minute: bucket.minute, kind: "request_spike", count: bucket.requests });
    if (bucket.responses403 >= 20) events.push({ minute: bucket.minute, kind: "many_403", count: bucket.responses403 });
    if (bucket.responses429 >= 20) events.push({ minute: bucket.minute, kind: "many_429", count: bucket.responses429 });
    if (bucket.status5xx >= 10) events.push({ minute: bucket.minute, kind: "many_5xx", count: bucket.status5xx });
    return events;
  });
}

/** Retains anonymous ingress aggregates. No path, IP address, header, or body
 * is stored here. The Agent owns parsing and redacting the Traefik log. */
export class TrafficCollector {
  private active = false;
  private stopped = false;
  private readonly store: Store;
  private readonly agent: Pick<AgentClient, "ingressTraffic">;

  constructor(store: Store, agent: Pick<AgentClient, "ingressTraffic">) {
    this.store = store;
    this.agent = agent;
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS ingress_traffic_buckets (
        service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
        minute INTEGER NOT NULL,
        requests INTEGER NOT NULL,
        status_2xx INTEGER NOT NULL,
        status_3xx INTEGER NOT NULL,
        status_4xx INTEGER NOT NULL,
        status_5xx INTEGER NOT NULL,
        responses_403 INTEGER NOT NULL,
        responses_429 INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        PRIMARY KEY(service_id, minute)
      );
      CREATE INDEX IF NOT EXISTS ingress_traffic_buckets_retention ON ingress_traffic_buckets(minute);
      CREATE TABLE IF NOT EXISTS ingress_traffic_collection_state (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        cursor_until INTEGER,
        last_collected_at INTEGER,
        state TEXT NOT NULL CHECK(state IN ('waiting','ok','partial','unavailable'))
      );
      INSERT OR IGNORE INTO ingress_traffic_collection_state(singleton, cursor_until, last_collected_at, state)
      VALUES (1, NULL, NULL, 'waiting');
      CREATE TABLE IF NOT EXISTS ingress_traffic_gaps (
        from_at INTEGER NOT NULL,
        until_at INTEGER NOT NULL,
        CHECK(from_at < until_at),
        PRIMARY KEY(from_at, until_at)
      );
      CREATE INDEX IF NOT EXISTS ingress_traffic_gaps_retention ON ingress_traffic_gaps(until_at);
    `);
  }

  start(intervalMs = pollIntervalMs): () => void {
    const timer = setInterval(() => void this.collect(), intervalMs);
    timer.unref();
    void this.collect();
    return () => {
      this.stopped = true;
      clearInterval(timer);
    };
  }

  async collect(): Promise<void> {
    if (this.active || this.stopped) return;
    this.active = true;
    try {
      const state = this.state();
      // The Agent's lower bound is inclusive and its returned `until` is
      // exclusive, so the cursor is safe to reuse without a gap or duplicate.
      const since = state.cursor_until === null ? Math.max(0, Date.now() - retentionMs) : state.cursor_until;
      const batch = await this.agent.ingressTraffic(since);
      if (this.stopped) return;
      if (!validBatch(batch) || batch.until <= since) throw new Error("Ingress traffic response is invalid");
      this.save(batch, batch.truncated ? "partial" : "ok", since);
    } catch {
      if (this.stopped) return;
      this.prune(Date.now());
      this.store.db.prepare(
        "UPDATE ingress_traffic_collection_state SET state='unavailable' WHERE singleton=1",
      ).run();
    } finally {
      this.active = false;
    }
  }

  read(serviceId: string, minutes: 60 | 1440, now = Date.now()): TrafficResponse | null {
    if (!serviceIdPattern.test(serviceId) || !this.store.db.prepare("SELECT 1 FROM services WHERE id=?").get(serviceId)) return null;
    const until = Math.floor(now / 60_000) * 60_000 + 60_000;
    const from = until - minutes * 60_000;
    const buckets = (this.store.db.prepare(`
      SELECT minute, requests, status_2xx, status_3xx, status_4xx, status_5xx, responses_403, responses_429, bytes, duration_ms
      FROM ingress_traffic_buckets WHERE service_id=? AND minute>=? AND minute<? ORDER BY minute ASC
    `).all(serviceId, from, until) as Array<Record<string, unknown>>).map((row): TrafficBucket => ({
      minute: boundedInteger(row.minute), requests: boundedInteger(row.requests), status2xx: boundedInteger(row.status_2xx),
      status3xx: boundedInteger(row.status_3xx), status4xx: boundedInteger(row.status_4xx), status5xx: boundedInteger(row.status_5xx),
      responses403: boundedInteger(row.responses_403), responses429: boundedInteger(row.responses_429), bytes: boundedInteger(row.bytes), durationMs: boundedNumber(row.duration_ms),
    }));
    const state = this.state();
    const gap = this.store.db.prepare(
      "SELECT 1 FROM ingress_traffic_gaps WHERE from_at < ? AND until_at > ? LIMIT 1",
    ).get(until, from);
    return { serviceId, from, until, lastCollectedAt: state.last_collected_at, state: state.state === "unavailable" ? "unavailable" : gap ? "partial" : state.state, buckets, events: eventsFor(buckets) };
  }

  private state(): StateRow {
    return this.store.db.prepare(
      "SELECT cursor_until, last_collected_at, state FROM ingress_traffic_collection_state WHERE singleton=1",
    ).get() as StateRow;
  }

  private save(batch: IngressTrafficBatch, state: TrafficResponse["state"], gapFrom: number): void {
    const now = Date.now();
    const cutoff = now - retentionMs;
    this.store.db.exec("SAVEPOINT knotplane_traffic_collection");
    try {
      const serviceExists = this.store.db.prepare("SELECT 1 FROM services WHERE id=?");
      const add = this.store.db.prepare(`
        INSERT INTO ingress_traffic_buckets(service_id,minute,requests,status_2xx,status_3xx,status_4xx,status_5xx,responses_403,responses_429,bytes,duration_ms)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(service_id,minute) DO UPDATE SET
          requests=requests+excluded.requests,status_2xx=status_2xx+excluded.status_2xx,status_3xx=status_3xx+excluded.status_3xx,
          status_4xx=status_4xx+excluded.status_4xx,status_5xx=status_5xx+excluded.status_5xx,responses_403=responses_403+excluded.responses_403,
          responses_429=responses_429+excluded.responses_429,bytes=bytes+excluded.bytes,duration_ms=duration_ms+excluded.duration_ms
      `);
      for (const row of batch.rows) {
        if (row.minute < cutoff || !serviceExists.get(row.serviceId)) continue;
        add.run(row.serviceId, row.minute, row.requests, row.status2xx, row.status3xx, row.status4xx, row.status5xx, row.responses403, row.responses429, row.bytes, row.durationMs);
      }
      if (state === "partial") this.store.db.prepare(
        "INSERT OR IGNORE INTO ingress_traffic_gaps(from_at, until_at) VALUES (?, ?)",
      ).run(Math.max(0, gapFrom), batch.until);
      this.store.db.prepare("DELETE FROM ingress_traffic_buckets WHERE minute<?").run(cutoff);
      this.store.db.prepare("DELETE FROM ingress_traffic_gaps WHERE until_at<=?").run(cutoff);
      this.store.db.prepare(
        "UPDATE ingress_traffic_collection_state SET cursor_until=?, last_collected_at=?, state=? WHERE singleton=1",
      ).run(batch.until, now, state);
      this.store.db.exec("RELEASE SAVEPOINT knotplane_traffic_collection");
    } catch (error) {
      this.store.db.exec("ROLLBACK TO SAVEPOINT knotplane_traffic_collection; RELEASE SAVEPOINT knotplane_traffic_collection");
      throw error;
    }
  }

  private prune(now: number): void {
    const cutoff = now - retentionMs;
    this.store.db.prepare("DELETE FROM ingress_traffic_buckets WHERE minute<?").run(cutoff);
    this.store.db.prepare("DELETE FROM ingress_traffic_gaps WHERE until_at<=?").run(cutoff);
  }
}
