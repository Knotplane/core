import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Changes } from "./changes.ts";
import { Groups } from "./groups.ts";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";
import type { Store } from "./store.ts";
import { execute as executeTemplates, install as installTemplates } from "./templates.ts";

type RecordValue = Record<string, unknown>;
type Row = Record<string, string | number | null>;

const namePattern = /^[a-z][a-z0-9-]{0,62}$/;
const messageBytes = 256 * 1024;
const maximumQueueMessages = 10_000;
const mailDeliveryLeaseMs = 30_000;
const activeTicks = new WeakSet<Store>();

function object(value: unknown, label = "input"): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} must be an object`);
  return value as RecordValue;
}
function text(value: unknown, label: string, maximum = 512): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum)
    throw new Error(`${label} is invalid`);
  return value;
}
function optionalText(
  value: unknown,
  label: string,
  maximum = 512,
): string | null {
  return value === undefined || value === null
    ? null
    : text(value, label, maximum);
}
function named(value: unknown, label = "name"): string {
  const result = text(value, label, 63);
  if (!namePattern.test(result))
    throw new Error(`${label} must be lowercase DNS-safe text`);
  return result;
}
function integer(
  value: unknown,
  label: string,
  minimum: number,
  maximum: number,
): number {
  if (
    !Number.isInteger(value) ||
    (value as number) < minimum ||
    (value as number) > maximum
  )
    throw new Error(`${label} is invalid`);
  return value as number;
}
function json(value: unknown, label: string, maximum = messageBytes): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined || Buffer.byteLength(encoded) > maximum)
    throw new Error(`${label} exceeds the size limit`);
  return encoded;
}
function parse(value: string): unknown {
  return JSON.parse(value) as unknown;
}
function now(): number {
  return Date.now();
}
function id(): string {
  return randomUUID();
}
function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function install(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS automation_queues (
      id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL,
      name TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE(group_id, name)
    );
    CREATE TABLE IF NOT EXISTS automation_messages (
      id TEXT PRIMARY KEY, queue_id TEXT NOT NULL REFERENCES automation_queues(id) ON DELETE CASCADE,
      body_json TEXT NOT NULL, dedupe_key TEXT, state TEXT NOT NULL CHECK(state IN ('ready','leased','dead','acked')),
      attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL, lease_until INTEGER, lease_token TEXT,
      last_error TEXT, created_at INTEGER NOT NULL, UNIQUE(queue_id, dedupe_key)
    );
    CREATE INDEX IF NOT EXISTS automation_messages_ready ON automation_messages(queue_id, state, available_at);
    CREATE TABLE IF NOT EXISTS automation_queue_consumer_policies (
      queue_id TEXT PRIMARY KEY REFERENCES automation_queues(id) ON DELETE CASCADE,
      min_concurrency INTEGER NOT NULL CHECK(min_concurrency BETWEEN 1 AND 100),
      max_concurrency INTEGER NOT NULL CHECK(max_concurrency BETWEEN 1 AND 100),
      target_backlog_per_consumer INTEGER NOT NULL CHECK(target_backlog_per_consumer BETWEEN 1 AND 10000),
      max_oldest_age_seconds INTEGER NOT NULL CHECK(max_oldest_age_seconds BETWEEN 1 AND 86400),
      cooldown_seconds INTEGER NOT NULL CHECK(cooldown_seconds BETWEEN 5 AND 3600),
      current_concurrency INTEGER NOT NULL CHECK(current_concurrency BETWEEN 1 AND 100),
      last_adjusted_at INTEGER NOT NULL,
      CHECK(min_concurrency <= max_concurrency)
    );
    CREATE TABLE IF NOT EXISTS automation_crons (
      id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL,
      name TEXT NOT NULL, queue_id TEXT REFERENCES automation_queues(id), expression TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'UTC', payload_json TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, overlap TEXT NOT NULL,
      last_slot INTEGER, created_at INTEGER NOT NULL, UNIQUE(group_id, name)
    );
    CREATE TABLE IF NOT EXISTS automation_cron_runs (
      id TEXT PRIMARY KEY, cron_id TEXT NOT NULL REFERENCES automation_crons(id) ON DELETE CASCADE,
      slot_at INTEGER NOT NULL, status TEXT NOT NULL, message_id TEXT, error TEXT, created_at INTEGER NOT NULL,
      UNIQUE(cron_id, slot_at)
    );
    CREATE TABLE IF NOT EXISTS automation_actors (
      id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL,
      name TEXT NOT NULL, actor_key TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
      state_json TEXT NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(group_id, name, actor_key)
    );
    CREATE TABLE IF NOT EXISTS automation_actor_alarms (
      id TEXT PRIMARY KEY, actor_id TEXT NOT NULL REFERENCES automation_actors(id) ON DELETE CASCADE,
      environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL,
      dedupe_key TEXT, payload_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('scheduled','leased','acked')),
      due_at INTEGER NOT NULL, lease_until INTEGER, lease_token TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(actor_id, dedupe_key)
    );
    CREATE INDEX IF NOT EXISTS automation_actor_alarms_due ON automation_actor_alarms(state, due_at);
    CREATE TABLE IF NOT EXISTS automation_workflows (
      id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL,
      name TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('running','waiting','completed','failed','cancelled')),
      input_json TEXT NOT NULL, state_json TEXT NOT NULL, wake_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
      error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS automation_workflows_wake ON automation_workflows(status, wake_at);
    CREATE TABLE IF NOT EXISTS automation_workflow_events (
      id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL REFERENCES automation_workflows(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, detail_json TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS automation_workflow_events_workflow ON automation_workflow_events(workflow_id, created_at);
    CREATE TABLE IF NOT EXISTS automation_mailboxes (
      id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL,
      name TEXT NOT NULL, allowed_from_json TEXT NOT NULL, encrypted_config TEXT, inbound_token_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL, UNIQUE(group_id, name)
    );
    CREATE TABLE IF NOT EXISTS automation_mail (
      id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL REFERENCES automation_mailboxes(id) ON DELETE CASCADE,
      idempotency_key TEXT, direction TEXT NOT NULL CHECK(direction IN ('outbound','inbound')),
      sender TEXT, recipient TEXT, subject TEXT, body_json TEXT NOT NULL, state TEXT NOT NULL,
      provider_id TEXT, delivery_token TEXT, delivery_started_at INTEGER, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(mailbox_id, idempotency_key)
    );
    CREATE TABLE IF NOT EXISTS automation_mail_events (
      id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL REFERENCES automation_mailboxes(id) ON DELETE CASCADE,
      mail_id TEXT NOT NULL REFERENCES automation_mail(id) ON DELETE CASCADE, event_key TEXT NOT NULL,
      kind TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(mailbox_id, event_key)
    );
    CREATE TABLE IF NOT EXISTS automation_mail_inbound_events (
      mailbox_id TEXT NOT NULL REFERENCES automation_mailboxes(id) ON DELETE CASCADE,
      event_key TEXT NOT NULL,
      mail_id TEXT NOT NULL REFERENCES automation_mail(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(mailbox_id, event_key)
    );
    CREATE TABLE IF NOT EXISTS automation_mail_suppressions (
      environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL,
      recipient_hash TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(environment_id, group_id, recipient_hash)
    );
  `);
  const columns = store.db
    .prepare("PRAGMA table_info(automation_messages)")
    .all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "lease_token"))
    store.db.exec(
      "ALTER TABLE automation_messages ADD COLUMN lease_token TEXT",
    );
  try {
    store.db.exec("ALTER TABLE automation_mail ADD COLUMN delivery_token TEXT");
  } catch {
    // Existing stores may already have this column.
  }
  try {
    store.db.exec(
      "ALTER TABLE automation_mail ADD COLUMN delivery_started_at INTEGER",
    );
  } catch {
    // Existing stores may already have this column.
  }
  try {
    store.db.exec("ALTER TABLE automation_crons ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC'");
  } catch {
    // Existing stores may already have this column.
  }
}

