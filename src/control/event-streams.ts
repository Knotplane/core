import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { Groups } from "./groups.ts";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";
import type { Store } from "./store.ts";

const uuid = /^[0-9a-f-]{36}$/;
const name = /^[a-z][a-z0-9-]{0,62}$/;
const key = /^[A-Za-z][A-Za-z0-9_-]{0,62}$/;
const maxRetention = 30 * 24 * 60 * 60 * 1_000;
const maxEventBytes = 256 * 1024;

type Row = Record<string, unknown>;
type Stream = {
  id: string;
  environment_id: string;
  group_id: string;
  name: string;
  schema_json: string;
  retention_ms: number;
  next_sequence: number;
  created_at: number;
  updated_at: number;
};
type Pipeline = {
  id: string;
  environment_id: string;
  group_id: string;
  stream_id: string;
  name: string;
  transform_json: string;
  sink_domain: "documents" | "buckets";
  sink_resource_id: string;
  offset: number;
  created_at: number;
  updated_at: number;
};
type Event = {
  id: string;
  stream_id: string;
  sequence: number;
  source_id: string;
  body_json: string;
  created_at: number;
  expires_at: number;
};
type Schema = Record<
  string,
  {
    type: "string" | "number" | "boolean" | "object" | "array";
    required: boolean;
  }
>;
type Transform = {
  select: string[] | null;
  rename: Record<string, string>;
  defaults: Row;
};

function object(value: unknown, label = "input"): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Row;
}
function text(value: unknown, label: string, pattern = name): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}
function rows<T>(db: DatabaseSync, sql: string, ...args: any[]): T[] {
  return db.prepare(sql).all(...args) as T[];
}
function row<T>(db: DatabaseSync, sql: string, ...args: any[]): T | null {
  return (db.prepare(sql).get(...args) as T | undefined) ?? null;
}
function audit(
  store: Store,
  action: string,
  target: string,
  detail: Row,
): void {
  store.db.prepare(
    "INSERT INTO audit_events(id,actor,action,target_id,detail,created_at) VALUES(?,'platform',?,?,?,?)",
  ).run(randomUUID(), action, target, JSON.stringify(detail), Date.now());
}
function jsonBytes(
  value: unknown,
  label: string,
  maximum = maxEventBytes,
): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined || Buffer.byteLength(encoded) > maximum) {
    throw new Error(`${label} exceeds its size limit`);
  }
  return encoded;
}

