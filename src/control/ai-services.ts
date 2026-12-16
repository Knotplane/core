import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { Groups } from "./groups.ts";
import { boundedUtf8 } from "./body.ts";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";
import type { Store } from "./store.ts";

/**
 * P2N deliberately keeps AI transport behind a narrow adapter.  It makes the
 * policy and accounting path testable without granting a local installation a
 * default route to an arbitrary paid provider.
 */
export type AiTransport = (
  request: {
    endpoint: string;
    credential: string;
    model: string;
    input: unknown;
    maxOutputTokens: number;
    idempotencyKey: string;
    signal: AbortSignal;
  },
) => Promise<
  {
    output: unknown;
    inputTokens?: number;
    outputTokens?: number;
    costMicroUsd?: number;
  }
>;
const defaultTransport: AiTransport = async (
  {
    endpoint,
    credential,
    model,
    input,
    maxOutputTokens,
    idempotencyKey,
    signal,
  },
) => {
  const response = await fetch(`${endpoint}/chat/completions`, {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${credential}`,
      "content-type": "application/json",
      "idempotency-key": idempotencyKey,
    },
    body: JSON.stringify({
      model,
      messages: [{
        role: "user",
        content: typeof input === "string" ? input : JSON.stringify(input),
      }],
      max_tokens: maxOutputTokens,
    }),
    signal,
  });
  if (!response.ok) throw new Error(`AI provider returned ${response.status}`);
  let body: Record<string, unknown>;
  try {
    body = object(
      JSON.parse(
        await boundedUtf8(response, maxInputBytes, "AI provider response"),
      ),
      "AI provider response",
    );
  } catch {
    throw new Error("AI provider response is invalid");
  }
  const usage = body.usage && typeof body.usage === "object"
    ? body.usage as Record<string, unknown>
    : {};
  return {
    output: body.choices ?? body,
    inputTokens: number(usage.prompt_tokens),
    outputTokens: number(usage.completion_tokens),
  };
};
let transport: AiTransport = defaultTransport;
/** Test-only dependency seam. Production code has no API endpoint for it. */
export function setAiTransportForTests(next: AiTransport | null): void {
  transport = next ?? defaultTransport;
}

const uuid = /^[0-9a-f-]{36}$/i;
const name = /^[a-z][a-z0-9-]{0,62}$/;
const vectorKey = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/;
const namespace = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const maxInputBytes = 256 * 1024;
const maxMetadataBytes = 8 * 1024;
const maxVectorDimension = 4096;
const maxVectorBytes = 64 * 1024 * 1024;
const reservationTtlMs = 10 * 60_000;
type Row = Record<string, unknown>;
type Binding = {
  id: string;
  environment_id: string;
  group_id: string;
  name: string;
  provider: string;
  endpoint: string;
  credential_secret: string;
  model: string;
  region: string;
  max_requests_per_minute: number;
  budget_micro_usd: number;
  input_micro_usd_per_token: number;
  output_micro_usd_per_token: number;
  timeout_ms: number;
  max_retries: number;
  store_responses: number;
  created_at: number;
  updated_at: number;
};
type Reservation = {
  id: string;
  binding_id: string;
  request_hash: string;
  idempotency_key: string | null;
  reserved_micro_usd: number;
  state: string;
  response_secret: string | null;
  created_at: number;
  updated_at: number;
};
type Attempt = {
  id: string;
  reservation_id: string;
  attempt_number: number;
  provider_idempotency_key: string;
  reserved_micro_usd: number;
  actual_micro_usd: number | null;
  state: "pending" | "settled" | "failed" | "unknown";
  created_at: number;
  updated_at: number;
};
type Index = {
  id: string;
  environment_id: string;
  group_id: string;
  name: string;
  dimension: number;
  max_vectors: number;
  max_bytes: number;
  used_vectors: number;
  used_bytes: number;
  created_at: number;
  updated_at: number;
};
type Vector = {
  vector_key: string;
  namespace: string;
  values_blob: Uint8Array;
  metadata_json: string;
  bytes: number;
  updated_at: number;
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
function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}
function integer(
  value: unknown,
  label: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (
    !Number.isSafeInteger(value) || (value as number) < minimum ||
    (value as number) > maximum
  ) throw new Error(`${label} is invalid`);
  return value as number;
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
function encodedInput(value: unknown): { digest: string; bytes: number } {
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error("AI input must be JSON serializable");
  const bytes = Buffer.byteLength(json);
  if (bytes > maxInputBytes) throw new Error("AI input exceeds its size limit");
  return {
    digest: createHash("sha256").update(json).digest("base64url"),
    bytes,
  };
}
function activeGroup(ctx: PlatformContext): Groups {
  const groups = new Groups(ctx.store);
  const group = groups.get(ctx.groupId);
  if (!group || group.environmentId !== ctx.environmentId) {
    throw new Error("Group is unavailable in this environment");
  }
  return groups;
}
function requireOwner(ctx: PlatformContext, action: string): void {
  if (!ctx.owner) throw new Error(`Only an owner may ${action}`);
}
function allowedEndpoint(value: unknown): string {
  if (typeof value !== "string") throw new Error("endpoint is invalid");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("endpoint is invalid");
  }
  const allowed = url.protocol === "https:" && !url.username && !url.password &&
    !url.search && !url.hash &&
    (url.hostname === "api.openai.com" ||
      url.hostname.endsWith(".openai.azure.com"));
  if (!allowed) throw new Error("endpoint is not allowlisted");
  return url.origin + url.pathname.replace(/\/$/, "");
}
function binding(ctx: PlatformContext, input: Row): Binding {
  const id = text(input.bindingId, "bindingId", uuid);
  const item = row<Binding>(
    ctx.store.db,
    "SELECT * FROM platform_ai_bindings WHERE id=? AND environment_id=? AND group_id=?",
    id,
    ctx.environmentId,
    ctx.groupId,
  );
  if (!item) throw new Error("AI binding is unavailable in this group");
  return item;
}
function index(ctx: PlatformContext, input: Row): Index {
  const id = text(input.indexId, "indexId", uuid);
  const item = row<Index>(
    ctx.store.db,
    "SELECT * FROM platform_vector_indexes WHERE id=? AND environment_id=? AND group_id=?",
    id,
    ctx.environmentId,
    ctx.groupId,
  );
  if (!item) throw new Error("Vector index is unavailable in this group");
  return item;
}
function bindingSummary(item: Binding) {
  return {
    id: item.id,
    name: item.name,
    groupId: item.group_id,
    environmentId: item.environment_id,
    provider: item.provider,
    endpoint: item.endpoint,
    model: item.model,
    region: item.region,
    maxRequestsPerMinute: item.max_requests_per_minute,
    budgetMicroUsd: item.budget_micro_usd,
    inputMicroUsdPerToken: item.input_micro_usd_per_token,
    outputMicroUsdPerToken: item.output_micro_usd_per_token,
    timeoutMs: item.timeout_ms,
    maxRetries: item.max_retries,
    storeResponses: item.store_responses === 1,
    createdAt: item.created_at,
    updatedAt: item.updated_at,
  };
}
function indexSummary(item: Index) {
  return {
    id: item.id,
    name: item.name,
    groupId: item.group_id,
    environmentId: item.environment_id,
    dimension: item.dimension,
    maxVectors: item.max_vectors,
    maxBytes: item.max_bytes,
    usedVectors: item.used_vectors,
    usedBytes: item.used_bytes,
    createdAt: item.created_at,
    updatedAt: item.updated_at,
  };
}
function invocationEstimate(
  inputBytes: number,
  maxOutputTokens: number,
  item: Binding,
): number {
  return Math.ceil(inputBytes / 4) * item.input_micro_usd_per_token +
    maxOutputTokens * item.output_micro_usd_per_token;
}
function responseView(value: unknown): unknown {
  return value;
}

export function install(store: Store): void {
  store.db.exec(
    "CREATE TABLE IF NOT EXISTS platform_ai_bindings (id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL, name TEXT NOT NULL, provider TEXT NOT NULL CHECK(provider='openai-compatible'), endpoint TEXT NOT NULL, credential_secret TEXT NOT NULL, model TEXT NOT NULL, region TEXT NOT NULL, max_requests_per_minute INTEGER NOT NULL, budget_micro_usd INTEGER NOT NULL, input_micro_usd_per_token INTEGER NOT NULL DEFAULT 100, output_micro_usd_per_token INTEGER NOT NULL DEFAULT 300, timeout_ms INTEGER NOT NULL, max_retries INTEGER NOT NULL, store_responses INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(environment_id,group_id,name)); CREATE TABLE IF NOT EXISTS platform_ai_reservations (id TEXT PRIMARY KEY, binding_id TEXT NOT NULL REFERENCES platform_ai_bindings(id) ON DELETE CASCADE, request_hash TEXT NOT NULL, idempotency_key TEXT, reserved_micro_usd INTEGER NOT NULL, actual_micro_usd INTEGER, state TEXT NOT NULL CHECK(state IN ('pending','settled','failed')), response_secret TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(binding_id,idempotency_key)); CREATE INDEX IF NOT EXISTS platform_ai_reservations_budget ON platform_ai_reservations(binding_id,state,created_at); CREATE TABLE IF NOT EXISTS platform_ai_attempts (id TEXT PRIMARY KEY, reservation_id TEXT NOT NULL REFERENCES platform_ai_reservations(id) ON DELETE CASCADE, attempt_number INTEGER NOT NULL, provider_idempotency_key TEXT NOT NULL, reserved_micro_usd INTEGER NOT NULL, actual_micro_usd INTEGER, state TEXT NOT NULL CHECK(state IN ('pending','settled','failed','unknown')), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(reservation_id,attempt_number)); CREATE INDEX IF NOT EXISTS platform_ai_attempts_budget ON platform_ai_attempts(reservation_id,state,created_at); CREATE TABLE IF NOT EXISTS platform_vector_indexes (id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL, name TEXT NOT NULL, dimension INTEGER NOT NULL, max_vectors INTEGER NOT NULL, max_bytes INTEGER NOT NULL, used_vectors INTEGER NOT NULL DEFAULT 0, used_bytes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(environment_id,group_id,name)); CREATE TABLE IF NOT EXISTS platform_vector_values (index_id TEXT NOT NULL REFERENCES platform_vector_indexes(id) ON DELETE CASCADE, namespace TEXT NOT NULL, vector_key TEXT NOT NULL, values_blob BLOB NOT NULL, metadata_json TEXT NOT NULL, bytes INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(index_id,namespace,vector_key)); CREATE INDEX IF NOT EXISTS platform_vector_values_scope ON platform_vector_values(index_id,namespace);",
  );
  try {
    store.db.exec(
      "ALTER TABLE platform_ai_bindings ADD COLUMN input_micro_usd_per_token INTEGER NOT NULL DEFAULT 100",
    );
  } catch { /* existing installations */ }
  try {
    store.db.exec(
      "ALTER TABLE platform_ai_bindings ADD COLUMN output_micro_usd_per_token INTEGER NOT NULL DEFAULT 300",
    );
  } catch { /* existing installations */ }
}

export async function execute(
  ctx: PlatformContext,
  domain: string,
  action: string,
  input: Row,
): Promise<unknown> {
  if (domain === "ai-gateway") return ai(ctx, action, input);
  if (domain === "vectors") return vectors(ctx, action, input);
  throw new Error("Unsupported AI service domain");
}

function boundedCost(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (
    !Number.isSafeInteger(value) || (value as number) < 0 ||
    (value as number) > 1_000_000_000_000_000
  ) throw new Error("provider costMicroUsd is invalid");
  return value as number;
}

function chargedUsage(
  store: Store,
  bindingId: string,
): {
  attempts: number;
  reserved: number;
  actual: number;
  charged: number;
  pending: number;
} {
  const stats = row<
    {
      attempts: number;
      reserved: number;
      actual: number;
      charged: number;
      pending: number;
    }
  >(
    store.db,
    "SELECT count(*) AS attempts,coalesce(sum(a.reserved_micro_usd),0) AS reserved,coalesce(sum(a.actual_micro_usd),0) AS actual,coalesce(sum(CASE WHEN a.actual_micro_usd IS NOT NULL AND a.actual_micro_usd>a.reserved_micro_usd THEN a.actual_micro_usd ELSE a.reserved_micro_usd END),0) AS charged,coalesce(sum(CASE WHEN a.state='pending' THEN a.reserved_micro_usd ELSE 0 END),0) AS pending FROM platform_ai_attempts a JOIN platform_ai_reservations r ON r.id=a.reservation_id WHERE r.binding_id=?",
    bindingId,
  );
  const legacy = row<
    { reserved: number; actual: number; charged: number; pending: number }
  >(
    store.db,
    "SELECT coalesce(sum(reserved_micro_usd),0) AS reserved,coalesce(sum(actual_micro_usd),0) AS actual,coalesce(sum(CASE WHEN actual_micro_usd IS NOT NULL AND actual_micro_usd>reserved_micro_usd THEN actual_micro_usd ELSE reserved_micro_usd END),0) AS charged,coalesce(sum(CASE WHEN state='pending' THEN reserved_micro_usd ELSE 0 END),0) AS pending FROM platform_ai_reservations r WHERE binding_id=? AND NOT EXISTS(SELECT 1 FROM platform_ai_attempts a WHERE a.reservation_id=r.id)",
    bindingId,
  );
  return {
    attempts: Number(stats?.attempts ?? 0),
    reserved: Number(stats?.reserved ?? 0) + Number(legacy?.reserved ?? 0),
    actual: Number(stats?.actual ?? 0) + Number(legacy?.actual ?? 0),
    charged: Number(stats?.charged ?? 0) + Number(legacy?.charged ?? 0),
    pending: Number(stats?.pending ?? 0) + Number(legacy?.pending ?? 0),
  };
}

function latestAttempt(store: Store, reservationId: string): Attempt | null {
  return row<Attempt>(
    store.db,
    "SELECT * FROM platform_ai_attempts WHERE reservation_id=? ORDER BY attempt_number DESC",
    reservationId,
  );
}

function reserveAttempt(
  ctx: PlatformContext,
  item: Binding,
  reservation: Reservation,
  estimate: number,
): Attempt {
  const now = Date.now();
  ctx.store.db.exec("SAVEPOINT ai_attempt_reserve");
  try {
    const existing = latestAttempt(ctx.store, reservation.id);
    if (existing?.state === "pending") {
      throw new Error(
        "AI invocation with this idempotencyKey is already in progress",
      );
    }
    const attemptNumber = (existing?.attempt_number ?? 0) + 1;
    if (attemptNumber > item.max_retries + 1) {
      ctx.store.db.prepare(
        "UPDATE platform_ai_reservations SET state='failed',updated_at=? WHERE id=? AND state='pending'",
      ).run(now, reservation.id);
      throw new Error("AI retry limit exceeded");
    }
    const minute = now - 60_000;
    const calls = row<{ count: number }>(
      ctx.store.db,
      "SELECT count(*) AS count FROM platform_ai_attempts a JOIN platform_ai_reservations r ON r.id=a.reservation_id WHERE r.binding_id=? AND a.created_at>=?",
      item.id,
      minute,
    )!;
    if (Number(calls.count) >= item.max_requests_per_minute) {
      throw new Error("AI request rate limit exceeded");
    }
    if (
      chargedUsage(ctx.store, item.id).charged + estimate >
        item.budget_micro_usd
    ) throw new Error("AI budget limit exceeded");
    const attempt: Attempt = {
      id: randomUUID(),
      reservation_id: reservation.id,
      attempt_number: attemptNumber,
      provider_idempotency_key: `kp_ai_${reservation.id}`,
      reserved_micro_usd: estimate,
      actual_micro_usd: null,
      state: "pending",
      created_at: now,
      updated_at: now,
    };
    ctx.store.db.prepare(
      "INSERT INTO platform_ai_attempts(id,reservation_id,attempt_number,provider_idempotency_key,reserved_micro_usd,actual_micro_usd,state,created_at,updated_at) VALUES(?,?,?,?,?,NULL,'pending',?,?)",
    ).run(
      attempt.id,
      attempt.reservation_id,
      attempt.attempt_number,
      attempt.provider_idempotency_key,
      attempt.reserved_micro_usd,
      now,
      now,
    );
    ctx.store.db.prepare(
      "UPDATE platform_ai_reservations SET updated_at=? WHERE id=?",
    ).run(now, reservation.id);
    ctx.store.db.exec("RELEASE SAVEPOINT ai_attempt_reserve");
    return attempt;
  } catch (error) {
    ctx.store.db.exec(
      "ROLLBACK TO SAVEPOINT ai_attempt_reserve; RELEASE SAVEPOINT ai_attempt_reserve",
    );
    throw error;
  }
}

async function ai(
  ctx: PlatformContext,
  action: string,
  input: Row,
): Promise<unknown> {
  const groups = activeGroup(ctx);
  if (action === "configure") {
    requireOwner(ctx, "configure an AI binding");
    const now = Date.now();
    const credential = typeof input.credential === "string"
      ? input.credential
      : "";
    const model = typeof input.model === "string" &&
        /^[A-Za-z0-9._:-]{1,128}$/.test(input.model)
      ? input.model
      : "";
    const region = typeof input.region === "string" &&
        /^[A-Za-z0-9._-]{2,64}$/.test(input.region)
      ? input.region
      : "";
    if (
      input.provider !== "openai-compatible" || credential.length < 8 ||
      credential.length > 4096 || !model || !region
    ) throw new Error("AI binding configuration is invalid");
    const item: Binding = {
      id: randomUUID(),
      environment_id: ctx.environmentId,
      group_id: ctx.groupId,
      name: text(input.name, "name"),
      provider: "openai-compatible",
      endpoint: allowedEndpoint(input.endpoint),
      credential_secret: ctx.store.vault.encrypt({ credential }),
      model,
      region,
      max_requests_per_minute: integer(
        input.maxRequestsPerMinute,
        "maxRequestsPerMinute",
        60,
        1,
        10_000,
      ),
      budget_micro_usd: integer(
        input.budgetMicroUsd,
        "budgetMicroUsd",
        1_000_000,
        1,
        10_000_000_000,
      ),
      input_micro_usd_per_token: integer(
        input.inputMicroUsdPerToken,
        "inputMicroUsdPerToken",
        100,
        1,
        1_000_000,
      ),
      output_micro_usd_per_token: integer(
        input.outputMicroUsdPerToken,
        "outputMicroUsdPerToken",
        300,
        1,
        1_000_000,
      ),
      timeout_ms: integer(input.timeoutMs, "timeoutMs", 15_000, 100, 120_000),
      max_retries: integer(input.maxRetries, "maxRetries", 1, 0, 5),
      store_responses: input.storeResponses === true ? 1 : 0,
      created_at: now,
      updated_at: now,
    };
    ctx.store.db.exec("SAVEPOINT ai_binding_create");
    try {
      ctx.store.db.prepare(
        "INSERT INTO platform_ai_bindings(id,environment_id,group_id,name,provider,endpoint,credential_secret,model,region,max_requests_per_minute,budget_micro_usd,input_micro_usd_per_token,output_micro_usd_per_token,timeout_ms,max_retries,store_responses,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        item.id,
        item.environment_id,
        item.group_id,
        item.name,
        item.provider,
        item.endpoint,
        item.credential_secret,
        item.model,
        item.region,
        item.max_requests_per_minute,
        item.budget_micro_usd,
        item.input_micro_usd_per_token,
        item.output_micro_usd_per_token,
        item.timeout_ms,
        item.max_retries,
        item.store_responses,
        now,
        now,
      );
      groups.addMember(ctx.groupId, "ai-gateway", item.id, "owned");
      ctx.store.db.exec("RELEASE SAVEPOINT ai_binding_create");
    } catch (error) {
      ctx.store.db.exec(
        "ROLLBACK TO SAVEPOINT ai_binding_create; RELEASE SAVEPOINT ai_binding_create",
      );
      throw error;
    }
    audit(ctx.store, "platform.ai.configured", item.id, {
      name: item.name,
      provider: item.provider,
      model: item.model,
      region: item.region,
    });
    return bindingSummary(item);
  }
  if (action === "list") {
    return {
      bindings: rows<Binding>(
        ctx.store.db,
        "SELECT * FROM platform_ai_bindings WHERE environment_id=? AND group_id=? ORDER BY name",
        ctx.environmentId,
        ctx.groupId,
      ).map(bindingSummary),
    };
  }
  const item = binding(ctx, input);
  if (action === "setModel") {
    requireOwner(ctx, "change an AI model");
    const model = typeof input.model === "string" &&
        /^[A-Za-z0-9._:-]{1,128}$/.test(input.model)
      ? input.model
      : "";
    if (!model) throw new Error("model is invalid");
    ctx.store.db.prepare(
      "UPDATE platform_ai_bindings SET model=?,updated_at=? WHERE id=?",
    ).run(model, Date.now(), item.id);
    audit(ctx.store, "platform.ai.model_changed", item.id, { model });
    return bindingSummary(binding(ctx, input));
  }
  if (action === "delete") {
    requireOwner(ctx, "delete an AI binding");
    ctx.store.db.exec("SAVEPOINT ai_binding_delete");
    try {
      ctx.store.db.prepare("DELETE FROM platform_ai_bindings WHERE id=?").run(
        item.id,
      );
      ctx.store.db.prepare(
        "DELETE FROM platform_group_members WHERE group_id=? AND resource_kind='ai-gateway' AND resource_id=?",
      ).run(ctx.groupId, item.id);
      ctx.store.db.exec("RELEASE SAVEPOINT ai_binding_delete");
    } catch (error) {
      ctx.store.db.exec(
        "ROLLBACK TO SAVEPOINT ai_binding_delete; RELEASE SAVEPOINT ai_binding_delete",
      );
      throw error;
    }
    audit(ctx.store, "platform.ai.deleted", item.id, {});
    return { deleted: true };
  }
  if (action === "usage") {
    const stats = chargedUsage(ctx.store, item.id);
    return {
      bindingId: item.id,
      attempts: stats.attempts,
      reservedMicroUsd: stats.reserved,
      actualMicroUsd: stats.actual,
      chargedMicroUsd: stats.charged,
      pendingMicroUsd: stats.pending,
    };
  }
  if (action !== "invoke") throw new Error("Unsupported AI Gateway action");
  const maxOutputTokens = integer(
      input.maxOutputTokens,
      "maxOutputTokens",
      256,
      1,
      16_384,
    ),
    encoded = encodedInput(input.input),
    requestHash = createHash("sha256").update(
      JSON.stringify({
        inputHash: encoded.digest,
        maxOutputTokens,
        model: item.model,
      }),
    ).digest("base64url"),
    idem = input.idempotencyKey === undefined ? null : text(
      input.idempotencyKey,
      "idempotencyKey",
      /^[A-Za-z0-9._:-]{1,128}$/,
    ),
    estimate = invocationEstimate(encoded.bytes, maxOutputTokens, item),
    now = Date.now();
  let reservation: Reservation | null = null;
  ctx.store.db.exec("SAVEPOINT ai_reservation");
  try {
    if (idem) {
      const prior = row<Reservation>(
        ctx.store.db,
        "SELECT * FROM platform_ai_reservations WHERE binding_id=? AND idempotency_key=?",
        item.id,
        idem,
      );
      if (prior) {
        if (prior.request_hash !== requestHash) {
          throw new Error(
            "idempotencyKey was already used for different input",
          );
        }
        reservation = prior;
      }
    }
    if (!reservation) {
      const id = randomUUID();
      ctx.store.db.prepare(
        "INSERT INTO platform_ai_reservations(id,binding_id,request_hash,idempotency_key,reserved_micro_usd,actual_micro_usd,state,response_secret,created_at,updated_at) VALUES(?,?,?,?,0,NULL,'pending',NULL,?,?)",
      ).run(id, item.id, requestHash, idem, now, now);
      reservation = row<Reservation>(
        ctx.store.db,
        "SELECT * FROM platform_ai_reservations WHERE id=?",
        id,
      );
    }
    ctx.store.db.exec("RELEASE SAVEPOINT ai_reservation");
  } catch (error) {
    ctx.store.db.exec(
      "ROLLBACK TO SAVEPOINT ai_reservation; RELEASE SAVEPOINT ai_reservation",
    );
    throw error;
  }
  if (!reservation) throw new Error("AI reservation is unavailable");
  if (reservation.state === "settled") {
    if (!reservation.response_secret) {
      throw new Error("idempotency replay requires storeResponses");
    }
    return {
      bindingId: item.id,
      idempotencyReplay: true,
      output: responseView(
        ctx.store.vault.decrypt<{ output: unknown }>(
          reservation.response_secret,
        ).output,
      ),
    };
  }
  if (reservation.state === "failed") {
    throw new Error("AI invocation previously failed");
  }
  const credential =
    ctx.store.vault.decrypt<{ credential: string }>(item.credential_secret)
      .credential;
  let succeeded: Awaited<ReturnType<AiTransport>> | null = null,
    winningAttempt: Attempt | null = null;
  for (;;) {
    let attempt: Attempt;
    try {
      attempt = reserveAttempt(ctx, item, reservation, estimate);
    } catch (error) {
      if (
        error instanceof Error &&
        /in progress|rate limit|budget limit/.test(error.message)
      ) throw error;
      break;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), item.timeout_ms);
    try {
      const result = await transport({
        endpoint: item.endpoint,
        credential,
        model: item.model,
        input: input.input,
        maxOutputTokens,
        idempotencyKey: attempt.provider_idempotency_key,
        signal: controller.signal,
      });
      const actual = boundedCost(result.costMicroUsd, estimate);
      ctx.store.db.prepare(
        "UPDATE platform_ai_attempts SET state='settled',actual_micro_usd=?,updated_at=? WHERE id=? AND state='pending'",
      ).run(actual, Date.now(), attempt.id);
      succeeded = result;
      winningAttempt = attempt;
      break;
    } catch (error) {
      const uncertain = controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError");
      ctx.store.db.prepare(
        "UPDATE platform_ai_attempts SET state=?,updated_at=? WHERE id=? AND state='pending'",
      ).run(uncertain ? "unknown" : "failed", Date.now(), attempt.id);
    } finally {
      clearTimeout(timeout);
    }
  }
  if (!succeeded || !winningAttempt) {
    ctx.store.db.prepare(
      "UPDATE platform_ai_reservations SET state='failed',updated_at=? WHERE id=? AND state='pending'",
    ).run(Date.now(), reservation.id);
    audit(ctx.store, "platform.ai.failed", item.id, {
      reservationId: reservation.id,
      attempts: rows<Attempt>(
        ctx.store.db,
        "SELECT * FROM platform_ai_attempts WHERE reservation_id=?",
        reservation.id,
      ).length,
    });
    throw new Error("AI provider invocation failed");
  }
  const actual = boundedCost(succeeded.costMicroUsd, estimate),
    responseSecret = item.store_responses === 1
      ? ctx.store.vault.encrypt({ output: succeeded.output })
      : null;
  ctx.store.db.prepare(
    "UPDATE platform_ai_reservations SET state='settled',actual_micro_usd=?,response_secret=?,updated_at=? WHERE id=? AND state='pending'",
  ).run(actual, responseSecret, Date.now(), reservation.id);
  audit(ctx.store, "platform.ai.invoked", item.id, {
    reservationId: reservation.id,
    attemptId: winningAttempt.id,
    model: item.model,
    inputTokens: number(succeeded.inputTokens) ?? 0,
    outputTokens: number(succeeded.outputTokens) ?? 0,
    costMicroUsd: actual,
  });
  return {
    bindingId: item.id,
    idempotencyReplay: false,
    output: responseView(succeeded.output),
    usage: {
      inputTokens: number(succeeded.inputTokens) ?? 0,
      outputTokens: number(succeeded.outputTokens) ?? 0,
      costMicroUsd: actual,
    },
  };
}

function parseValues(value: unknown, dimension: number): Float32Array {
  if (!Array.isArray(value) || value.length !== dimension) {
    throw new Error("vector values do not match index dimension");
  }
  const output = new Float32Array(dimension);
  for (let i = 0; i < dimension; i++) {
    if (typeof value[i] !== "number" || !Number.isFinite(value[i])) {
      throw new Error("vector values are invalid");
    }
    output[i] = value[i] as number;
  }
  return output;
}
function parseMetadata(value: unknown): Row {
  const input = value === undefined ? {} : object(value, "metadata");
  const encoded = JSON.stringify(input);
  if (Buffer.byteLength(encoded) > maxMetadataBytes) {
    throw new Error("metadata exceeds its size limit");
  }
  return input;
}
function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0, left = 0, right = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    left += a[i]! * a[i]!;
    right += b[i]! * b[i]!;
  }
  return left === 0 || right === 0 ? -1 : dot / Math.sqrt(left * right);
}
function vectorBytes(values: Float32Array, metadata: Row): number {
  return values.byteLength + Buffer.byteLength(JSON.stringify(metadata));
}
function matches(metadata: Row, filter: Row): boolean {
  return Object.entries(filter).every(([key, value]) =>
    JSON.stringify(metadata[key]) === JSON.stringify(value)
  );
}

function vectors(ctx: PlatformContext, action: string, input: Row): unknown {
  const groups = activeGroup(ctx);
  if (action === "create") {
    requireOwner(ctx, "create a vector index");
    const now = Date.now(),
      item: Index = {
        id: randomUUID(),
        environment_id: ctx.environmentId,
        group_id: ctx.groupId,
        name: text(input.name, "name"),
        dimension: integer(
          input.dimension,
          "dimension",
          0,
          1,
          maxVectorDimension,
        ),
        max_vectors: integer(
          input.maxVectors,
          "maxVectors",
          10_000,
          1,
          100_000,
        ),
        max_bytes: integer(
          input.maxBytes,
          "maxBytes",
          maxVectorBytes,
          1024,
          maxVectorBytes,
        ),
        used_vectors: 0,
        used_bytes: 0,
        created_at: now,
        updated_at: now,
      };
    ctx.store.db.exec("SAVEPOINT vector_index_create");
    try {
      ctx.store.db.prepare(
        "INSERT INTO platform_vector_indexes VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        item.id,
        item.environment_id,
        item.group_id,
        item.name,
        item.dimension,
        item.max_vectors,
        item.max_bytes,
        0,
        0,
        now,
        now,
      );
      groups.addMember(ctx.groupId, "vectors", item.id, "owned");
      ctx.store.db.exec("RELEASE SAVEPOINT vector_index_create");
    } catch (error) {
      ctx.store.db.exec(
        "ROLLBACK TO SAVEPOINT vector_index_create; RELEASE SAVEPOINT vector_index_create",
      );
      throw error;
    }
    audit(ctx.store, "platform.vector.created", item.id, {
      name: item.name,
      dimension: item.dimension,
    });
    return indexSummary(item);
  }
  if (action === "list") {
    return {
      indexes: rows<Index>(
        ctx.store.db,
        "SELECT * FROM platform_vector_indexes WHERE environment_id=? AND group_id=? ORDER BY name",
        ctx.environmentId,
        ctx.groupId,
      ).map(indexSummary),
    };
  }
  const item = index(ctx, input);
  if (action === "usage") return indexSummary(item);
  if (action === "delete" && !Array.isArray(input.keys)) {
    requireOwner(ctx, "delete a vector index");
    ctx.store.db.exec("SAVEPOINT vector_index_delete");
    try {
      ctx.store.db.prepare("DELETE FROM platform_vector_indexes WHERE id=?")
        .run(item.id);
      ctx.store.db.prepare(
        "DELETE FROM platform_group_members WHERE group_id=? AND resource_kind='vectors' AND resource_id=?",
      ).run(ctx.groupId, item.id);
      ctx.store.db.exec("RELEASE SAVEPOINT vector_index_delete");
    } catch (error) {
      ctx.store.db.exec(
        "ROLLBACK TO SAVEPOINT vector_index_delete; RELEASE SAVEPOINT vector_index_delete",
      );
      throw error;
    }
    audit(ctx.store, "platform.vector.deleted", item.id, {});
    return { deleted: true };
  }
  const ns = input.namespace === undefined
    ? "default"
    : text(input.namespace, "namespace", namespace);
  if (action === "upsert") {
    const source = Array.isArray(input.vectors) && input.vectors.length > 0 &&
        input.vectors.length <= 1000
      ? input.vectors
      : [];
    if (!source.length) throw new Error("vectors are invalid");
    const prepared = source.map((raw) => {
      const value = object(raw, "vector"),
        key = text(value.key, "vector key", vectorKey),
        values = parseValues(value.values, item.dimension),
        metadata = parseMetadata(value.metadata);
      return { key, values, metadata, bytes: vectorBytes(values, metadata) };
    });
    if (new Set(prepared.map((value) => value.key)).size !== prepared.length) {
      throw new Error("vector keys must be unique");
    }
    ctx.store.db.exec("SAVEPOINT vector_upsert");
    try {
      let nextCount = item.used_vectors, nextBytes = item.used_bytes;
      for (const value of prepared) {
        const prior = row<{ bytes: number }>(
          ctx.store.db,
          "SELECT bytes FROM platform_vector_values WHERE index_id=? AND namespace=? AND vector_key=?",
          item.id,
          ns,
          value.key,
        );
        if (prior) nextBytes -= Number(prior.bytes);
        else nextCount++;
        nextBytes += value.bytes;
      }
      if (nextCount > item.max_vectors || nextBytes > item.max_bytes) {
        throw new Error("Vector index quota exceeded");
      }
      for (const value of prepared) {
        ctx.store.db.prepare(
          "INSERT INTO platform_vector_values(index_id,namespace,vector_key,values_blob,metadata_json,bytes,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(index_id,namespace,vector_key) DO UPDATE SET values_blob=excluded.values_blob,metadata_json=excluded.metadata_json,bytes=excluded.bytes,updated_at=excluded.updated_at",
        ).run(
          item.id,
          ns,
          value.key,
          Buffer.from(value.values.buffer),
          JSON.stringify(value.metadata),
          value.bytes,
          Date.now(),
        );
      }
      ctx.store.db.prepare(
        "UPDATE platform_vector_indexes SET used_vectors=?,used_bytes=?,updated_at=? WHERE id=?",
      ).run(nextCount, nextBytes, Date.now(), item.id);
      ctx.store.db.exec("RELEASE SAVEPOINT vector_upsert");
    } catch (error) {
      ctx.store.db.exec(
        "ROLLBACK TO SAVEPOINT vector_upsert; RELEASE SAVEPOINT vector_upsert",
      );
      throw error;
    }
    audit(ctx.store, "platform.vector.upserted", item.id, {
      namespace: ns,
      count: prepared.length,
    });
    return { indexId: item.id, namespace: ns, upserted: prepared.length };
  }
  if (action === "query") {
    const values = parseValues(input.values, item.dimension),
      topK = integer(input.topK, "topK", 10, 1, 100),
      filter = input.filter === undefined ? {} : parseMetadata(input.filter),
      all = rows<Vector>(
        ctx.store.db,
        "SELECT vector_key,namespace,values_blob,metadata_json,bytes,updated_at FROM platform_vector_values WHERE index_id=? AND namespace=?",
        item.id,
        ns,
      );
    const matchesList = all.map((value) => {
      const metadata = JSON.parse(value.metadata_json) as Row;
      return {
        key: value.vector_key,
        namespace: value.namespace,
        metadata,
        score: cosine(
          values,
          new Float32Array(
            value.values_blob.buffer,
            value.values_blob.byteOffset,
            value.values_blob.byteLength / 4,
          ),
        ),
        updatedAt: value.updated_at,
      };
    }).filter((value) => matches(value.metadata, filter)).sort((a, b) =>
      b.score - a.score || a.key.localeCompare(b.key)
    ).slice(0, topK);
    audit(ctx.store, "platform.vector.queried", item.id, {
      namespace: ns,
      resultCount: matchesList.length,
    });
    return { indexId: item.id, matches: matchesList };
  }
  if (action === "delete") {
    const keys = Array.isArray(input.keys) && input.keys.length > 0 &&
        input.keys.length <= 1000 && input.keys.every((value) =>
          typeof value === "string" && vectorKey.test(value)
        )
      ? [...new Set(input.keys as string[])]
      : [];
    if (!keys.length) {
      throw new Error("keys are invalid");
    }
    ctx.store.db.exec("SAVEPOINT vector_delete");
    try {
      let count = 0, bytes = 0;
      for (const key of keys) {
        const prior = row<{ bytes: number }>(
          ctx.store.db,
          "SELECT bytes FROM platform_vector_values WHERE index_id=? AND namespace=? AND vector_key=?",
          item.id,
          ns,
          key,
        );
        if (prior) {
          count++;
          bytes += Number(prior.bytes);
          ctx.store.db.prepare(
            "DELETE FROM platform_vector_values WHERE index_id=? AND namespace=? AND vector_key=?",
          ).run(item.id, ns, key);
        }
      }
      ctx.store.db.prepare(
        "UPDATE platform_vector_indexes SET used_vectors=MAX(0,used_vectors-?),used_bytes=MAX(0,used_bytes-?),updated_at=? WHERE id=?",
      ).run(count, bytes, Date.now(), item.id);
      ctx.store.db.exec("RELEASE SAVEPOINT vector_delete");
      audit(ctx.store, "platform.vector.removed", item.id, {
        namespace: ns,
        count,
      });
      return { indexId: item.id, removed: count };
    } catch (error) {
      ctx.store.db.exec(
        "ROLLBACK TO SAVEPOINT vector_delete; RELEASE SAVEPOINT vector_delete",
      );
      throw error;
    }
  }
  throw new Error("Unsupported vector action");
}

export async function tick(deps: PlatformDeps): Promise<void> {
  const now = Date.now();
  deps.store.db.prepare(
    "UPDATE platform_ai_attempts SET state='unknown',updated_at=? WHERE state='pending' AND updated_at<?",
  ).run(now, now - reservationTtlMs);
}
export function removeGroup(store: Store, groupId: string): void {
  if (!uuid.test(groupId)) throw new Error("Group is invalid");
  const ids = rows<{ id: string }>(
    store.db,
    "SELECT id FROM platform_ai_bindings WHERE group_id=? UNION SELECT id FROM platform_vector_indexes WHERE group_id=?",
    groupId,
    groupId,
  );
  store.db.exec("SAVEPOINT ai_group_cleanup");
  try {
    store.db.prepare("DELETE FROM platform_ai_bindings WHERE group_id=?").run(
      groupId,
    );
    store.db.prepare("DELETE FROM platform_vector_indexes WHERE group_id=?")
      .run(groupId);
    store.db.prepare(
      "DELETE FROM platform_group_members WHERE group_id=? AND resource_kind IN ('ai-gateway','vectors')",
    ).run(groupId);
    store.db.exec("RELEASE SAVEPOINT ai_group_cleanup");
  } catch (error) {
    store.db.exec(
      "ROLLBACK TO SAVEPOINT ai_group_cleanup; RELEASE SAVEPOINT ai_group_cleanup",
    );
    throw error;
  }
  for (const item of ids) {
    audit(store, "platform.ai.group_cleaned", item.id, { groupId });
  }
}