/** Removes only resources owned by one group. Shared resources are represented by grants elsewhere. */
export function removeGroup(store: Store, groupId: string): void {
  install(store);
  // Templates have their own module now. Installing their schema here keeps
  // cleanup safe for a Group that never used a template.
  installTemplates(store);
  store.db.exec("SAVEPOINT automation_group_delete");
  try {
    const queueIds = store.db
      .prepare("SELECT id FROM automation_queues WHERE group_id = ?")
      .all(groupId) as Array<{ id: string }>;
    const mailboxIds = store.db
      .prepare("SELECT id FROM automation_mailboxes WHERE group_id = ?")
      .all(groupId) as Array<{ id: string }>;
    for (const queue of queueIds)
      store.db
        .prepare("DELETE FROM automation_messages WHERE queue_id = ?")
        .run(queue.id);
    for (const mailbox of mailboxIds)
      store.db
        .prepare("DELETE FROM automation_mail WHERE mailbox_id = ?")
        .run(mailbox.id);
    store.db
      .prepare(
        "DELETE FROM automation_cron_runs WHERE cron_id IN (SELECT id FROM automation_crons WHERE group_id = ?)",
      )
      .run(groupId);
    store.db
      .prepare("DELETE FROM automation_crons WHERE group_id = ?")
      .run(groupId);
    store.db
      .prepare("DELETE FROM automation_queues WHERE group_id = ?")
      .run(groupId);
    store.db
      .prepare("DELETE FROM automation_actor_alarms WHERE group_id = ?")
      .run(groupId);
    store.db
      .prepare("DELETE FROM automation_actors WHERE group_id = ?")
      .run(groupId);
    store.db
      .prepare(
        "DELETE FROM automation_workflow_events WHERE workflow_id IN (SELECT id FROM automation_workflows WHERE group_id = ?)",
      )
      .run(groupId);
    store.db
      .prepare("DELETE FROM automation_workflows WHERE group_id = ?")
      .run(groupId);
    store.db
      .prepare("DELETE FROM automation_templates WHERE group_id = ?")
      .run(groupId);
    store.db
      .prepare("DELETE FROM automation_mailboxes WHERE group_id = ?")
      .run(groupId);
    store.db
      .prepare("DELETE FROM automation_mail_suppressions WHERE group_id = ?")
      .run(groupId);
    store.db.exec("RELEASE SAVEPOINT automation_group_delete");
  } catch (error) {
    store.db.exec(
      "ROLLBACK TO SAVEPOINT automation_group_delete; RELEASE SAVEPOINT automation_group_delete",
    );
    throw error;
  }
}

function contextEnvironment(context: PlatformContext): void {
  const environment = context.store.environment(context.environmentId);
  if (!environment || environment.projectId !== context.projectId)
    throw new Error("Environment not found");
  if (
    environment.closedAt ||
    (environment.expiresAt !== null && environment.expiresAt <= now())
  )
    throw new Error("Environment is unavailable");
}
function automationStore(context: PlatformContext): Store {
  contextEnvironment(context);
  install(context.store);
  return context.store;
}
/** Default Environment scope predates Groups. Explicit Groups are quota tracked. */
function trackOwned(
  context: PlatformContext,
  kind: "queue" | "cron" | "actor" | "workflow" | "template" | "mailbox",
  resourceId: string,
  insert: () => void,
): void {
  const store = automationStore(context);
  if (context.groupId === context.environmentId) {
    insert();
    return;
  }
  const groups = new Groups(store);
  const group = groups.get(context.groupId);
  if (!group || group.environmentId !== context.environmentId)
    throw new Error("Resource Group is unavailable");
  store.db.exec("SAVEPOINT automation_group_member");
  try {
    groups.assertCapacity(group.id, group);
    insert();
    groups.addMember(group.id, kind, resourceId, "owned");
    store.db.exec("RELEASE SAVEPOINT automation_group_member");
  } catch (error) {
    store.db.exec(
      "ROLLBACK TO SAVEPOINT automation_group_member; RELEASE SAVEPOINT automation_group_member",
    );
    throw error;
  }
}
function scoped(
  store: Store,
  table: string,
  context: PlatformContext,
  idValue: string,
): Row {
  const row = store.db
    .prepare(
      `SELECT * FROM ${table} WHERE id = ? AND environment_id = ? AND group_id = ?`,
    )
    .get(idValue, context.environmentId, context.groupId) as Row | undefined;
  if (!row) throw new Error("Automation resource was not found");
  return row;
}
function publicQueue(row: Row, store?: Store): RecordValue {
  const result: RecordValue = {
    id: String(row.id),
    name: String(row.name),
    paused: Number(row.paused) === 1,
    createdAt: Number(row.created_at),
  };
  if (store) {
    const evaluated = adjustConsumerPolicy(store, String(row.id));
    if (evaluated) {
      result.status = `待機 ${evaluated.metrics.ready}件 · 配信枠 ${evaluated.policy.currentConcurrency}`;
      result.ready = evaluated.metrics.ready;
      result.leased = evaluated.metrics.leased;
      result.currentConcurrency = evaluated.policy.currentConcurrency;
    }
  }
  return result;
}

type QueueMetrics = { ready: number; leased: number; oldestAgeMs: number | null };
type QueueConsumerPolicy = {
  minConcurrency: number; maxConcurrency: number; targetBacklogPerConsumer: number;
  maxOldestAgeSeconds: number; cooldownSeconds: number; currentConcurrency: number; lastAdjustedAt: number;
};

function queueMetrics(store: Store, queueId: string, stamp = now()): QueueMetrics {
  const row = store.db.prepare(`SELECT
    sum(CASE WHEN state = 'ready' AND available_at <= ? THEN 1 WHEN state = 'leased' AND lease_until <= ? THEN 1 ELSE 0 END) AS ready,
    sum(CASE WHEN state = 'leased' AND lease_until > ? THEN 1 ELSE 0 END) AS leased,
    min(CASE WHEN (state = 'ready' AND available_at <= ?) OR (state = 'leased' AND lease_until <= ?) THEN created_at END) AS oldest_at
    FROM automation_messages WHERE queue_id = ?`).get(stamp, stamp, stamp, stamp, stamp, queueId) as { ready: number | null; leased: number | null; oldest_at: number | null };
  return { ready: Number(row.ready ?? 0), leased: Number(row.leased ?? 0), oldestAgeMs: row.oldest_at === null ? null : Math.max(0, stamp - Number(row.oldest_at)) };
}

function policyFromRow(row: Row): QueueConsumerPolicy {
  return {
    minConcurrency: Number(row.min_concurrency), maxConcurrency: Number(row.max_concurrency), targetBacklogPerConsumer: Number(row.target_backlog_per_consumer),
    maxOldestAgeSeconds: Number(row.max_oldest_age_seconds), cooldownSeconds: Number(row.cooldown_seconds),
    currentConcurrency: Number(row.current_concurrency), lastAdjustedAt: Number(row.last_adjusted_at),
  };
}

function consumerPolicy(store: Store, queueId: string): QueueConsumerPolicy | null {
  const row = store.db.prepare("SELECT * FROM automation_queue_consumer_policies WHERE queue_id = ?").get(queueId) as Row | undefined;
  return row ? policyFromRow(row) : null;
}