function schema(raw: unknown): Schema {
  const input = raw === undefined ? {} : object(raw, "schema");
  const entries = Object.entries(input);
  if (entries.length > 64) throw new Error("schema has too many fields");
  const parsed: Schema = {};
  for (const [field, declaration] of entries) {
    if (!key.test(field)) throw new Error("schema field is invalid");
    const value = object(declaration, "schema field");
    const type = value.type;
    if (
      type !== "string" && type !== "number" && type !== "boolean" &&
      type !== "object" && type !== "array"
    ) throw new Error("schema type is invalid");
    if (value.required !== undefined && typeof value.required !== "boolean") {
      throw new Error("schema required is invalid");
    }
    if (
      Object.keys(value).some((item) => item !== "type" && item !== "required")
    ) throw new Error("schema field is invalid");
    parsed[field] = { type, required: value.required === true };
  }
  return parsed;
}
function parseSchema(raw: string): Schema {
  try {
    return schema(JSON.parse(raw));
  } catch {
    throw new Error("Stored stream schema is invalid");
  }
}
function validateBody(value: unknown, definition: Schema): Row {
  const body = object(value, "event body");
  for (const [field, rule] of Object.entries(definition)) {
    const candidate = body[field];
    if (candidate === undefined) {
      if (rule.required) throw new Error(`event body is missing ${field}`);
      continue;
    }
    const actual = Array.isArray(candidate)
      ? "array"
      : candidate === null
      ? "null"
      : typeof candidate;
    if (actual !== rule.type) {
      throw new Error(`event body ${field} must be ${rule.type}`);
    }
  }
  return body;
}
function transform(raw: unknown): Transform {
  const input = raw === undefined ? {} : object(raw, "transform");
  if (
    Object.keys(input).some((item) =>
      item !== "select" && item !== "rename" && item !== "defaults"
    )
  ) throw new Error("transform is invalid");
  const select = input.select === undefined || input.select === null
    ? null
    : Array.isArray(input.select) && input.select.length <= 64 &&
        input.select.every((item) => typeof item === "string" && key.test(item))
    ? [...new Set(input.select)]
    : (() => {
      throw new Error("transform select is invalid");
    })();
  const renameInput = input.rename === undefined
    ? {}
    : object(input.rename, "transform rename");
  const rename: Record<string, string> = {};
  for (const [from, to] of Object.entries(renameInput)) {
    if (!key.test(from) || typeof to !== "string" || !key.test(to)) {
      throw new Error("transform rename is invalid");
    }
    rename[from] = to;
  }
  const defaults = input.defaults === undefined
    ? {}
    : object(input.defaults, "transform defaults");
  jsonBytes(defaults, "transform defaults", 16 * 1024);
  return { select, rename, defaults };
}
function parseTransform(raw: string): Transform {
  try {
    return transform(JSON.parse(raw));
  } catch (error) {
    throw new Error(
      `Stored pipeline transform is invalid: ${
        error instanceof Error ? error.message : "unknown"
      }`,
    );
  }
}
function applyTransform(input: Row, definition: Transform): Row {
  const output: Row = { ...definition.defaults };
  for (const [field, value] of Object.entries(input)) {
    if (definition.select === null || definition.select.includes(field)) {
      output[definition.rename[field] ?? field] = value;
    }
  }
  jsonBytes(output, "transformed event");
  return output;
}
function retention(value: unknown): number {
  if (value === undefined) return 7 * 24 * 60 * 60 * 1_000;
  if (
    !Number.isSafeInteger(value) || (value as number) < 60_000 ||
    (value as number) > maxRetention
  ) throw new Error("retentionMs must be between one minute and 30 days");
  return value as number;
}
function limit(value: unknown): number {
  if (value === undefined) return 100;
  if (
    !Number.isSafeInteger(value) || (value as number) < 1 ||
    (value as number) > 1_000
  ) throw new Error("limit must be between 1 and 1000");
  return value as number;
}

function activeGroup(ctx: PlatformContext): Groups {
  const groups = new Groups(ctx.store);
  const group = groups.get(ctx.groupId);
  if (!group || group.environmentId !== ctx.environmentId) {
    throw new Error("Group is unavailable in this environment");
  }
  return groups;
}
function stream(ctx: PlatformContext, raw: Row): Stream {
  const id = text(raw.streamId, "streamId", uuid);
  const item = row<Stream>(
    ctx.store.db,
    "SELECT * FROM platform_event_streams WHERE id=? AND environment_id=?",
    id,
    ctx.environmentId,
  );
  if (!item || item.group_id !== ctx.groupId) {
    throw new Error("Stream is unavailable in this group");
  }
  return item;
}
function pipeline(ctx: PlatformContext, raw: Row): Pipeline {
  const id = text(raw.pipelineId, "pipelineId", uuid);
  const item = row<Pipeline>(
    ctx.store.db,
    "SELECT * FROM platform_event_pipelines WHERE id=? AND environment_id=?",
    id,
    ctx.environmentId,
  );
  if (!item || item.group_id !== ctx.groupId) {
    throw new Error("Pipeline is unavailable in this group");
  }
  return item;
}
function streamSummary(item: Stream) {
  return {
    id: item.id,
    environmentId: item.environment_id,
    groupId: item.group_id,
    name: item.name,
    schema: parseSchema(item.schema_json),
    retentionMs: item.retention_ms,
    nextSequence: item.next_sequence,
    createdAt: item.created_at,
    updatedAt: item.updated_at,
  };
}
function pipelineSummary(item: Pipeline) {
  return {
    id: item.id,
    environmentId: item.environment_id,
    groupId: item.group_id,
    streamId: item.stream_id,
    name: item.name,
    transform: parseTransform(item.transform_json),
    sink: { domain: item.sink_domain, resourceId: item.sink_resource_id },
    offset: item.offset,
    createdAt: item.created_at,
    updatedAt: item.updated_at,
  };
}
function deadLetter(
  store: Store,
  streamId: string,
  eventId: string | null,
  pipelineId: string | null,
  reason: string,
  body: unknown,
): string {
  const id = randomUUID();
  store.db.prepare(
    "INSERT INTO platform_event_dead_letters(id,stream_id,event_id,pipeline_id,reason,body_json,created_at) VALUES(?,?,?,?,?,?,?)",
  ).run(
    id,
    streamId,
    eventId,
    pipelineId,
    reason.slice(0, 300),
    jsonBytes(body, "dead letter"),
    Date.now(),
  );
  return id;
}