function adjustConsumerPolicy(store: Store, queueId: string, stamp = now()): { policy: QueueConsumerPolicy; metrics: QueueMetrics } | null {
  const policy = consumerPolicy(store, queueId);
  if (!policy) return null;
  const metrics = queueMetrics(store, queueId, stamp);
  if (stamp - policy.lastAdjustedAt < policy.cooldownSeconds * 1000) return { policy, metrics };
  const backlogTarget = metrics.ready === 0 ? policy.minConcurrency : Math.ceil(metrics.ready / policy.targetBacklogPerConsumer);
  const aged = metrics.oldestAgeMs !== null && metrics.oldestAgeMs >= policy.maxOldestAgeSeconds * 1000;
  const target = Math.max(policy.minConcurrency, Math.min(policy.maxConcurrency, aged ? Math.max(backlogTarget, policy.maxConcurrency) : backlogTarget));
  const currentConcurrency = target > policy.currentConcurrency ? Math.min(target, policy.currentConcurrency + 1) : target < policy.currentConcurrency ? Math.max(target, policy.currentConcurrency - 1) : policy.currentConcurrency;
  if (currentConcurrency !== policy.currentConcurrency) {
    store.db.prepare("UPDATE automation_queue_consumer_policies SET current_concurrency = ?, last_adjusted_at = ? WHERE queue_id = ?").run(currentConcurrency, stamp, queueId);
    policy.currentConcurrency = currentConcurrency;
    policy.lastAdjustedAt = stamp;
  }
  return { policy, metrics };
}
function publicWorkflow(row: Row): RecordValue {
  return {
    id: String(row.id),
    name: String(row.name),
    status: String(row.status),
    state: parse(String(row.state_json)),
    wakeAt: row.wake_at === null ? null : Number(row.wake_at),
    attempts: Number(row.attempts),
    error: row.error ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function queueCreate(
  context: PlatformContext,
  input: RecordValue,
): RecordValue {
  const store = automationStore(context);
  const name = named(input.name);
  const queue = { id: id(), name, createdAt: now() };
  trackOwned(context, "queue", queue.id, () =>
    store.db
      .prepare(
        "INSERT INTO automation_queues(id, environment_id, group_id, name, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        queue.id,
        context.environmentId,
        context.groupId,
        name,
        queue.createdAt,
      ),
  );
  return { ...queue, paused: false };
}
function queueRow(context: PlatformContext, input: RecordValue): Row {
  return scoped(
    automationStore(context),
    "automation_queues",
    context,
    text(input.queueId, "queueId", 64),
  );
}
function send(context: PlatformContext, input: RecordValue): RecordValue {
  const store = automationStore(context);
  const queue = queueRow(context, input);
  if (Number(queue.paused)) throw new Error("Queue is paused");
  const body = json(input.body, "message");
  const key = optionalText(input.idempotencyKey, "idempotencyKey", 160);
  const count = store.db
    .prepare(
      "SELECT count(*) AS value FROM automation_messages WHERE queue_id = ? AND state != 'acked'",
    )
    .get(queue.id) as { value: number };
  if (count.value >= maximumQueueMessages)
    throw new Error("Queue message quota exceeded");
  if (key) {
    const replay = store.db
      .prepare(
        "SELECT id, state FROM automation_messages WHERE queue_id = ? AND dedupe_key = ?",
      )
      .get(queue.id, key) as Row | undefined;
    if (replay)
      return {
        id: String(replay.id),
        status: String(replay.state),
        replayed: true,
      };
  }
  const message = { id: id(), status: "ready", createdAt: now() };
  store.db
    .prepare(
      "INSERT INTO automation_messages(id, queue_id, body_json, dedupe_key, state, attempts, available_at, created_at) VALUES (?, ?, ?, ?, 'ready', 0, ?, ?)",
    )
    .run(message.id, queue.id, body, key, message.createdAt, message.createdAt);
  return message;
}

function configureConsumer(context: PlatformContext, input: RecordValue): RecordValue {
  if (!context.owner) throw new Error("Queue consumer policies require an owner session");
  const store = automationStore(context);
  const queue = queueRow(context, input);
  const minConcurrency = integer(input.minConcurrency, "minConcurrency", 1, 100);
  const maxConcurrency = integer(input.maxConcurrency, "maxConcurrency", 1, 100);
  if (minConcurrency > maxConcurrency) throw new Error("minConcurrency must not exceed maxConcurrency");
  const targetBacklogPerConsumer = integer(input.targetBacklogPerConsumer, "targetBacklogPerConsumer", 1, 10_000);
  const maxOldestAgeSeconds = integer(input.maxOldestAgeSeconds, "maxOldestAgeSeconds", 1, 86_400);
  const cooldownSeconds = integer(input.cooldownSeconds ?? 30, "cooldownSeconds", 5, 3_600);
  const stamp = now();
  store.db.prepare(`INSERT INTO automation_queue_consumer_policies(queue_id,min_concurrency,max_concurrency,target_backlog_per_consumer,max_oldest_age_seconds,cooldown_seconds,current_concurrency,last_adjusted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(queue_id) DO UPDATE SET min_concurrency=excluded.min_concurrency,max_concurrency=excluded.max_concurrency,target_backlog_per_consumer=excluded.target_backlog_per_consumer,max_oldest_age_seconds=excluded.max_oldest_age_seconds,cooldown_seconds=excluded.cooldown_seconds,current_concurrency=MIN(MAX(automation_queue_consumer_policies.current_concurrency,excluded.min_concurrency),excluded.max_concurrency),last_adjusted_at=excluded.last_adjusted_at`)
    .run(queue.id, minConcurrency, maxConcurrency, targetBacklogPerConsumer, maxOldestAgeSeconds, cooldownSeconds, minConcurrency, stamp);
  return queueConsumerStatus(context, { queueId: String(queue.id) });
}

function queueConsumerStatus(context: PlatformContext, input: RecordValue): RecordValue {
  const store = automationStore(context);
  const queue = queueRow(context, input);
  const evaluated = adjustConsumerPolicy(store, String(queue.id));
  if (!evaluated) return { queueId: String(queue.id), enabled: false, ...queueMetrics(store, String(queue.id)) };
  const { policy, metrics } = evaluated;
  return { queueId: String(queue.id), enabled: true, ...metrics, ...policy, availableDeliverySlots: Math.max(0, policy.currentConcurrency - metrics.leased) };
}

function removeConsumer(context: PlatformContext, input: RecordValue): RecordValue {
  if (!context.owner) throw new Error("Queue consumer policies require an owner session");
  const store = automationStore(context);
  const queue = queueRow(context, input);
  store.db.prepare("DELETE FROM automation_queue_consumer_policies WHERE queue_id = ?").run(queue.id);
  return { queueId: String(queue.id), removed: true };
}

function receive(context: PlatformContext, input: RecordValue): RecordValue[] {
  const store = automationStore(context);
  const queue = queueRow(context, input);
  if (Number(queue.paused)) return [];
  const requestedLimit = integer(input.limit ?? 1, "limit", 1, 100);
  const visibility = integer(
    input.visibilitySeconds ?? 30,
    "visibilitySeconds",
    1,
    3600,
  );
  const stamp = now();
  const evaluated = adjustConsumerPolicy(store, String(queue.id), stamp);
  // A configured consumer policy is an explicit, queue-wide lease ceiling.
  // It prevents a fast polling consumer from taking more work than the
  // adaptive delivery budget while allowing independent consumers to share it.
  const limit = evaluated
    ? Math.min(requestedLimit, Math.max(0, evaluated.policy.currentConcurrency - evaluated.metrics.leased))
    : requestedLimit;
  if (limit === 0) return [];
  const rows = store.db
    .prepare(
      "SELECT id, body_json, attempts FROM automation_messages WHERE queue_id = ? AND ((state = 'ready' AND available_at <= ?) OR (state = 'leased' AND lease_until <= ?)) ORDER BY created_at LIMIT ?",
    )
    .all(queue.id, stamp, stamp, limit) as Row[];
  return rows.map((row) => {
    const leaseUntil = stamp + visibility * 1000;
    const leaseToken = randomUUID();
    store.db
      .prepare(
        "UPDATE automation_messages SET state = 'leased', lease_until = ?, lease_token = ?, attempts = attempts + 1 WHERE id = ?",
      )
      .run(leaseUntil, leaseToken, row.id);
    return {
      id: String(row.id),
      body: parse(String(row.body_json)),
      attempt: Number(row.attempts) + 1,
      leaseUntil,
      leaseToken,
    };
  });
}
function messageAct(
  context: PlatformContext,
  input: RecordValue,
  action: "ack" | "nack",
): RecordValue {
  const store = automationStore(context);
  const queue = queueRow(context, input);
  const messageId = text(input.messageId, "messageId", 64);
  const leaseToken = text(input.leaseToken, "leaseToken", 128);
  const row = store.db
    .prepare(
      "SELECT id, attempts FROM automation_messages WHERE id = ? AND queue_id = ? AND state = 'leased' AND lease_token = ?",
    )
    .get(messageId, queue.id, leaseToken) as Row | undefined;
  if (!row) throw new Error("Message is not leased by this queue");
  if (action === "ack") {
    store.db
      .prepare(
        "UPDATE automation_messages SET state = 'acked', lease_until = NULL, lease_token = NULL WHERE id = ?",
      )
      .run(messageId);
    return { id: messageId, status: "acked" };
  }
  const retry = Number(row.attempts) < 5;
  const delay = Math.min(
    60_000,
    1_000 * 2 ** Math.max(0, Number(row.attempts) - 1),
  );
  store.db
    .prepare(
      "UPDATE automation_messages SET state = ?, lease_until = NULL, lease_token = NULL, available_at = ?, last_error = ? WHERE id = ?",
    )
    .run(
      retry ? "ready" : "dead",
      retry ? now() + delay : now(),
      optionalText(input.error, "error", 300),
      messageId,
    );
  return {
    id: messageId,
    status: retry ? "ready" : "dead",
    retryAt: retry ? now() + delay : null,
  };
}

type CronField = { any: boolean; matches: (value: number) => boolean };

function cronField(source: string, minimum: number, maximum: number, label: string): CronField {
  const allowed = new Set<number>();
  const pieces = source.split(",");
  if (!pieces.length || pieces.some((piece) => !piece))
    throw new Error(`${label} cron field is invalid`);
  for (const piece of pieces) {
    const matched = piece.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!matched) throw new Error(`${label} cron field is invalid`);
    const [, base, stepText] = matched;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1 || step > maximum - minimum + 1)
      throw new Error(`${label} cron field is invalid`);
    let first = minimum;
    let last = maximum;
    if (base !== "*") {
      const range = base!.split("-").map(Number);
      first = range[0]!;
      last = range.length === 2 ? range[1]! : first;
      if (first < minimum || last > maximum || first > last)
        throw new Error(`${label} cron field is invalid`);
    }
    for (let value = first; value <= last; value += step) allowed.add(value);
  }
  return {
    any: allowed.size === maximum - minimum + 1,
    matches: (value) => allowed.has(value),
  };
}