export function install(store: Store): void {
  store.db.exec(
    "CREATE TABLE IF NOT EXISTS platform_event_streams (id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL, name TEXT NOT NULL, schema_json TEXT NOT NULL, retention_ms INTEGER NOT NULL, next_sequence INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(environment_id,group_id,name)); CREATE TABLE IF NOT EXISTS platform_event_events (id TEXT PRIMARY KEY, stream_id TEXT NOT NULL REFERENCES platform_event_streams(id) ON DELETE CASCADE, sequence INTEGER NOT NULL, source_id TEXT NOT NULL, body_json TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, UNIQUE(stream_id,sequence), UNIQUE(stream_id,source_id)); CREATE INDEX IF NOT EXISTS platform_event_events_ready ON platform_event_events(stream_id,sequence,expires_at); CREATE TABLE IF NOT EXISTS platform_event_subscribers (id TEXT PRIMARY KEY, stream_id TEXT NOT NULL REFERENCES platform_event_streams(id) ON DELETE CASCADE, group_id TEXT NOT NULL, name TEXT NOT NULL, offset INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(stream_id,group_id,name)); CREATE TABLE IF NOT EXISTS platform_event_pipelines (id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL, stream_id TEXT NOT NULL REFERENCES platform_event_streams(id) ON DELETE CASCADE, name TEXT NOT NULL, transform_json TEXT NOT NULL, sink_domain TEXT NOT NULL CHECK(sink_domain IN ('documents','buckets')), sink_resource_id TEXT NOT NULL, offset INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(stream_id,name)); CREATE TABLE IF NOT EXISTS platform_event_pipeline_deliveries (pipeline_id TEXT NOT NULL REFERENCES platform_event_pipelines(id) ON DELETE CASCADE, event_id TEXT NOT NULL, delivered_at INTEGER NOT NULL, PRIMARY KEY(pipeline_id,event_id)); CREATE TABLE IF NOT EXISTS platform_event_dead_letters (id TEXT PRIMARY KEY, stream_id TEXT NOT NULL REFERENCES platform_event_streams(id) ON DELETE CASCADE, event_id TEXT, pipeline_id TEXT REFERENCES platform_event_pipelines(id) ON DELETE CASCADE, reason TEXT NOT NULL, body_json TEXT NOT NULL, created_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS platform_event_analytics (pipeline_id TEXT NOT NULL REFERENCES platform_event_pipelines(id) ON DELETE CASCADE, event_id TEXT NOT NULL, bucket_at INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(pipeline_id,event_id)); CREATE INDEX IF NOT EXISTS platform_event_analytics_query ON platform_event_analytics(pipeline_id,bucket_at);",
  );
}

export async function execute(
  ctx: PlatformContext,
  domain: string,
  action: string,
  raw: Row,
): Promise<unknown> {
  if (domain === "streams") return streams(ctx, action, raw);
  if (domain === "pipelines") return pipelines(ctx, action, raw);
  if (domain === "analytics") return analytics(ctx, action, raw);
  throw new Error("Unsupported event stream domain");
}

async function streams(
  ctx: PlatformContext,
  action: string,
  raw: Row,
): Promise<unknown> {
  const groups = activeGroup(ctx);
  if (action === "create") {
    const now = Date.now(), id = randomUUID();
    const item: Stream = {
      id,
      environment_id: ctx.environmentId,
      group_id: ctx.groupId,
      name: text(raw.name, "name"),
      schema_json: JSON.stringify(schema(raw.schema)),
      retention_ms: retention(raw.retentionMs),
      next_sequence: 1,
      created_at: now,
      updated_at: now,
    };
    ctx.store.db.exec("SAVEPOINT platform_event_stream_create");
    try {
      ctx.store.db.prepare(
        "INSERT INTO platform_event_streams(id,environment_id,group_id,name,schema_json,retention_ms,next_sequence,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
      ).run(
        item.id,
        item.environment_id,
        item.group_id,
        item.name,
        item.schema_json,
        item.retention_ms,
        1,
        now,
        now,
      );
      groups.addMember(ctx.groupId, "event-streams", id, "owned");
      ctx.store.db.exec("RELEASE SAVEPOINT platform_event_stream_create");
    } catch (error) {
      ctx.store.db.exec(
        "ROLLBACK TO SAVEPOINT platform_event_stream_create; RELEASE SAVEPOINT platform_event_stream_create",
      );
      throw error;
    }
    audit(ctx.store, "platform.stream.created", id, { name: item.name });
    return streamSummary(item);
  }
  if (action === "list") {
    return {
      streams: rows<Stream>(
        ctx.store.db,
        "SELECT * FROM platform_event_streams WHERE environment_id=? AND group_id=? ORDER BY name",
        ctx.environmentId,
        ctx.groupId,
      ).map(streamSummary),
    };
  }
  const item = stream(ctx, raw);
  if (action === "get") return streamSummary(item);
  if (action === "publish") {
    const sourceId = raw.sourceId === undefined
      ? randomUUID()
      : text(raw.sourceId, "sourceId", /^[A-Za-z0-9._:-]{1,128}$/);
    const prior = row<Event>(
      ctx.store.db,
      "SELECT id,stream_id,sequence,source_id,body_json,created_at,expires_at FROM platform_event_events WHERE stream_id=? AND source_id=?",
      item.id,
      sourceId,
    );
    if (prior) {
      return {
        accepted: true,
        id: prior.id,
        sequence: prior.sequence,
        idempotencyReplay: true,
      };
    }
    let body: Row;
    try {
      body = validateBody(raw.body, parseSchema(item.schema_json));
    } catch (error) {
      const deadLetterId = deadLetter(
        ctx.store,
        item.id,
        null,
        null,
        error instanceof Error ? error.message : "schema validation failed",
        raw.body,
      );
      audit(ctx.store, "platform.stream.rejected", item.id, { deadLetterId });
      return { accepted: false, deadLetterId };
    }
    const now = Date.now(), id = randomUUID(), sequence = item.next_sequence;
    ctx.store.db.exec("SAVEPOINT platform_event_publish");
    try {
      if (
        ctx.store.db.prepare(
          "UPDATE platform_event_streams SET next_sequence=next_sequence+1,updated_at=? WHERE id=? AND next_sequence=?",
        ).run(now, item.id, sequence).changes !== 1
      ) throw new Error("Stream sequence conflict");
      ctx.store.db.prepare(
        "INSERT INTO platform_event_events(id,stream_id,sequence,source_id,body_json,created_at,expires_at) VALUES(?,?,?,?,?,?,?)",
      ).run(
        id,
        item.id,
        sequence,
        sourceId,
        jsonBytes(body, "event body"),
        now,
        now + item.retention_ms,
      );
      ctx.store.db.exec("RELEASE SAVEPOINT platform_event_publish");
    } catch (error) {
      ctx.store.db.exec(
        "ROLLBACK TO SAVEPOINT platform_event_publish; RELEASE SAVEPOINT platform_event_publish",
      );
      throw error;
    }
    audit(ctx.store, "platform.stream.published", item.id, {
      eventId: id,
      sequence,
    });
    return { accepted: true, id, sequence, idempotencyReplay: false };
  }
  if (action === "subscribe") {
    const id = randomUUID(),
      now = Date.now(),
      subscriberName = text(raw.name, "name");
    ctx.store.db.exec("SAVEPOINT platform_event_subscribe");
    try {
      ctx.store.db.prepare(
        "INSERT INTO platform_event_subscribers(id,stream_id,group_id,name,offset,created_at,updated_at) VALUES(?,?,?,?,0,?,?)",
      ).run(id, item.id, ctx.groupId, subscriberName, now, now);
      groups.addMember(ctx.groupId, "event-subscribers", id, "owned");
      ctx.store.db.exec("RELEASE SAVEPOINT platform_event_subscribe");
    } catch (error) {
      ctx.store.db.exec(
        "ROLLBACK TO SAVEPOINT platform_event_subscribe; RELEASE SAVEPOINT platform_event_subscribe",
      );
      throw error;
    }
    audit(ctx.store, "platform.stream.subscribed", id, { streamId: item.id });
    return { id, streamId: item.id, name: subscriberName, offset: 0 };
  }
  if (action === "consume") {
    const subscriberId = text(raw.subscriberId, "subscriberId", uuid),
      subscriber = row<{ id: string; offset: number }>(
        ctx.store.db,
        "SELECT id,offset FROM platform_event_subscribers WHERE id=? AND stream_id=? AND group_id=?",
        subscriberId,
        item.id,
        ctx.groupId,
      );
    if (!subscriber) throw new Error("Subscriber is unavailable in this group");
    const events = rows<Event>(
      ctx.store.db,
      "SELECT id,stream_id,sequence,source_id,body_json,created_at,expires_at FROM platform_event_events WHERE stream_id=? AND sequence>? AND expires_at>? ORDER BY sequence LIMIT ?",
      item.id,
      subscriber.offset,
      Date.now(),
      limit(raw.limit),
    ).map(eventView);
    return { subscriberId, offset: subscriber.offset, events };
  }
  if (action === "ack") {
    const subscriberId = text(raw.subscriberId, "subscriberId", uuid),
      sequence = positiveSequence(raw.sequence);
    if (
      ctx.store.db.prepare(
        "UPDATE platform_event_subscribers SET offset=MAX(offset,?),updated_at=? WHERE id=? AND stream_id=? AND group_id=?",
      ).run(sequence, Date.now(), subscriberId, item.id, ctx.groupId)
        .changes !== 1
    ) throw new Error("Subscriber is unavailable in this group");
    audit(ctx.store, "platform.stream.acknowledged", subscriberId, {
      streamId: item.id,
      sequence,
    });
    return { subscriberId, offset: sequence };
  }
  if (action === "replay") {
    const subscriberId = text(raw.subscriberId, "subscriberId", uuid),
      sequence = raw.fromSequence === undefined
        ? 0
        : positiveSequence(raw.fromSequence);
    if (
      ctx.store.db.prepare(
        "UPDATE platform_event_subscribers SET offset=?,updated_at=? WHERE id=? AND stream_id=? AND group_id=?",
      ).run(
        Math.max(0, sequence - 1),
        Date.now(),
        subscriberId,
        item.id,
        ctx.groupId,
      ).changes !== 1
    ) throw new Error("Subscriber is unavailable in this group");
    audit(ctx.store, "platform.stream.replayed", subscriberId, {
      streamId: item.id,
      fromSequence: sequence,
    });
    return { subscriberId, offset: Math.max(0, sequence - 1) };
  }
  if (action === "deadLetters") {
    return {
      deadLetters: rows<
        {
          id: string;
          event_id: string | null;
          pipeline_id: string | null;
          reason: string;
          body_json: string;
          created_at: number;
        }
      >(
        ctx.store.db,
        "SELECT id,event_id,pipeline_id,reason,body_json,created_at FROM platform_event_dead_letters WHERE stream_id=? ORDER BY created_at DESC LIMIT ?",
        item.id,
        limit(raw.limit),
      ).map((entry) => ({
        id: entry.id,
        eventId: entry.event_id,
        pipelineId: entry.pipeline_id,
        reason: entry.reason,
        body: JSON.parse(entry.body_json),
        createdAt: entry.created_at,
      })),
    };
  }
  throw new Error("Unsupported stream action");
}
function eventView(event: Event) {
  return {
    id: event.id,
    sequence: event.sequence,
    sourceId: event.source_id,
    body: JSON.parse(event.body_json),
    createdAt: event.created_at,
    expiresAt: event.expires_at,
  };
}
function positiveSequence(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error("sequence is invalid");
  }
  return value as number;
}