type CronSchedule = {
  minute: CronField;
  hour: CronField;
  day: CronField;
  month: CronField;
  weekDay: CronField;
};

function cronSchedule(expression: string): CronSchedule {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("cron expression must contain five fields");
  return {
    minute: cronField(fields[0]!, 0, 59, "minute"),
    hour: cronField(fields[1]!, 0, 23, "hour"),
    day: cronField(fields[2]!, 1, 31, "day"),
    month: cronField(fields[3]!, 1, 12, "month"),
    weekDay: cronField(fields[4]!, 0, 6, "weekday"),
  };
}

function cronTimezone(value: unknown): string {
  const timezone = value === undefined ? "UTC" : text(value, "timezone", 64);
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
  } catch {
    throw new Error("timezone is invalid");
  }
  return timezone;
}

function cronParts(stamp: number, timezone: string): Record<string, number> {
  const values = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(stamp));
  const item = (name: string): string => values.find((part) => part.type === name)?.value ?? "";
  const weekdays: Record<string, number> = {
    Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
  };
  return {
    minute: Number(item("minute")), hour: Number(item("hour")), day: Number(item("day")),
    month: Number(item("month")), weekDay: weekdays[item("weekday")]!,
  };
}

function cronMatches(expression: string, timezone: string, stamp: number): boolean {
  const schedule = cronSchedule(expression);
  const parts = cronParts(stamp, timezone);
  if (!schedule.minute.matches(parts.minute) || !schedule.hour.matches(parts.hour) || !schedule.month.matches(parts.month))
    return false;
  const day = schedule.day.matches(parts.day);
  const weekDay = schedule.weekDay.matches(parts.weekDay);
  return schedule.day.any || schedule.weekDay.any ? day && weekDay : day || weekDay;
}

function cronCreate(context: PlatformContext, input: RecordValue): RecordValue {
  const store = automationStore(context);
  const name = named(input.name);
  const queue = queueRow(context, { queueId: input.queueId });
  const expression = text(input.expression, "expression", 64);
  cronSchedule(expression);
  const timezone = cronTimezone(input.timezone);
  const row = { id: id(), name, expression, timezone, createdAt: now() };
  trackOwned(context, "cron", row.id, () =>
    store.db
      .prepare(
        "INSERT INTO automation_crons(id, environment_id, group_id, name, queue_id, expression, timezone, payload_json, enabled, overlap, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'skip', ?)",
      )
      .run(
        row.id,
        context.environmentId,
        context.groupId,
        name,
        queue.id,
        expression,
        timezone,
        json(input.body ?? {}, "body"),
        row.createdAt,
      ),
  );
  return { ...row, queueId: String(queue.id), enabled: true };
}
function cronRun(context: PlatformContext, input: RecordValue): RecordValue {
  const store = automationStore(context);
  const cron = scoped(
    store,
    "automation_crons",
    context,
    text(input.cronId, "cronId", 64),
  );
  const run = enqueueCron(store, cron);
  return {
    id: String(run.id),
    status: String(run.status),
    messageId: run.message_id ?? null,
  };
}
function enqueueCron(store: Store, cron: Row, slot = Math.floor(now() / 60_000) * 60_000): Row {
  const present = store.db
    .prepare(
      "SELECT * FROM automation_cron_runs WHERE cron_id = ? AND slot_at = ?",
    )
    .get(cron.id, slot) as Row | undefined;
  if (present) return present;
  const messageId = id();
  const run = { id: id(), status: "queued" };
  store.db.exec("SAVEPOINT automation_cron");
  try {
    store.db
      .prepare(
        "INSERT INTO automation_messages(id, queue_id, body_json, state, attempts, available_at, created_at) VALUES (?, ?, ?, 'ready', 0, ?, ?)",
      )
      .run(messageId, cron.queue_id, cron.payload_json, now(), now());
    store.db
      .prepare(
        "INSERT INTO automation_cron_runs(id, cron_id, slot_at, status, message_id, created_at) VALUES (?, ?, ?, 'queued', ?, ?)",
      )
      .run(run.id, cron.id, slot, messageId, now());
    store.db
      .prepare("UPDATE automation_crons SET last_slot = ? WHERE id = ?")
      .run(slot, cron.id);
    store.db.exec("RELEASE SAVEPOINT automation_cron");
    return { ...run, message_id: messageId };
  } catch (error) {
    store.db.exec(
      "ROLLBACK TO SAVEPOINT automation_cron; RELEASE SAVEPOINT automation_cron",
    );
    throw error;
  }
}

function actorCall(context: PlatformContext, input: RecordValue): RecordValue {
  const store = automationStore(context);
  const name = named(input.name);
  const key = text(input.key, "key", 128);
  const state = input.state === undefined ? {} : object(input.state, "state");
  const expected =
    input.revision === undefined
      ? null
      : integer(input.revision, "revision", 0, 1_000_000);
  const existing = store.db
    .prepare(
      "SELECT * FROM automation_actors WHERE environment_id = ? AND group_id = ? AND name = ? AND actor_key = ?",
    )
    .get(context.environmentId, context.groupId, name, key) as Row | undefined;
  if (existing) {
    if (expected !== null && Number(existing.revision) !== expected)
      throw new Error("Actor revision conflict");
    const revision = Number(existing.revision) + 1;
    store.db
      .prepare(
        "UPDATE automation_actors SET state_json = ?, revision = ?, updated_at = ? WHERE id = ?",
      )
      .run(json(state, "state"), revision, now(), existing.id);
    return { id: String(existing.id), name, key, revision, state };
  }
  if (expected !== null && expected !== 0)
    throw new Error("Actor revision conflict");
  const row = { id: id(), name, key, revision: 1, state };
  trackOwned(context, "actor", row.id, () =>
    store.db
      .prepare(
        "INSERT INTO automation_actors(id, environment_id, group_id, name, actor_key, revision, state_json, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
      )
      .run(
        row.id,
        context.environmentId,
        context.groupId,
        name,
        key,
        json(state, "state"),
        now(),
      ),
  );
  return row;
}

function actorAlarmRow(context: PlatformContext, input: RecordValue): Row {
  const store = automationStore(context);
  return scoped(store, "automation_actors", context, text(input.actorId, "actorId", 64));
}

function actorAlarmSchedule(context: PlatformContext, input: RecordValue): RecordValue {
  const store = automationStore(context);
  const actor = actorAlarmRow(context, input);
  const dueAt = input.dueAt === undefined
    ? now() + integer(input.delaySeconds, "delaySeconds", 1, 31 * 86_400) * 1000
    : integer(input.dueAt, "dueAt", now(), now() + 365 * 86_400_000);
  const dedupeKey = optionalText(input.idempotencyKey, "idempotencyKey", 160);
  if (dedupeKey) {
    const replay = store.db
      .prepare("SELECT * FROM automation_actor_alarms WHERE actor_id = ? AND dedupe_key = ?")
      .get(actor.id, dedupeKey) as Row | undefined;
    if (replay) return publicActorAlarm(replay);
  }
  const item = { id: id(), actorId: String(actor.id), dueAt, state: "scheduled", createdAt: now() };
  store.db
    .prepare(
      "INSERT INTO automation_actor_alarms(id, actor_id, environment_id, group_id, dedupe_key, payload_json, state, due_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?)",
    )
    .run(
      item.id, actor.id, context.environmentId, context.groupId, dedupeKey,
      json(input.payload ?? {}, "payload"), dueAt, item.createdAt, item.createdAt,
    );
  return item;
}

function publicActorAlarm(row: Row): RecordValue {
  return {
    id: String(row.id), actorId: String(row.actor_id), state: String(row.state),
    dueAt: Number(row.due_at), createdAt: Number(row.created_at),
  };
}

function actorReceiveAlarms(context: PlatformContext, input: RecordValue): RecordValue[] {
  const store = automationStore(context);
  const actor = actorAlarmRow(context, input);
  const limit = integer(input.limit ?? 1, "limit", 1, 100);
  const visibility = integer(input.visibilitySeconds ?? 30, "visibilitySeconds", 1, 3600);
  const stamp = now();
  const rows = store.db
    .prepare(
      "SELECT * FROM automation_actor_alarms WHERE actor_id = ? AND state = 'scheduled' AND due_at <= ? ORDER BY due_at LIMIT ?",
    )
    .all(actor.id, stamp, limit) as Row[];
  return rows.flatMap((row) => {
    const leaseToken = id();
    const leaseUntil = stamp + visibility * 1000;
    const claimed = store.db
      .prepare(
        "UPDATE automation_actor_alarms SET state = 'leased', lease_token = ?, lease_until = ?, updated_at = ? WHERE id = ? AND state = 'scheduled' AND due_at <= ?",
      )
      .run(leaseToken, leaseUntil, stamp, row.id, stamp);
    if (claimed.changes !== 1) return [];
    return [{ ...publicActorAlarm({ ...row, state: "leased", lease_token: leaseToken, lease_until: leaseUntil }), payload: parse(String(row.payload_json)), leaseToken, leaseUntil }];
  });
}

function actorAckAlarm(context: PlatformContext, input: RecordValue): RecordValue {
  const store = automationStore(context);
  const actor = actorAlarmRow(context, input);
  const alarmId = text(input.alarmId, "alarmId", 64);
  const leaseToken = text(input.leaseToken, "leaseToken", 128);
  const result = store.db
    .prepare(
      "UPDATE automation_actor_alarms SET state = 'acked', lease_token = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND actor_id = ? AND state = 'leased' AND lease_token = ?",
    )
    .run(now(), alarmId, actor.id, leaseToken);
  if (result.changes !== 1) throw new Error("Actor alarm is not leased by this actor");
  return { id: alarmId, state: "acked" };
}