async function pipelines(
  ctx: PlatformContext,
  action: string,
  raw: Row,
): Promise<unknown> {
  activeGroup(ctx);
  if (action === "create") {
    if (!ctx.owner) throw new Error("Only an owner may configure pipelines");
    const source = stream(ctx, { streamId: raw.streamId }),
      sink = object(raw.sink, "sink"),
      domain = sink.domain;
    if (domain !== "documents" && domain !== "buckets") {
      throw new Error("pipeline sink domain is invalid");
    }
    const resourceId = text(sink.resourceId, "sink resourceId", uuid),
      now = Date.now(),
      id = randomUUID();
    const item: Pipeline = {
      id,
      environment_id: ctx.environmentId,
      group_id: ctx.groupId,
      stream_id: source.id,
      name: text(raw.name, "name"),
      transform_json: JSON.stringify(transform(raw.transform)),
      sink_domain: domain,
      sink_resource_id: resourceId,
      offset: 0,
      created_at: now,
      updated_at: now,
    };
    const groups = new Groups(ctx.store);
    ctx.store.db.exec("SAVEPOINT platform_event_pipeline_create");
    try {
      ctx.store.db.prepare(
        "INSERT INTO platform_event_pipelines(id,environment_id,group_id,stream_id,name,transform_json,sink_domain,sink_resource_id,offset,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,0,?,?)",
      ).run(
        item.id,
        item.environment_id,
        item.group_id,
        item.stream_id,
        item.name,
        item.transform_json,
        item.sink_domain,
        item.sink_resource_id,
        now,
        now,
      );
      groups.addMember(ctx.groupId, "event-pipelines", id, "owned");
      ctx.store.db.exec("RELEASE SAVEPOINT platform_event_pipeline_create");
    } catch (error) {
      ctx.store.db.exec(
        "ROLLBACK TO SAVEPOINT platform_event_pipeline_create; RELEASE SAVEPOINT platform_event_pipeline_create",
      );
      throw error;
    }
    audit(ctx.store, "platform.pipeline.created", id, {
      streamId: source.id,
      sink: domain,
    });
    return pipelineSummary(item);
  }
  if (action === "list") {
    return {
      pipelines: rows<Pipeline>(
        ctx.store.db,
        "SELECT * FROM platform_event_pipelines WHERE environment_id=? AND group_id=? ORDER BY name",
        ctx.environmentId,
        ctx.groupId,
      ).map(pipelineSummary),
    };
  }
  const item = pipeline(ctx, raw);
  if (action === "get") return pipelineSummary(item);
  if (action !== "run") throw new Error("Unsupported pipeline action");
  const source = stream(ctx, { streamId: item.stream_id }),
    events = rows<Event>(
      ctx.store.db,
      "SELECT id,stream_id,sequence,source_id,body_json,created_at,expires_at FROM platform_event_events WHERE stream_id=? AND sequence>? AND expires_at>? ORDER BY sequence LIMIT ?",
      source.id,
      item.offset,
      Date.now(),
      limit(raw.limit),
    );
  let delivered = 0, deadLetters = 0, offset = item.offset;
  for (const event of events) {
    offset = event.sequence;
    const duplicate = row<{ event_id: string }>(
      ctx.store.db,
      "SELECT event_id FROM platform_event_pipeline_deliveries WHERE pipeline_id=? AND event_id=?",
      item.id,
      event.id,
    );
    if (duplicate) continue;
    let body: Row;
    try {
      body = applyTransform(
        object(JSON.parse(event.body_json), "event body"),
        parseTransform(item.transform_json),
      );
      const data = await import("./data-plane.ts");
      if (item.sink_domain === "documents") {
        await data.execute(ctx, "documents", "put", {
          resourceId: item.sink_resource_id,
          key: `${item.id}:${event.id}`,
          value: body,
          expectedRevision: 0,
        });
      } else {await data.execute(ctx, "buckets", "put", {
          resourceId: item.sink_resource_id,
          key: `pipelines/${item.id}/${event.id}.json`,
          base64: Buffer.from(JSON.stringify(body)).toString("base64url"),
          contentType: "application/json",
          expectedRevision: 0,
        });}
      ctx.store.db.prepare(
        "INSERT OR IGNORE INTO platform_event_pipeline_deliveries(pipeline_id,event_id,delivered_at) VALUES(?,?,?)",
      ).run(item.id, event.id, Date.now());
      const bucket = Math.floor(event.created_at / 60_000) * 60_000;
      ctx.store.db.prepare(
        "INSERT OR IGNORE INTO platform_event_analytics(pipeline_id,event_id,bucket_at,count) VALUES(?,?,?,1)",
      ).run(item.id, event.id, bucket);
      delivered++;
    } catch (error) {
      deadLetter(
        ctx.store,
        source.id,
        event.id,
        item.id,
        error instanceof Error ? error.message : "pipeline failed",
        JSON.parse(event.body_json),
      );
      deadLetters++;
    }
  }
  ctx.store.db.prepare(
    "UPDATE platform_event_pipelines SET offset=?,updated_at=? WHERE id=?",
  ).run(offset, Date.now(), item.id);
  audit(ctx.store, "platform.pipeline.ran", item.id, {
    delivered,
    deadLetters,
    offset,
  });
  return { pipelineId: item.id, delivered, deadLetters, offset };
}

function analytics(ctx: PlatformContext, action: string, raw: Row): unknown {
  activeGroup(ctx);
  if (action !== "query") throw new Error("Unsupported analytics action");
  const from = raw.from === undefined ? 0 : positiveTimestamp(raw.from, "from"),
    to = raw.to === undefined ? Date.now() : positiveTimestamp(raw.to, "to");
  if (to < from || to - from > maxRetention) {
    throw new Error("analytics time range is invalid");
  }
  const pipelineId = raw.pipelineId === undefined
    ? null
    : text(raw.pipelineId, "pipelineId", uuid);
  if (pipelineId) pipeline(ctx, { pipelineId });
  const limitValue = limit(raw.limit);
  const query = pipelineId
    ? "SELECT a.pipeline_id,a.bucket_at,SUM(a.count) AS count FROM platform_event_analytics a JOIN platform_event_pipelines p ON p.id=a.pipeline_id WHERE p.group_id=? AND a.pipeline_id=? AND a.bucket_at>=? AND a.bucket_at<=? GROUP BY a.pipeline_id,a.bucket_at ORDER BY a.bucket_at LIMIT ?"
    : "SELECT a.pipeline_id,a.bucket_at,SUM(a.count) AS count FROM platform_event_analytics a JOIN platform_event_pipelines p ON p.id=a.pipeline_id WHERE p.group_id=? AND a.bucket_at>=? AND a.bucket_at<=? GROUP BY a.pipeline_id,a.bucket_at ORDER BY a.bucket_at LIMIT ?";
  const args = pipelineId
    ? [ctx.groupId, pipelineId, from, to, limitValue]
    : [ctx.groupId, from, to, limitValue];
  return {
    points: rows<{ pipeline_id: string; bucket_at: number; count: number }>(
      ctx.store.db,
      query,
      ...args,
    ).map((point) => ({
      pipelineId: point.pipeline_id,
      bucketAt: point.bucket_at,
      count: Number(point.count),
    })),
  };
}
function positiveTimestamp(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${label} is invalid`);
  }
  return value as number;
}

export async function tick(deps: PlatformDeps): Promise<void> {
  const now = Date.now();
  deps.store.db.prepare("DELETE FROM platform_event_events WHERE expires_at<=?")
    .run(now);
  deps.store.db.prepare(
    "DELETE FROM platform_event_dead_letters WHERE created_at<?",
  ).run(now - maxRetention);
}
export function removeGroup(store: Store, groupId: string): void {
  if (!uuid.test(groupId)) throw new Error("Group is invalid");
  const streams = rows<{ id: string }>(
    store.db,
    "SELECT id FROM platform_event_streams WHERE group_id=?",
    groupId,
  );
  store.db.exec("SAVEPOINT platform_event_group_cleanup");
  try {
    store.db.prepare("DELETE FROM platform_event_streams WHERE group_id=?").run(
      groupId,
    );
    store.db.prepare("DELETE FROM platform_event_pipelines WHERE group_id=?")
      .run(groupId);
    store.db.prepare(
      "DELETE FROM platform_group_members WHERE group_id=? AND resource_kind IN ('event-streams','event-subscribers','event-pipelines')",
    ).run(groupId);
    store.db.exec("RELEASE SAVEPOINT platform_event_group_cleanup");
  } catch (error) {
    store.db.exec(
      "ROLLBACK TO SAVEPOINT platform_event_group_cleanup; RELEASE SAVEPOINT platform_event_group_cleanup",
    );
    throw error;
  }
  for (const item of streams) {
    audit(store, "platform.stream.group_cleaned", item.id, { groupId });
  }
}