function workflowEvent(store: Store, workflowId: string, kind: string, detail: unknown = {}): void {
  store.db
    .prepare(
      "INSERT INTO automation_workflow_events(id, workflow_id, kind, detail_json, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(id(), workflowId, kind, json(detail, "workflow event", 16 * 1024), now());
}

function workflowStart(
  context: PlatformContext,
  input: RecordValue,
): RecordValue {
  const store = automationStore(context);
  const steps = input.steps === undefined ? [] : workflowSteps(input.steps);
  const row = {
    id: id(),
    name: named(input.name),
    status: "running",
    state: {
      ...(input.state === undefined ? {} : object(input.state, "state")),
      steps,
      index: 0,
    },
    createdAt: now(),
  };
  trackOwned(context, "workflow", row.id, () =>
    {
      store.db
        .prepare(
          "INSERT INTO automation_workflows(id, environment_id, group_id, name, status, input_json, state_json, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'running', ?, ?, 0, ?, ?)",
        )
        .run(
          row.id,
          context.environmentId,
          context.groupId,
          row.name,
          json(input.input ?? {}, "input"),
          json(row.state, "state"),
          row.createdAt,
          row.createdAt,
        );
      workflowEvent(store, row.id, "started", { index: 0 });
    },
  );
  return row;
}

type WorkflowStep =
  | { kind: "queue"; queueId: string; body: unknown }
  | { kind: "sleep"; seconds: number }
  | { kind: "complete" };

function workflowSteps(value: unknown): WorkflowStep[] {
  if (!Array.isArray(value) || value.length > 100)
    throw new Error("steps must contain from 0 to 100 steps");
  return value.map((item) => {
    const step = object(item, "workflow step");
    if (step.kind === "queue")
      return {
        kind: "queue",
        queueId: text(step.queueId, "queueId", 64),
        body: step.body ?? {},
      };
    if (step.kind === "sleep")
      return {
        kind: "sleep",
        seconds: integer(step.seconds, "seconds", 1, 86_400),
      };
    if (step.kind === "complete") return { kind: "complete" };
    throw new Error("Workflow step is unsupported");
  });
}

async function advanceWorkflow(deps: PlatformDeps, row: Row): Promise<void> {
  if (String(row.status) !== "running") return;
  const state = object(parse(String(row.state_json)), "workflow state");
  const steps = workflowSteps(state.steps ?? []);
  const index = integer(state.index ?? 0, "workflow index", 0, steps.length);
  if (index === steps.length) {
    deps.store.db
      .prepare(
        "UPDATE automation_workflows SET status = 'completed', updated_at = ? WHERE id = ?",
      )
      .run(now(), row.id);
    workflowEvent(deps.store, String(row.id), "completed", { index });
    return;
  }
  const step = steps[index]!;
  try {
    if (step.kind === "queue") {
      const environment = deps.store.environment(String(row.environment_id));
      if (
        !environment ||
        environment.closedAt ||
        (environment.expiresAt !== null && environment.expiresAt <= now())
      )
        throw new Error("Workflow environment is unavailable");
      const context: PlatformContext = {
        ...deps,
        environmentId: environment.id,
        projectId: environment.projectId,
        groupId: String(row.group_id),
        owner: false,
      };
      send(context, {
        queueId: step.queueId,
        body: step.body,
        idempotencyKey: `workflow:${row.id}:${index}`,
      });
      const next = { ...state, index: index + 1 };
      deps.store.db
        .prepare(
          "UPDATE automation_workflows SET state_json = ?, attempts = 0, updated_at = ? WHERE id = ?",
        )
        .run(json(next, "state"), now(), row.id);
      workflowEvent(deps.store, String(row.id), "queue_enqueued", { index, queueId: step.queueId });
      return;
    }
    if (step.kind === "sleep") {
      const next = { ...state, index: index + 1 };
      deps.store.db
        .prepare(
          "UPDATE automation_workflows SET status = 'waiting', state_json = ?, wake_at = ?, attempts = 0, updated_at = ? WHERE id = ?",
        )
        .run(json(next, "state"), now() + step.seconds * 1000, now(), row.id);
      workflowEvent(deps.store, String(row.id), "sleeping", { index, seconds: step.seconds });
      return;
    }
    deps.store.db
      .prepare(
        "UPDATE automation_workflows SET status = 'completed', state_json = ?, updated_at = ? WHERE id = ?",
      )
      .run(json({ ...state, index: index + 1 }, "state"), now(), row.id);
    workflowEvent(deps.store, String(row.id), "completed", { index: index + 1 });
  } catch (error) {
    const attempts = Number(row.attempts) + 1;
    const failed = attempts >= 3;
    deps.store.db
      .prepare(
        "UPDATE automation_workflows SET status = ?, attempts = ?, wake_at = ?, error = ?, updated_at = ? WHERE id = ?",
      )
      .run(
        failed ? "failed" : "waiting",
        attempts,
        failed ? null : now() + 1_000 * 2 ** (attempts - 1),
        error instanceof Error
          ? error.message.slice(0, 300)
          : "Workflow step failed",
        now(),
        row.id,
      );
    workflowEvent(deps.store, String(row.id), failed ? "failed" : "retrying", {
      index,
      attempts,
      error: error instanceof Error ? error.message.slice(0, 300) : "Workflow step failed",
    });
  }
}
function workflowAct(
  context: PlatformContext,
  input: RecordValue,
  action: string,
): RecordValue {
  const store = automationStore(context);
  const row = scoped(
    store,
    "automation_workflows",
    context,
    text(input.workflowId, "workflowId", 64),
  );
  if (["completed", "failed", "cancelled"].includes(String(row.status)))
    throw new Error("Workflow is terminal");
  const status =
    action === "cancel"
      ? "cancelled"
      : action === "complete"
        ? "completed"
        : action === "wait"
          ? "waiting"
          : "running";
  const wake =
    action === "wait"
      ? now() +
        integer(input.delaySeconds ?? 1, "delaySeconds", 1, 86_400) * 1000
      : null;
  const state =
    input.state === undefined
      ? parse(String(row.state_json))
      : object(input.state, "state");
  store.db
    .prepare(
      "UPDATE automation_workflows SET status = ?, state_json = ?, wake_at = ?, updated_at = ? WHERE id = ?",
    )
    .run(status, json(state, "state"), wake, now(), row.id);
  workflowEvent(store, String(row.id), `operator_${action}`, { status, wakeAt: wake });
  return {
    ...publicWorkflow({
      ...row,
      status,
      state_json: json(state, "state"),
      wake_at: wake,
      updated_at: now(),
    }),
    action,
  };
}

function mailEndpoint(): string | null {
  const value = process.env.KNOTPLANE_MAIL_PROVIDER_URL;
  if (!value) return null;
  const url = new URL(value);
  if (url.protocol !== "https:")
    throw new Error("KNOTPLANE_MAIL_PROVIDER_URL must use HTTPS");
  return url.toString();
}
function mailboxCreate(
  context: PlatformContext,
  input: RecordValue,
): RecordValue {
  const store = automationStore(context);
  const name = named(input.name);
  const senders = Array.isArray(input.allowedFrom)
    ? input.allowedFrom.map((x) => text(x, "allowedFrom", 254))
    : [];
  if (!senders.length)
    throw new Error("At least one allowed sender is required");
  const token = text(input.inboundToken, "inboundToken", 256);
  const endpoint = mailEndpoint();
  const row = { id: id(), name, createdAt: now() };
  trackOwned(context, "mailbox", row.id, () =>
    store.db
      .prepare(
        "INSERT INTO automation_mailboxes(id, environment_id, group_id, name, allowed_from_json, encrypted_config, inbound_token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        row.id,
        context.environmentId,
        context.groupId,
        name,
        json(senders, "allowedFrom"),
        endpoint ? store.vault.encrypt({ endpoint }) : null,
        hash(token),
        row.createdAt,
      ),
  );
  return { ...row, enabled: Boolean(endpoint), allowedFrom: senders };
}
function mailSend(context: PlatformContext, input: RecordValue): RecordValue {
  const store = automationStore(context);
  const mailbox = scoped(
    store,
    "automation_mailboxes",
    context,
    text(input.mailboxId, "mailboxId", 64),
  );
  const sender = text(input.from, "from", 254);
  const allowed = parse(String(mailbox.allowed_from_json)) as string[];
  if (!allowed.includes(sender)) throw new Error("Sender is not allowed");
  const recipient = text(input.to, "to", 254);
  const suppression = store.db
    .prepare(
      "SELECT reason FROM automation_mail_suppressions WHERE environment_id = ? AND group_id = ? AND recipient_hash = ?",
    )
    .get(context.environmentId, context.groupId, hash(recipient)) as Row | undefined;
  if (suppression) throw new Error("Recipient is suppressed after a provider event");
  const key = optionalText(input.idempotencyKey, "idempotencyKey", 160);
  if (key) {
    const replay = store.db
      .prepare(
        "SELECT * FROM automation_mail WHERE mailbox_id = ? AND idempotency_key = ?",
      )
      .get(mailbox.id, key) as Row | undefined;
    if (replay) return publicMail(replay);
  }
  const item = {
    id: id(),
    state: mailbox.encrypted_config ? "accepted" : "disabled",
    createdAt: now(),
  };
  store.db
    .prepare(
      "INSERT INTO automation_mail(id, mailbox_id, idempotency_key, direction, sender, recipient, subject, body_json, state, created_at, updated_at) VALUES (?, ?, ?, 'outbound', ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      item.id,
      mailbox.id,
      key,
      sender,
      recipient,
      optionalText(input.subject, "subject", 998),
      json(input.body ?? {}, "body"),
      item.state,
      item.createdAt,
      item.createdAt,
    );
  return item;
}
function publicMail(row: Row): RecordValue {
  return {
    id: String(row.id),
    direction: String(row.direction),
    state: String(row.state),
    recipient: row.recipient ?? null,
    subject: row.subject ?? null,
    error: row.error ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}
function mailInbound(
  context: PlatformContext,
  input: RecordValue,
  verifiedProvider = false,
): RecordValue {
  const store = automationStore(context);
  const mailbox = scoped(
    store,
    "automation_mailboxes",
    context,
    text(input.mailboxId, "mailboxId", 64),
  );
  if (!verifiedProvider) {
    const token = text(input.token, "token", 256);
    const expected = Buffer.from(String(mailbox.inbound_token_hash));
    const actual = Buffer.from(hash(token));
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
      throw new Error("Mailbox token is invalid");
  }
  const item = { id: id(), state: "received", createdAt: now() };
  store.db
    .prepare(
      "INSERT INTO automation_mail(id, mailbox_id, direction, sender, recipient, subject, body_json, state, created_at, updated_at) VALUES (?, ?, 'inbound', ?, ?, ?, ?, 'received', ?, ?)",
    )
    .run(
      item.id,
      mailbox.id,
      optionalText(input.from, "from", 254),
      optionalText(input.to, "to", 254),
      optionalText(input.subject, "subject", 998),
      json(input.body ?? {}, "body"),
      item.createdAt,
      item.createdAt,
    );
  if (input.queueId !== undefined)
    send(context, {
      queueId: input.queueId,
      body: { mailId: item.id, direction: "inbound" },
      idempotencyKey: `mail:${item.id}`,
    });
  return item;
}
function mailRetry(context: PlatformContext, input: RecordValue): RecordValue {
  const store = automationStore(context);
  const item = store.db
    .prepare(
      "SELECT m.* FROM automation_mail m JOIN automation_mailboxes b ON b.id = m.mailbox_id WHERE m.id = ? AND b.environment_id = ? AND b.group_id = ? AND m.direction = 'outbound'",
    )
    .get(
      text(input.mailId, "mailId", 64),
      context.environmentId,
      context.groupId,
    ) as Row | undefined;
  if (!item || !["failed", "disabled"].includes(String(item.state)))
    throw new Error("Mail is not recoverable");
  if (!mailEndpoint()) throw new Error("Mail provider is not configured");
  store.db
    .prepare(
      "UPDATE automation_mail SET state = 'accepted', error = NULL, updated_at = ? WHERE id = ?",
    )
    .run(now(), item.id);
  return { id: String(item.id), state: "accepted" };
}

function mailEventSecret(): string {
  const secret = process.env.KNOTPLANE_MAIL_EVENT_SIGNING_KEY;
  if (!secret || secret.length < 32)
    throw new Error("KNOTPLANE_MAIL_EVENT_SIGNING_KEY must contain at least 32 characters");
  return secret;
}

function eventSignature(secret: string, eventKey: string, mailId: string, kind: string): string {
  return createHmac("sha256", secret).update(`${eventKey}.${mailId}.${kind}`).digest("hex");
}

function webhookSignature(secret: string, rawBody: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

function verifyWebhookSignature(
  setting: "KNOTPLANE_MAIL_PROVIDER_WEBHOOK_SIGNING_KEY" | "KNOTPLANE_MAIL_INBOUND_SIGNING_KEY",
  rawBody: string,
  signature: unknown,
): void {
  const secret = process.env[setting];
  if (!secret || secret.length < 32)
    throw new Error(`${setting} must contain at least 32 characters`);
  if (typeof signature !== "string" || !/^[0-9a-f]{64}$/i.test(signature))
    throw new Error("Mail webhook signature is invalid");
  const expected = Buffer.from(webhookSignature(secret, rawBody));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
    throw new Error("Mail webhook signature is invalid");
}

function webhookContext(store: Store, environmentId: string, groupId: string): PlatformContext {
  const environment = store.environment(environmentId);
  if (!environment || environment.closedAt || (environment.expiresAt !== null && environment.expiresAt <= now()))
    throw new Error("Mailbox environment is unavailable");
  return {
    store,
    agent: {} as PlatformContext["agent"],
    backups: {} as PlatformContext["backups"],
    changes: {} as PlatformContext["changes"],
    environmentId,
    projectId: environment.projectId,
    groupId,
    owner: false,
  };
}

/**
 * Entry point for the public delivery callback. Its adapter must pass the
 * exact JSON body and x-knotplane-signature header without reserialising it.
 */
export function receiveProviderWebhook(store: Store, rawBody: string, signature: unknown): RecordValue {
  if (Buffer.byteLength(rawBody, "utf8") > messageBytes)
    throw new Error("Mail webhook exceeds the size limit");
  verifyWebhookSignature("KNOTPLANE_MAIL_PROVIDER_WEBHOOK_SIGNING_KEY", rawBody, signature);
  let input: RecordValue;
  try { input = object(JSON.parse(rawBody), "Mail webhook"); }
  catch { throw new Error("Mail webhook body is invalid"); }
  const mailId = text(input.mailId, "mailId", 64);
  const row = store.db.prepare(
    "SELECT b.environment_id, b.group_id FROM automation_mail m JOIN automation_mailboxes b ON b.id = m.mailbox_id WHERE m.id = ? AND m.direction = 'outbound'",
  ).get(mailId) as Row | undefined;
  if (!row) throw new Error("Outbound mail was not found");
  const eventId = text(input.eventId, "eventId", 160);
  const kind = text(input.kind, "kind", 32);
  return mailProviderEvent(
    webhookContext(store, String(row.environment_id), String(row.group_id)),
    { ...input, signature: eventSignature(mailEventSecret(), eventId, mailId, kind) },
  );
}

/** Receives signed inbound metadata and preserves the ordinary queue checks. */
export function receiveInboundWebhook(store: Store, rawBody: string, signature: unknown): RecordValue {
  if (Buffer.byteLength(rawBody, "utf8") > messageBytes)
    throw new Error("Mail webhook exceeds the size limit");
  verifyWebhookSignature("KNOTPLANE_MAIL_INBOUND_SIGNING_KEY", rawBody, signature);
  let input: RecordValue;
  try { input = object(JSON.parse(rawBody), "Mail webhook"); }
  catch { throw new Error("Mail webhook body is invalid"); }
  const mailboxId = text(input.mailboxId, "mailboxId", 64);
  const eventId = text(input.eventId, "eventId", 160);
  const row = store.db.prepare(
    "SELECT environment_id, group_id FROM automation_mailboxes WHERE id = ?",
  ).get(mailboxId) as Row | undefined;
  if (!row) throw new Error("Mailbox is unavailable");
  const replay = store.db.prepare(
    "SELECT m.id, m.state FROM automation_mail_inbound_events e JOIN automation_mail m ON m.id = e.mail_id WHERE e.mailbox_id = ? AND e.event_key = ?",
  ).get(mailboxId, eventId) as Row | undefined;
  if (replay) return { id: String(replay.id), state: String(replay.state), replayed: true };
  store.db.exec("SAVEPOINT automation_mail_inbound_webhook");
  try {
    const result = mailInbound(
      webhookContext(store, String(row.environment_id), String(row.group_id)),
      { ...input, mailboxId },
      true,
    );
    store.db.prepare(
      "INSERT INTO automation_mail_inbound_events(mailbox_id, event_key, mail_id, created_at) VALUES (?, ?, ?, ?)",
    ).run(mailboxId, eventId, String(result.id), now());
    store.db.exec("RELEASE SAVEPOINT automation_mail_inbound_webhook");
    return result;
  } catch (error) {
    store.db.exec("ROLLBACK TO SAVEPOINT automation_mail_inbound_webhook; RELEASE SAVEPOINT automation_mail_inbound_webhook");
    throw error;
  }
}

function mailProviderEvent(context: PlatformContext, input: RecordValue): RecordValue {
  const store = automationStore(context);
  const eventKey = text(input.eventId, "eventId", 160);
  const mailId = text(input.mailId, "mailId", 64);
  const kind = text(input.kind, "kind", 32);
  if (!["delivered", "bounced", "complained"].includes(kind))
    throw new Error("Mail provider event kind is invalid");
  const signature = text(input.signature, "signature", 128);
  const expected = Buffer.from(eventSignature(mailEventSecret(), eventKey, mailId, kind));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
    throw new Error("Mail provider event signature is invalid");
  const item = store.db
    .prepare(
      "SELECT m.*, b.id AS mailbox_id FROM automation_mail m JOIN automation_mailboxes b ON b.id = m.mailbox_id WHERE m.id = ? AND b.environment_id = ? AND b.group_id = ? AND m.direction = 'outbound'",
    )
    .get(mailId, context.environmentId, context.groupId) as Row | undefined;
  if (!item) throw new Error("Outbound mail was not found");
  const replay = store.db
    .prepare("SELECT kind FROM automation_mail_events WHERE mailbox_id = ? AND event_key = ?")
    .get(item.mailbox_id, eventKey) as Row | undefined;
  if (replay) return { id: mailId, state: String(item.state), event: String(replay.kind), replayed: true };
  if (["cancelled", "failed", "disabled", "restored"].includes(String(item.state)))
    throw new Error("Mail cannot accept a provider event in its current state");
  const stamp = now();
  const state = kind === "delivered" ? "delivered" : kind === "bounced" ? "bounced" : "complained";
  store.db.exec("SAVEPOINT automation_mail_event");
  try {
    store.db
      .prepare(
        "INSERT INTO automation_mail_events(id, mailbox_id, mail_id, event_key, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id(), item.mailbox_id, item.id, eventKey, kind, stamp);
    store.db
      .prepare("UPDATE automation_mail SET state = ?, error = NULL, updated_at = ? WHERE id = ?")
      .run(state, stamp, item.id);
    if (kind !== "delivered") {
      store.db
        .prepare(
          "INSERT INTO automation_mail_suppressions(environment_id, group_id, recipient_hash, reason, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(environment_id, group_id, recipient_hash) DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at",
        )
        .run(context.environmentId, context.groupId, hash(String(item.recipient)), kind, stamp);
    }
    store.db.exec("RELEASE SAVEPOINT automation_mail_event");
  } catch (error) {
    store.db.exec("ROLLBACK TO SAVEPOINT automation_mail_event; RELEASE SAVEPOINT automation_mail_event");
    throw error;
  }
  return { id: mailId, state, event: kind, suppressed: kind !== "delivered" };
}

function mailUnsuppress(context: PlatformContext, input: RecordValue): RecordValue {
  const store = automationStore(context);
  const recipient = text(input.recipient, "recipient", 254);
  const result = store.db
    .prepare(
      "DELETE FROM automation_mail_suppressions WHERE environment_id = ? AND group_id = ? AND recipient_hash = ?",
    )
    .run(context.environmentId, context.groupId, hash(recipient));
  return { recipient, removed: result.changes === 1 };
}
function mailboxBackup(
  context: PlatformContext,
  input: RecordValue,
): RecordValue {
  const store = automationStore(context);
  const mailbox = scoped(
    store,
    "automation_mailboxes",
    context,
    text(input.mailboxId, "mailboxId", 64),
  );
  const inbox = store.db
    .prepare(
      "SELECT direction, sender, recipient, subject, body_json, state, created_at FROM automation_mail WHERE mailbox_id = ? ORDER BY created_at",
    )
    .all(mailbox.id) as Row[];
  return {
    version: 1,
    mailbox: {
      name: String(mailbox.name),
      allowedFrom: parse(String(mailbox.allowed_from_json)),
    },
    messages: inbox.map((item) => ({
      direction: item.direction,
      from: item.sender,
      to: item.recipient,
      subject: item.subject,
      body: parse(String(item.body_json)),
      state: item.state,
      createdAt: item.created_at,
    })),
  };
}
function mailboxRestore(
  context: PlatformContext,
  input: RecordValue,
): RecordValue {
  const backup = object(input.backup, "backup");
  const mailbox = object(backup.mailbox, "backup mailbox");
  const created = mailboxCreate(context, {
    name: mailbox.name,
    allowedFrom: mailbox.allowedFrom,
    inboundToken: text(input.inboundToken, "inboundToken", 256),
  });
  const messages = Array.isArray(backup.messages) ? backup.messages : [];
  const store = automationStore(context);
  for (const item of messages.slice(0, 10_000)) {
    const message = object(item, "backup message");
    const direction = message.direction === "inbound" ? "inbound" : "outbound";
    store.db
      .prepare(
        "INSERT INTO automation_mail(id, mailbox_id, direction, sender, recipient, subject, body_json, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id(),
        String(created.id),
        direction,
        optionalText(message.from, "from", 254),
        optionalText(message.to, "to", 254),
        optionalText(message.subject, "subject", 998),
        json(message.body ?? {}, "body"),
        direction === "inbound" ? "received" : "restored",
        now(),
        now(),
      );
  }
  return { ...created, restoredMessages: messages.length };
}

export async function execute(
  context: PlatformContext,
  domain: string,
  action: string,
  input: RecordValue,
): Promise<unknown> {
  if (domain === "queues") {
    if (action === "create") return queueCreate(context, input);
    if (action === "list") {
      const store = automationStore(context);
      return (
        store.db
          .prepare(
            "SELECT * FROM automation_queues WHERE environment_id = ? AND group_id = ? ORDER BY name",
          )
          .all(context.environmentId, context.groupId) as Row[]
      ).map((row) => publicQueue(row, store));
    }
    if (action === "send") return send(context, input);
    if (action === "receive") return receive(context, input);
    if (action === "configureConsumer") return configureConsumer(context, input);
    if (action === "consumerStatus") return queueConsumerStatus(context, input);
    if (action === "removeConsumer") return removeConsumer(context, input);
    if (action === "ack" || action === "nack")
      return messageAct(context, input, action);
    if (action === "replay") {
      const store = automationStore(context);
      const queue = queueRow(context, input);
      const result = store.db
        .prepare(
          "UPDATE automation_messages SET state = 'ready', attempts = 0, available_at = ?, lease_until = NULL, lease_token = NULL WHERE queue_id = ? AND state = 'dead'",
        )
        .run(now(), queue.id);
      return { replayed: result.changes };
    }
  }
  if (domain === "cron") {
    if (action === "create") return cronCreate(context, input);
    if (action === "run") return cronRun(context, input);
    if (action === "list") {
      const store = automationStore(context);
      return store.db
        .prepare(
          "SELECT id, name, expression, timezone, enabled, last_slot FROM automation_crons WHERE environment_id = ? AND group_id = ? ORDER BY name",
        )
        .all(context.environmentId, context.groupId);
    }
  }
  if (domain === "actors") {
    if (action === "call") return actorCall(context, input);
    if (action === "scheduleAlarm") return actorAlarmSchedule(context, input);
    if (action === "receiveAlarms") return actorReceiveAlarms(context, input);
    if (action === "ackAlarm") return actorAckAlarm(context, input);
    if (action === "list") {
      const store = automationStore(context);
      return (
        store.db
          .prepare(
            "SELECT * FROM automation_actors WHERE environment_id = ? AND group_id = ? ORDER BY name, actor_key",
          )
          .all(context.environmentId, context.groupId) as Row[]
      ).map((row) => ({
        id: String(row.id),
        name: String(row.name),
        key: String(row.actor_key),
        revision: Number(row.revision),
        state: parse(String(row.state_json)),
      }));
    }
  }
  if (domain === "workflows") {
    if (action === "start") return workflowStart(context, input);
    if (["resume", "wait", "complete", "cancel"].includes(action))
      return workflowAct(context, input, action);
    if (action === "list") {
      const store = automationStore(context);
      return (
        store.db
          .prepare(
            "SELECT * FROM automation_workflows WHERE environment_id = ? AND group_id = ? ORDER BY created_at DESC",
          )
          .all(context.environmentId, context.groupId) as Row[]
      ).map(publicWorkflow);
    }
    if (action === "events") {
      const store = automationStore(context);
      const workflow = scoped(
        store,
        "automation_workflows",
        context,
        text(input.workflowId, "workflowId", 64),
      );
      return (store.db
        .prepare(
          "SELECT kind, detail_json, created_at FROM automation_workflow_events WHERE workflow_id = ? ORDER BY rowid",
        )
        .all(workflow.id) as Row[]).map((event) => ({
        kind: String(event.kind), detail: parse(String(event.detail_json)), createdAt: Number(event.created_at),
      }));
    }
  }
  // Keep the direct automation entry point compatible for callers that use
  // it without the Platform module router. Template persistence and planning
  // themselves live in the dedicated module.
  if (domain === "templates") return executeTemplates(context, domain, action, input);
  if (domain === "mail") {
    if (action === "create") return mailboxCreate(context, input);
    if (action === "send") return mailSend(context, input);
    if (action === "inbound") return mailInbound(context, input);
    if (action === "retry") return mailRetry(context, input);
    if (action === "providerEvent") return mailProviderEvent(context, input);
    if (action === "unsuppress") return mailUnsuppress(context, input);
    if (action === "backup") return mailboxBackup(context, input);
    if (action === "restore") return mailboxRestore(context, input);
    if (action === "list") {
      const store = automationStore(context);
      return (
        store.db
          .prepare(
            "SELECT * FROM automation_mail WHERE mailbox_id IN (SELECT id FROM automation_mailboxes WHERE environment_id = ? AND group_id = ?) ORDER BY created_at DESC",
          )
          .all(context.environmentId, context.groupId) as Row[]
      ).map(publicMail);
    }
  }
  throw new Error("Unsupported automation action");
}

function mailboxIsActive(store: Store, row: Row, stamp: number): boolean {
  const environmentId = String(row.mailbox_environment_id ?? "");
  const groupId = String(row.mailbox_group_id ?? "");
  const environment = store.environment(environmentId);
  if (
    !environment ||
    environment.closedAt ||
    (environment.expiresAt !== null && environment.expiresAt <= stamp)
  )
    return false;
  if (groupId === environmentId) return true;
  const group = new Groups(store).get(groupId);
  return Boolean(group && group.environmentId === environmentId);
}

async function deliverAcceptedMail(deps: PlatformDeps, endpoint: string): Promise<void> {
  const store = deps.store;
  const stamp = now();
  // A process restart can leave a provider request in flight. Reclaim it only
  // after a lease and keep the mail ID as the provider idempotency key.
  store.db
    .prepare(
      "UPDATE automation_mail SET state = 'accepted', delivery_token = NULL, delivery_started_at = NULL, updated_at = ? WHERE direction = 'outbound' AND state = 'delivering' AND delivery_started_at <= ?",
    )
    .run(stamp, stamp - mailDeliveryLeaseMs);
  const rows = store.db
    .prepare(
      "SELECT m.*, b.encrypted_config, b.environment_id AS mailbox_environment_id, b.group_id AS mailbox_group_id FROM automation_mail m JOIN automation_mailboxes b ON b.id = m.mailbox_id WHERE m.direction = 'outbound' AND m.state = 'accepted' ORDER BY m.created_at LIMIT 20",
    )
    .all() as Row[];
  for (const item of rows) {
    if (!mailboxIsActive(store, item, stamp)) {
      store.db
        .prepare(
          "UPDATE automation_mail SET state = 'cancelled', error = ?, updated_at = ? WHERE id = ? AND state = 'accepted'",
        )
        .run("Mailbox Group is unavailable", now(), item.id);
      continue;
    }
    const deliveryToken = id();
    const claimed = store.db
      .prepare(
        "UPDATE automation_mail SET state = 'delivering', delivery_token = ?, delivery_started_at = ?, updated_at = ? WHERE id = ? AND state = 'accepted'",
      )
      .run(deliveryToken, now(), now(), item.id);
    if (claimed.changes !== 1) continue;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: {
          "content-type": "application/json",
          // The provider can make retry-after-timeout safe with this stable ID.
          "idempotency-key": String(item.id),
          ...(process.env.KNOTPLANE_MAIL_PROVIDER_TOKEN
            ? {
                authorization: `Bearer ${process.env.KNOTPLANE_MAIL_PROVIDER_TOKEN}`,
              }
            : {}),
        },
        body: JSON.stringify({
          id: item.id,
          from: item.sender,
          to: item.recipient,
          subject: item.subject,
          body: parse(String(item.body_json)),
        }),
      });
      if (!response.ok) throw new Error(`Provider returned ${response.status}`);
      const providerId = response.headers.get("x-provider-message-id");
      store.db
        .prepare(
          "UPDATE automation_mail SET state = 'accepted_by_provider', provider_id = ?, delivery_token = NULL, delivery_started_at = NULL, error = NULL, updated_at = ? WHERE id = ? AND state = 'delivering' AND delivery_token = ?",
        )
        .run(providerId, now(), item.id, deliveryToken);
    } catch (error) {
      store.db
        .prepare(
          "UPDATE automation_mail SET state = 'failed', delivery_token = NULL, delivery_started_at = NULL, error = ?, updated_at = ? WHERE id = ? AND state = 'delivering' AND delivery_token = ?",
        )
        .run(
          error instanceof Error
            ? error.message.slice(0, 300)
            : "Provider delivery failed",
          now(),
          item.id,
          deliveryToken,
        );
    }
  }
}

/** Runs after restarts. It leases expired messages and emits at most one UTC slot per cron. */
export async function tick(deps: PlatformDeps): Promise<void> {
  if (activeTicks.has(deps.store)) return;
  activeTicks.add(deps.store);
  try {
  install(deps.store);
  const current = now();
  deps.store.db
    .prepare(
      "UPDATE automation_messages SET state = 'ready', lease_until = NULL, lease_token = NULL, available_at = ? WHERE state = 'leased' AND lease_until <= ?",
    )
    .run(current, current);
  const crons = deps.store.db
    .prepare("SELECT * FROM automation_crons WHERE enabled = 1")
    .all() as Row[];
  for (const cron of crons) {
    const slot = Math.floor(current / 60_000) * 60_000;
    if (
      cronMatches(String(cron.expression), String(cron.timezone ?? "UTC"), slot) &&
      Number(cron.last_slot ?? -1) !== slot
    )
      enqueueCron(deps.store, cron, slot);
  }
  deps.store.db
    .prepare(
      "UPDATE automation_actor_alarms SET state = 'scheduled', lease_until = NULL, lease_token = NULL, updated_at = ? WHERE state = 'leased' AND lease_until <= ?",
    )
    .run(current, current);
  deps.store.db
    .prepare(
      "UPDATE automation_workflows SET status = 'running', wake_at = NULL, attempts = attempts + 1, updated_at = ? WHERE status = 'waiting' AND wake_at <= ?",
    )
    .run(current, current);
  const workflows = deps.store.db
    .prepare(
      "SELECT * FROM automation_workflows WHERE status = 'running' ORDER BY updated_at LIMIT 50",
    )
    .all() as Row[];
  for (const workflow of workflows) await advanceWorkflow(deps, workflow);
  const endpoint = mailEndpoint();
  if (!endpoint) return;
  await deliverAcceptedMail(deps, endpoint);
  } finally {
    activeTicks.delete(deps.store);
  }
}
