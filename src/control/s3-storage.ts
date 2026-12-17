import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { Groups } from "./groups.ts";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";
import type { Store } from "./store.ts";

const uuid = /^[0-9a-f-]{36}$/;
const name = /^[a-z][a-z0-9-]{0,62}$/;
const bucketName = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const objectKey =
  /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9][A-Za-z0-9._/-]{0,767}$/;
const objectPrefix =
  /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._/-]{0,767}$/;
const prefix = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*$/;
const versionId = /^[A-Za-z0-9_-]{12,96}$/;
// AWS returns upload and version IDs as opaque values. Keep delimiters and
// controls out of the signed URL while allowing the base64-like IDs used by
// S3-compatible providers (notably `/`, `+`, and `=`).
const externalOpaqueId = /^[A-Za-z0-9._~%+=/-]{1,1024}$/;
const maxObjectBytes = 64 * 1024 * 1024;
const maxStoreBytes = 1024 * 1024 * 1024;
const maxTtl = 30 * 24 * 60 * 60 * 1_000;
const maxPresignMs = 60 * 60 * 1_000;

type Row = Record<string, unknown>;
type StoreRow = {
  id: string;
  environment_id: string;
  group_id: string;
  name: string;
  backend: "local" | "s3";
  provider_secret: string | null;
  versioning: number;
  quota_bytes: number;
  used_bytes: number;
  expires_at: number | null;
  revision: number;
  created_at: number;
  updated_at: number;
};
type ObjectRow = {
  id: string;
  object_key: string;
  version_id: string;
  body: Uint8Array;
  content_type: string;
  etag: string;
  size: number;
  is_current: number;
  deleted: number;
  created_at: number;
};
type ProviderConfig = {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
};
type SignedOperation =
  | "get"
  | "put"
  | "list"
  | "delete"
  | "multipart-create"
  | "multipart-upload"
  | "multipart-complete";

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
function optionalTtl(value: unknown): number | null {
  if (value === undefined) return null;
  if (
    !Number.isSafeInteger(value) || (value as number) < 1_000 ||
    (value as number) > maxTtl
  ) throw new Error("ttlMs must be between 1000 and 30 days");
  return Date.now() + (value as number);
}
function positive(
  value: unknown,
  label: string,
  maximum: number,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (
    !Number.isSafeInteger(value) || (value as number) < 1 ||
    (value as number) > maximum
  ) throw new Error(`${label} is invalid`);
  return value as number;
}
function expected(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error("expectedRevision is required");
  }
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
    "INSERT INTO audit_events(id, actor, action, target_id, detail, created_at) VALUES (?, 'platform', ?, ?, ?, ?)",
  ).run(randomUUID(), action, target, JSON.stringify(detail), Date.now());
}
function expirySql(): string {
  return "(expires_at IS NULL OR expires_at > " + Date.now() + ")";
}
function contentType(value: string | null): string {
  return value && value.length <= 160 && /^[^\r\n]+$/.test(value)
    ? value
    : "application/octet-stream";
}
function toBuffer(value: Uint8Array): Buffer {
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}
function hash(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
function encodedPath(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}
/** RFC 3986 encoding required by AWS SigV4 (encodeURIComponent leaves five
 * characters unescaped that AWS requires to be percent-encoded). */
function awsEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
}
function awsPath(value: string): string {
  return value.split("/").map(awsEncode).join("/");
}
function awsQuery(entries: Array<[string, string]>): string {
  return entries.map(([key, value]) => [awsEncode(key), awsEncode(value)] as const)
    .sort(([leftKey, leftValue], [rightKey, rightValue]) =>
      leftKey === rightKey
        ? leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0
        : leftKey < rightKey ? -1 : 1
    ).map(([key, value]) => `${key}=${value}`).join("&");
}
function opaqueExternalId(value: unknown, label: string): string {
  if (typeof value !== "string" || !externalOpaqueId.test(value)) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}
function storageBytes(store: Store, storeId: string): number {
  const objects = row<{ bytes: number }>(
    store.db,
    "SELECT COALESCE(SUM(size),0) AS bytes FROM platform_s3_objects WHERE store_id=?",
    storeId,
  )?.bytes ?? 0;
  const parts = row<{ bytes: number }>(
    store.db,
    "SELECT COALESCE(SUM(p.size),0) AS bytes FROM platform_s3_multipart_parts p JOIN platform_s3_multipart_uploads u ON u.id=p.upload_id WHERE u.store_id=?",
    storeId,
  )?.bytes ?? 0;
  return Number(objects) + Number(parts);
}
function syncUsedBytes(store: Store, storeId: string): number {
  const used = storageBytes(store, storeId);
  store.db.prepare(
    "UPDATE platform_s3_stores SET used_bytes=?,updated_at=? WHERE id=?",
  ).run(used, Date.now(), storeId);
  return used;
}
async function readRequestBody(
  request: Request,
  maximum: number,
  label: string,
): Promise<Buffer> {
  const declared = request.headers.get("content-length");
  if (
    declared !== null &&
    (!/^\d{1,10}$/.test(declared) || Number(declared) > maximum)
  ) {
    throw new Error(`${label} exceeds its byte limit`);
  }
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      if (!(next.value instanceof Uint8Array)) {
        throw new Error(`${label} is invalid`);
      }
      size += next.value.byteLength;
      if (size > maximum) {
        await reader.cancel("S3 body limit exceeded");
        throw new Error(`${label} exceeds its byte limit`);
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(
    chunks.map((chunk) =>
      Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    ),
    size,
  );
}

function summary(item: StoreRow, store: Store) {
  let provider: {
    kind: "s3";
    endpoint: string;
    bucket: string;
    prefix: string;
    region: string;
  } | undefined;
  if (item.backend === "s3" && item.provider_secret) {
    const config = store.vault.decrypt<ProviderConfig>(item.provider_secret);
    provider = {
      kind: "s3",
      endpoint: config.endpoint,
      bucket: config.bucket,
      prefix: config.prefix,
      region: config.region,
    };
  }
  return {
    id: item.id,
    name: item.name,
    groupId: item.group_id,
    environmentId: item.environment_id,
    backend: item.backend,
    provider,
    versioning: item.versioning === 1,
    quotaBytes: item.quota_bytes,
    usedBytes: item.used_bytes,
    expiresAt: item.expires_at,
    revision: item.revision,
    createdAt: item.created_at,
    updatedAt: item.updated_at,
  };
}

function providerConfig(
  ctx: PlatformContext,
  raw: unknown,
): ProviderConfig | null {
  if (raw === undefined) return null;
  if (!ctx.owner) {
    throw new Error("Only an owner may configure an external S3 provider");
  }
  const input = object(raw, "provider");
  const endpoint = typeof input.endpoint === "string"
    ? input.endpoint.trim()
    : "";
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error("provider endpoint is invalid");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("provider endpoint must use HTTPS");
  }
  if (
    parsed.username || parsed.password || parsed.search || parsed.hash ||
    parsed.pathname !== "/"
  ) throw new Error("provider endpoint must be an origin");
  const bucket = text(input.bucket, "provider bucket", bucketName);
  const basePrefix = input.prefix === undefined
    ? ""
    : typeof input.prefix === "string"
    ? input.prefix.trim()
    : "!";
  if (!prefix.test(basePrefix)) throw new Error("provider prefix is invalid");
  const accessKeyId = typeof input.accessKeyId === "string"
    ? input.accessKeyId.trim()
    : "";
  const secretAccessKey = typeof input.secretAccessKey === "string"
    ? input.secretAccessKey
    : "";
  const region = input.region === undefined
    ? "us-east-1"
    : typeof input.region === "string"
    ? input.region.trim()
    : "";
  if (
    !/^[A-Za-z0-9._-]{3,128}$/.test(accessKeyId) ||
    secretAccessKey.length < 8 || secretAccessKey.length > 1024 ||
    !/^[a-z0-9-]{2,32}$/.test(region)
  ) throw new Error("provider credentials or region are invalid");
  // A provider prefix is always extended with the immutable Group id. This
  // prevents a valid credential from addressing sibling Groups' objects.
  return {
    endpoint: parsed.origin,
    bucket,
    prefix: `${basePrefix}${ctx.groupId}/`,
    accessKeyId,
    secretAccessKey,
    region,
  };
}

function activeStore(
  ctx: PlatformContext,
  input: Row,
  action: string,
): StoreRow {
  const id = text(input.storeId, "storeId", uuid);
  const result = row<StoreRow>(
    ctx.store.db,
    `SELECT * FROM platform_s3_stores WHERE id = ? AND environment_id = ? AND ${expirySql()}`,
    id,
    ctx.environmentId,
  );
  if (!result) throw new Error("Object store is unavailable in this group");
  if (result.group_id !== ctx.groupId) {
    const readable = new Set(["get", "list", "listObjects", "versions"]);
    if (
      !readable.has(action) ||
      !new Groups(ctx.store).authorizeSharedResource(
        ctx.groupId,
        "s3-storage",
        result.id,
        `s3.${action}`,
      )
    ) throw new Error("Object store is unavailable in this group");
  }
  return result;
}

function signingKey(store: Store, item: StoreRow): Buffer {
  if (!item.provider_secret) {
    throw new Error("Object store signing material is unavailable");
  }
  const value = store.vault.decrypt<{ signingKey?: unknown }>(
    item.provider_secret,
  );
  if (
    typeof value.signingKey !== "string" ||
    !/^[A-Za-z0-9_-]{32,}$/.test(value.signingKey)
  ) throw new Error("Object store signing material is invalid");
  return Buffer.from(value.signingKey, "base64url");
}
function signature(
  key: Buffer,
  method: string,
  storeId: string,
  operation: string,
  objectKeyValue: string,
  uploadId: string,
  partNumber: string,
  expires: string,
  target: string,
): string {
  return createHmac("sha256", key).update(
    [
      method.toUpperCase(),
      storeId,
      operation,
      objectKeyValue,
      uploadId,
      partNumber,
      expires,
      target,
    ].join("\n"),
  ).digest("base64url");
}
function equalSignature(actual: string | null, expected: string): boolean {
  if (!actual || !/^[A-Za-z0-9_-]{20,128}$/.test(actual)) return false;
  const left = Buffer.from(actual), right = Buffer.from(expected);
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}
function signedOperation(value: unknown): SignedOperation {
  if (
    value === "get" || value === "put" || value === "list" ||
    value === "delete" || value === "multipart-create" ||
    value === "multipart-upload" || value === "multipart-complete"
  ) return value;
  throw new Error("operation is invalid");
}
function methodFor(operation: SignedOperation): string {
  if (operation === "get" || operation === "list") return "GET";
  if (operation === "put" || operation === "multipart-upload") return "PUT";
  if (operation === "delete") return "DELETE";
  return "POST";
}
function pathFor(storeId: string, key: string): string {
  return `/api/v1/s3/${storeId}${key ? `/${encodedPath(key)}` : ""}`;
}

function presignExternal(
  item: StoreRow,
  store: Store,
  operation: SignedOperation,
  key: string,
  target: string,
  input: Row,
): { method: string; url: string; expiresAt: number } {
  const config = item.provider_secret
    ? store.vault.decrypt<ProviderConfig & { signingKey?: string }>(
      item.provider_secret,
    )
    : null;
  if (!config || !config.accessKeyId || !config.secretAccessKey) {
    throw new Error("External provider configuration is unavailable");
  }
  const expiresMs = positive(
    input.expiresInMs,
    "expiresInMs",
    maxPresignMs,
    15 * 60_000,
  );
  const now = new Date();
  const date = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const day = date.slice(0, 8);
  const method = methodFor(operation);
  const host = new URL(config.endpoint).host;
  const scopedKey = config.prefix + key;
  if (!scopedKey.startsWith(config.prefix)) {
    throw new Error("provider key escapes its configured prefix");
  }
  const path = operation === "list"
    ? `/${config.bucket}`
    : `/${config.bucket}/${awsPath(scopedKey)}`;
  const params: Array<[string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${config.accessKeyId}/${day}/${config.region}/s3/aws4_request`],
    ["X-Amz-Date", date],
    ["X-Amz-Expires", String(Math.floor(expiresMs / 1_000))],
    ["X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD"],
    ["X-Amz-SignedHeaders", "host"],
  ];
  if (operation === "list") {
    const scopedPrefix = config.prefix + target;
    if (!scopedPrefix.startsWith(config.prefix)) {
      throw new Error("provider prefix escapes its configured prefix");
    }
    params.push(["list-type", "2"], ["prefix", scopedPrefix]);
  }
  if (operation === "get" && target) params.push(["versionId", target]);
  if (operation === "multipart-create") params.push(["uploads", ""]);
  if (operation === "multipart-upload") {
    params.push(
      ["uploadId", opaqueExternalId(input.uploadId, "uploadId")],
      ["partNumber", String(positive(input.partNumber, "partNumber", 10_000, 0))],
    );
  }
  if (operation === "multipart-complete") {
    params.push(["uploadId", opaqueExternalId(input.uploadId, "uploadId")]);
  }
  const canonicalQuery = awsQuery(params);
  const canonical =
    `${method}\n${path}\n${canonicalQuery}\nhost:${host}\n\nhost\nUNSIGNED-PAYLOAD`;
  const scope = `${day}/${config.region}/s3/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${date}\n${scope}\n${
    createHash("sha256").update(canonical).digest("hex")
  }`;
  const hmac = (key: Buffer | string, value: string) =>
    createHmac("sha256", key).update(value).digest();
  const kDate = hmac(`AWS4${config.secretAccessKey}`, day),
    kRegion = hmac(kDate, config.region),
    kService = hmac(kRegion, "s3"),
    kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  return {
    method,
    url: `${config.endpoint}${path}?${canonicalQuery}&X-Amz-Signature=${awsEncode(signature)}`,
    expiresAt: now.getTime() + expiresMs,
  };
}

function putObject(
  store: Store,
  item: StoreRow,
  key: string,
  body: Buffer,
  type: string,
  reclaimBytes = 0,
  completedUploadId?: string,
): { versionId: string; etag: string; size: number } {
  if (body.length > maxObjectBytes) {
    throw new Error("Object exceeds the 64 MiB upload limit");
  }
  const previous = row<ObjectRow>(
    store.db,
    "SELECT id,object_key,version_id,body,content_type,etag,size,is_current,deleted,created_at FROM platform_s3_objects WHERE store_id=? AND object_key=? AND is_current=1",
    item.id,
    key,
  );
  const currentUsage = storageBytes(store, item.id);
  const replacedBytes = item.versioning === 0 && previous ? previous.size : 0;
  const projected = currentUsage - reclaimBytes - replacedBytes + body.length;
  if (
    reclaimBytes < 0 || reclaimBytes > currentUsage ||
    projected > item.quota_bytes
  ) throw new Error("Object store byte quota exceeded");
  const now = Date.now(),
    nextVersion = randomBytes(18).toString("base64url"),
    etag = hash(body);
  store.db.exec("SAVEPOINT platform_s3_put");
  try {
    if (item.versioning === 0 && previous) {
      store.db.prepare(
        "UPDATE platform_s3_objects SET body=?,content_type=?,etag=?,size=?,deleted=0,created_at=? WHERE id=?",
      ).run(body, contentType(type), etag, body.length, now, previous.id);
    } else {
      store.db.prepare(
        "UPDATE platform_s3_objects SET is_current=0 WHERE store_id=? AND object_key=? AND is_current=1",
      ).run(item.id, key);
      store.db.prepare(
        "INSERT INTO platform_s3_objects(id,store_id,object_key,version_id,body,content_type,etag,size,is_current,deleted,created_at) VALUES(?,?,?,?,?,?,?,?,1,0,?)",
      ).run(
        randomUUID(),
        item.id,
        key,
        nextVersion,
        body,
        contentType(type),
        etag,
        body.length,
        now,
      );
    }
    if (completedUploadId) {
      store.db.prepare(
        "DELETE FROM platform_s3_multipart_uploads WHERE id=? AND store_id=?",
      ).run(completedUploadId, item.id);
    }
    syncUsedBytes(store, item.id);
    store.db.exec("RELEASE SAVEPOINT platform_s3_put");
  } catch (error) {
    store.db.exec(
      "ROLLBACK TO SAVEPOINT platform_s3_put; RELEASE SAVEPOINT platform_s3_put",
    );
    throw error;
  }
  return {
    versionId: item.versioning === 0 && previous
      ? previous.version_id
      : nextVersion,
    etag,
    size: body.length,
  };
}
function deleteObject(
  store: Store,
  item: StoreRow,
  key: string,
): { versionId?: string } {
  const previous = row<ObjectRow>(
    store.db,
    "SELECT id,object_key,version_id,body,content_type,etag,size,is_current,deleted,created_at FROM platform_s3_objects WHERE store_id=? AND object_key=? AND is_current=1",
    item.id,
    key,
  );
  if (!previous || previous.deleted === 1) return {};
  const now = Date.now();
  store.db.exec("SAVEPOINT platform_s3_delete");
  try {
    if (item.versioning === 1) {
      const marker = randomBytes(18).toString("base64url");
      store.db.prepare("UPDATE platform_s3_objects SET is_current=0 WHERE id=?")
        .run(previous.id);
      store.db.prepare(
        "INSERT INTO platform_s3_objects(id,store_id,object_key,version_id,body,content_type,etag,size,is_current,deleted,created_at) VALUES(?,?,?,?,?,?,?,?,1,1,?)",
      ).run(
        randomUUID(),
        item.id,
        key,
        marker,
        Buffer.alloc(0),
        "application/octet-stream",
        hash(Buffer.alloc(0)),
        0,
        now,
      );
      syncUsedBytes(store, item.id);
      store.db.exec("RELEASE SAVEPOINT platform_s3_delete");
      return { versionId: marker };
    }
    // Disabling versioning must never erase a version that was retained while
    // it was enabled. Remove only the live generation.
    store.db.prepare(
      "DELETE FROM platform_s3_objects WHERE id=? AND store_id=?",
    ).run(previous.id, item.id);
    syncUsedBytes(store, item.id);
    store.db.exec("RELEASE SAVEPOINT platform_s3_delete");
    return {};
  } catch (error) {
    store.db.exec(
      "ROLLBACK TO SAVEPOINT platform_s3_delete; RELEASE SAVEPOINT platform_s3_delete",
    );
    throw error;
  }
}

export function install(store: Store): void {
  store.db.exec(
    "CREATE TABLE IF NOT EXISTS platform_s3_stores (id TEXT PRIMARY KEY, environment_id TEXT NOT NULL REFERENCES environments(id), group_id TEXT NOT NULL, name TEXT NOT NULL, backend TEXT NOT NULL CHECK(backend IN ('local','s3')), provider_secret TEXT, versioning INTEGER NOT NULL DEFAULT 1 CHECK(versioning IN (0,1)), quota_bytes INTEGER NOT NULL, used_bytes INTEGER NOT NULL DEFAULT 0, expires_at INTEGER, revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(environment_id, group_id, name)); CREATE INDEX IF NOT EXISTS platform_s3_stores_scope ON platform_s3_stores(environment_id,group_id); CREATE TABLE IF NOT EXISTS platform_s3_objects (id TEXT PRIMARY KEY, store_id TEXT NOT NULL REFERENCES platform_s3_stores(id) ON DELETE CASCADE, object_key TEXT NOT NULL, version_id TEXT NOT NULL, body BLOB NOT NULL, content_type TEXT NOT NULL, etag TEXT NOT NULL, size INTEGER NOT NULL, is_current INTEGER NOT NULL CHECK(is_current IN (0,1)), deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)), created_at INTEGER NOT NULL, UNIQUE(store_id,version_id)); CREATE UNIQUE INDEX IF NOT EXISTS platform_s3_objects_current ON platform_s3_objects(store_id,object_key) WHERE is_current=1; CREATE INDEX IF NOT EXISTS platform_s3_objects_list ON platform_s3_objects(store_id,object_key,is_current); CREATE TABLE IF NOT EXISTS platform_s3_multipart_uploads (id TEXT PRIMARY KEY, store_id TEXT NOT NULL REFERENCES platform_s3_stores(id) ON DELETE CASCADE, object_key TEXT NOT NULL, content_type TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS platform_s3_multipart_parts (upload_id TEXT NOT NULL REFERENCES platform_s3_multipart_uploads(id) ON DELETE CASCADE, part_number INTEGER NOT NULL, body BLOB NOT NULL, etag TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(upload_id,part_number));",
  );
  // Existing Control databases previously counted only the current object.
  // Rebuild denormalized usage from durable bytes before accepting any write.
  const stores = rows<{ id: string }>(
    store.db,
    "SELECT id FROM platform_s3_stores",
  );
  for (const item of stores) syncUsedBytes(store, item.id);
}

/** Internal media/runtime sink. Scope is rechecked here, not trusted from the caller. */
export function writeLocalObject(
  store: Store,
  input: {
    storeId: string;
    environmentId: string;
    groupId: string;
    key: string;
    body: Buffer;
    contentType?: string;
  },
): { versionId: string; etag: string; size: number } {
  if (
    !uuid.test(input.storeId) || !uuid.test(input.environmentId) ||
    !uuid.test(input.groupId) || !objectKey.test(input.key)
  ) throw new Error("Object storage write is invalid");
  install(store);
  const item = row<StoreRow>(
    store.db,
    `SELECT * FROM platform_s3_stores WHERE id=? AND environment_id=? AND group_id=? AND backend='local' AND ${expirySql()}`,
    input.storeId,
    input.environmentId,
    input.groupId,
  );
  if (!item) throw new Error("Object store is unavailable in this group");
  return putObject(
    store,
    item,
    input.key,
    input.body,
    contentType(input.contentType ?? null),
  );
}

export async function execute(
  ctx: PlatformContext,
  domain: string,
  action: string,
  raw: Row,
): Promise<unknown> {
  if (domain !== "s3") throw new Error("Unsupported object storage domain");
  const groups = new Groups(ctx.store);
  if (action === "create") {
    if (!ctx.owner && raw.provider !== undefined) {
      throw new Error("Only an owner may configure an external S3 provider");
    }
    groups.assertActiveEnvironment(ctx.environmentId);
    const group = groups.get(ctx.groupId);
    if (!group || group.environmentId !== ctx.environmentId) {
      throw new Error("Group is unavailable in this environment");
    }
    const provider = providerConfig(ctx, raw.provider),
      now = Date.now(),
      id = randomUUID(),
      expiresAt = optionalTtl(raw.ttlMs);
    const item: StoreRow = {
      id,
      environment_id: ctx.environmentId,
      group_id: ctx.groupId,
      name: text(raw.name, "name"),
      backend: provider ? "s3" : "local",
      provider_secret: ctx.store.vault.encrypt({
        signingKey: randomBytes(32).toString("base64url"),
        ...(provider ?? {}),
      }),
      versioning: raw.versioning === false ? 0 : 1,
      quota_bytes: positive(
        raw.quotaBytes,
        "quotaBytes",
        maxStoreBytes,
        128 * 1024 * 1024,
      ),
      used_bytes: 0,
      expires_at: expiresAt,
      revision: 1,
      created_at: now,
      updated_at: now,
    };
    ctx.store.db.exec("SAVEPOINT platform_s3_create");
    try {
      ctx.store.db.prepare(
        "INSERT INTO platform_s3_stores(id,environment_id,group_id,name,backend,provider_secret,versioning,quota_bytes,used_bytes,expires_at,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        item.id,
        item.environment_id,
        item.group_id,
        item.name,
        item.backend,
        item.provider_secret,
        item.versioning,
        item.quota_bytes,
        0,
        item.expires_at,
        1,
        now,
        now,
      );
      groups.addMember(ctx.groupId, "s3-storage", id, "owned");
      ctx.store.db.exec("RELEASE SAVEPOINT platform_s3_create");
    } catch (error) {
      ctx.store.db.exec(
        "ROLLBACK TO SAVEPOINT platform_s3_create; RELEASE SAVEPOINT platform_s3_create",
      );
      throw error;
    }
    audit(ctx.store, "platform.s3.created", id, {
      backend: item.backend,
      name: item.name,
    });
    return summary(item, ctx.store);
  }
  if (action === "list") {
    return {
      stores: rows<StoreRow>(
        ctx.store.db,
        `SELECT * FROM platform_s3_stores WHERE environment_id=? AND group_id=? AND ${expirySql()} ORDER BY name`,
        ctx.environmentId,
        ctx.groupId,
      ).map((item) => summary(item, ctx.store)),
    };
  }
  const item = activeStore(ctx, raw, action);
  if (action === "get") return summary(item, ctx.store);
  if (action === "update") {
    if (!ctx.owner) {
      throw new Error("Only an owner may update object storage configuration");
    }
    const revision = expected(raw.expectedRevision),
      provider = raw.provider === undefined
        ? undefined
        : providerConfig(ctx, raw.provider),
      versioning = raw.versioning === undefined
        ? item.versioning
        : raw.versioning === true
        ? 1
        : raw.versioning === false
        ? 0
        : -1;
    if (versioning < 0) throw new Error("versioning is invalid");
    syncUsedBytes(ctx.store, item.id);
    const quotaBytes = positive(
      raw.quotaBytes,
      "quotaBytes",
      maxStoreBytes,
      item.quota_bytes,
    );
    if (quotaBytes < storageBytes(ctx.store, item.id)) {
      throw new Error("Object store quota cannot be below retained data");
    }
    const changed = ctx.store.db.prepare(
      "UPDATE platform_s3_stores SET provider_secret=?,backend=?,versioning=?,quota_bytes=?,expires_at=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?",
    ).run(
      provider === undefined ? item.provider_secret : ctx.store.vault.encrypt({
        signingKey: signingKey(ctx.store, item).toString("base64url"),
        ...provider,
      }),
      provider === undefined ? item.backend : "s3",
      versioning,
      quotaBytes,
      raw.ttlMs === undefined ? item.expires_at : optionalTtl(raw.ttlMs),
      Date.now(),
      item.id,
      revision,
    ).changes;
    if (changed !== 1) throw new Error("Object store revision conflict");
    const updated = activeStore(ctx, { storeId: item.id }, "get");
    audit(ctx.store, "platform.s3.updated", item.id, {});
    return summary(updated, ctx.store);
  }
  if (action === "deleteResource") {
    if (!ctx.owner) throw new Error("Only an owner may delete object storage");
    if (
      ctx.store.db.prepare(
        "DELETE FROM platform_s3_stores WHERE id=? AND revision=?",
      ).run(item.id, expected(raw.expectedRevision)).changes !== 1
    ) throw new Error("Object store revision conflict");
    ctx.store.db.prepare(
      "DELETE FROM platform_group_members WHERE group_id=? AND resource_kind='s3-storage' AND resource_id=?",
    ).run(item.group_id, item.id);
    audit(ctx.store, "platform.s3.deleted", item.id, {});
    return { deleted: true, id: item.id };
  }
  if (action === "listObjects") {
    const requestedPrefix = raw.prefix === undefined
      ? ""
      : typeof raw.prefix === "string"
      ? raw.prefix
      : "!";
    if (requestedPrefix === "!" || requestedPrefix.length > 768) {
      throw new Error("prefix is invalid");
    }
    return {
      objects: rows<ObjectRow>(
        ctx.store.db,
        "SELECT id,object_key,version_id,body,content_type,etag,size,is_current,deleted,created_at FROM platform_s3_objects WHERE store_id=? AND is_current=1 AND deleted=0 AND object_key LIKE ? ORDER BY object_key LIMIT ?",
        item.id,
        `${requestedPrefix}%`,
        positive(raw.limit, "limit", 1_000, 100),
      ).map((entry) => ({
        key: entry.object_key,
        versionId: entry.version_id,
        etag: entry.etag,
        size: entry.size,
        contentType: entry.content_type,
        createdAt: entry.created_at,
      })),
    };
  }
  if (action === "versions") {
    const key = text(raw.key, "key", objectKey);
    return {
      versions: rows<ObjectRow>(
        ctx.store.db,
        "SELECT id,object_key,version_id,body,content_type,etag,size,is_current,deleted,created_at FROM platform_s3_objects WHERE store_id=? AND object_key=? ORDER BY created_at DESC",
        item.id,
        key,
      ).map((entry) => ({
        versionId: entry.version_id,
        etag: entry.etag,
        size: entry.size,
        deleted: entry.deleted === 1,
        current: entry.is_current === 1,
        createdAt: entry.created_at,
      })),
    };
  }
  if (action === "presign") {
    const operation = signedOperation(raw.operation),
      key = operation === "list" ? "" : text(raw.key, "key", objectKey);
    const target = operation === "list"
      ? raw.prefix === undefined ? "" : text(raw.prefix, "prefix", objectPrefix)
      : operation === "get" && raw.versionId !== undefined
      ? item.backend === "s3"
        ? opaqueExternalId(raw.versionId, "versionId")
        : text(raw.versionId, "versionId", versionId)
      : "";
    if (item.backend === "s3") {
      const result = presignExternal(
        item,
        ctx.store,
        operation,
        key,
        target,
        raw,
      );
      audit(ctx.store, "platform.s3.presigned", item.id, {
        operation,
        key,
        target,
        backend: "s3",
      });
      return result;
    }
    const expires = String(
        Date.now() +
          positive(raw.expiresInMs, "expiresInMs", maxPresignMs, 15 * 60_000),
      ),
      method = methodFor(operation),
      uploadId = raw.uploadId === undefined
        ? ""
        : text(raw.uploadId, "uploadId", uuid),
      partNumber = raw.partNumber === undefined
        ? ""
        : String(positive(raw.partNumber, "partNumber", 10_000, 0));
    if (operation === "multipart-upload" && (!uploadId || !partNumber)) {
      throw new Error("multipart uploadId and partNumber are required");
    }
    if (operation === "multipart-complete" && !uploadId) {
      throw new Error("multipart uploadId is required");
    }
    const query = new URLSearchParams({
      op: operation,
      expires,
      signature: signature(
        signingKey(ctx.store, item),
        method,
        item.id,
        operation,
        key,
        uploadId,
        partNumber,
        expires,
        target,
      ),
    });
    if (uploadId) query.set("uploadId", uploadId);
    if (partNumber) query.set("partNumber", partNumber);
    if (operation === "list" && target) query.set("prefix", target);
    if (operation === "get" && target) query.set("versionId", target);
    const result = {
      method,
      urlPath: `${pathFor(item.id, key)}?${query.toString()}`,
      expiresAt: Number(expires),
    };
    audit(ctx.store, "platform.s3.presigned", item.id, {
      operation,
      key,
      target,
      backend: "local",
    });
    return result;
  }
  throw new Error("Unsupported object storage action");
}

export async function handleSignedRequest(
  store: Store,
  request: Request,
  storeId: string,
  rawKey = "",
): Promise<Response> {
  try {
    if (!uuid.test(storeId)) return new Response("Not found", { status: 404 });
    const item = row<StoreRow>(
      store.db,
      `SELECT * FROM platform_s3_stores WHERE id=? AND backend='local' AND ${expirySql()}`,
      storeId,
    );
    if (!item) return new Response("Not found", { status: 404 });
    const url = new URL(request.url),
      operation = signedOperation(url.searchParams.get("op")),
      expires = url.searchParams.get("expires") ?? "",
      uploadId = url.searchParams.get("uploadId") ?? "",
      partNumber = url.searchParams.get("partNumber") ?? "";
    if (
      !/^[0-9]{13,16}$/.test(expires) || Number(expires) <= Date.now() ||
      Number(expires) - Date.now() > maxPresignMs + 5_000
    ) return new Response("Signature expired", { status: 403 });
    const key = rawKey
      ? decodeURIComponent(rawKey).split("/").map((part) =>
        decodeURIComponent(part)
      ).join("/")
      : "";
    if (
      (operation === "list" && key) ||
      (operation !== "list" && !objectKey.test(key))
    ) return new Response("Object key is invalid", { status: 400 });
    const target = operation === "list"
      ? url.searchParams.get("prefix") ?? ""
      : operation === "get"
      ? url.searchParams.get("versionId") ?? ""
      : "";
    if (
      (operation === "list" && !objectPrefix.test(target)) ||
      (operation === "get" && target && !versionId.test(target))
    ) return new Response("Invalid signature", { status: 403 });
    const method = methodFor(operation);
    if (
      request.method.toUpperCase() !== method ||
      !equalSignature(
        url.searchParams.get("signature"),
        signature(
          signingKey(store, item),
          method,
          item.id,
          operation,
          key,
          uploadId,
          partNumber,
          expires,
          target,
        ),
      )
    ) return new Response("Invalid signature", { status: 403 });
    if (operation === "list") {
      const wantedPrefix = target;
      const objects = rows<ObjectRow>(
        store.db,
        "SELECT id,object_key,version_id,body,content_type,etag,size,is_current,deleted,created_at FROM platform_s3_objects WHERE store_id=? AND is_current=1 AND deleted=0 AND object_key LIKE ? ORDER BY object_key LIMIT 1000",
        item.id,
        `${wantedPrefix}%`,
      ).map((entry) => ({
        key: entry.object_key,
        versionId: entry.version_id,
        etag: entry.etag,
        size: entry.size,
        contentType: entry.content_type,
        createdAt: entry.created_at,
      }));
      audit(store, "platform.s3.listed", item.id, { count: objects.length });
      return Response.json({ name: item.name, prefix: wantedPrefix, objects });
    }
    if (operation === "get") {
      const requested = target || null;
      const entry = requested
        ? row<ObjectRow>(
          store.db,
          "SELECT id,object_key,version_id,body,content_type,etag,size,is_current,deleted,created_at FROM platform_s3_objects WHERE store_id=? AND object_key=? AND version_id=?",
          item.id,
          key,
          requested,
        )
        : row<ObjectRow>(
          store.db,
          "SELECT id,object_key,version_id,body,content_type,etag,size,is_current,deleted,created_at FROM platform_s3_objects WHERE store_id=? AND object_key=? AND is_current=1",
          item.id,
          key,
        );
      if (!entry || entry.deleted === 1) {
        return new Response("Not found", { status: 404 });
      }
      audit(store, "platform.s3.downloaded", item.id, {
        key,
        versionId: entry.version_id,
      });
      return new Response(Uint8Array.from(toBuffer(entry.body)), {
        headers: {
          "content-type": entry.content_type,
          etag: `\"${entry.etag}\"`,
          "x-knotplane-version-id": entry.version_id,
          "cache-control": "private, no-store",
        },
      });
    }
    if (operation === "put") {
      const current = row<ObjectRow>(
        store.db,
        "SELECT id,object_key,version_id,body,content_type,etag,size,is_current,deleted,created_at FROM platform_s3_objects WHERE store_id=? AND object_key=? AND is_current=1",
        item.id,
        key,
      );
      const maximum = Math.min(
        maxObjectBytes,
        item.quota_bytes - storageBytes(store, item.id) +
          (item.versioning === 0 && current ? current.size : 0),
      );
      const body = await readRequestBody(
        request,
        Math.max(0, maximum),
        "Object",
      );
      const result = putObject(
        store,
        item,
        key,
        body,
        contentType(request.headers.get("content-type")),
      );
      audit(store, "platform.s3.uploaded", item.id, {
        key,
        versionId: result.versionId,
        size: result.size,
      });
      return Response.json(result, {
        status: 201,
        headers: {
          etag: `\"${result.etag}\"`,
          "x-knotplane-version-id": result.versionId,
        },
      });
    }
    if (operation === "delete") {
      const result = deleteObject(store, item, key);
      audit(store, "platform.s3.deleted", item.id, { key, ...result });
      return new Response(null, {
        status: 204,
        headers: result.versionId
          ? { "x-knotplane-version-id": result.versionId }
          : {},
      });
    }
    if (operation === "multipart-create") {
      const id = randomUUID(), expiresAt = Date.now() + 60 * 60_000;
      store.db.prepare(
        "INSERT INTO platform_s3_multipart_uploads(id,store_id,object_key,content_type,expires_at,created_at) VALUES(?,?,?,?,?,?)",
      ).run(
        id,
        item.id,
        key,
        contentType(request.headers.get("content-type")),
        expiresAt,
        Date.now(),
      );
      audit(store, "platform.s3.multipart.created", item.id, {
        key,
        uploadId: id,
      });
      return Response.json({ uploadId: id, expiresAt }, { status: 201 });
    }
    const upload = row<
      {
        id: string;
        object_key: string;
        content_type: string;
        expires_at: number;
      }
    >(
      store.db,
      "SELECT id,object_key,content_type,expires_at FROM platform_s3_multipart_uploads WHERE id=? AND store_id=?",
      uploadId,
      item.id,
    );
    if (
      !upload || upload.object_key !== key || upload.expires_at <= Date.now()
    ) return new Response("Upload not found", { status: 404 });
    if (operation === "multipart-upload") {
      const number = Number(partNumber);
      if (!Number.isSafeInteger(number) || number < 1 || number > 10_000) {
        return new Response("Invalid part number", { status: 400 });
      }
      const prior = row<{ size: number }>(
        store.db,
        "SELECT size FROM platform_s3_multipart_parts WHERE upload_id=? AND part_number=?",
        uploadId,
        number,
      );
      const maximum = Math.min(
        maxObjectBytes,
        item.quota_bytes - storageBytes(store, item.id) + (prior?.size ?? 0),
      );
      const body = await readRequestBody(request, Math.max(0, maximum), "Part");
      const etag = hash(body);
      store.db.exec("SAVEPOINT platform_s3_multipart_part");
      try {
        store.db.prepare(
          "INSERT INTO platform_s3_multipart_parts(upload_id,part_number,body,etag,size,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(upload_id,part_number) DO UPDATE SET body=excluded.body,etag=excluded.etag,size=excluded.size,created_at=excluded.created_at",
        ).run(uploadId, number, body, etag, body.length, Date.now());
        syncUsedBytes(store, item.id);
        store.db.exec("RELEASE SAVEPOINT platform_s3_multipart_part");
      } catch (error) {
        store.db.exec(
          "ROLLBACK TO SAVEPOINT platform_s3_multipart_part; RELEASE SAVEPOINT platform_s3_multipart_part",
        );
        throw error;
      }
      audit(store, "platform.s3.multipart.part", item.id, {
        key,
        uploadId,
        partNumber: number,
        size: body.length,
      });
      return Response.json({ partNumber: number, etag }, {
        status: 201,
        headers: { etag: `\"${etag}\"` },
      });
    }
    const parts = rows<{ part_number: number; body: Uint8Array; size: number }>(
      store.db,
      "SELECT part_number,body,size FROM platform_s3_multipart_parts WHERE upload_id=? ORDER BY part_number",
      uploadId,
    );
    if (!parts.length) {
      return new Response("Upload has no parts", { status: 409 });
    }
    const stagedBytes = parts.reduce((total, part) => total + part.size, 0);
    if (stagedBytes > maxObjectBytes) {
      return new Response("Object exceeds the 64 MiB upload limit", {
        status: 413,
      });
    }
    const body = Buffer.concat(
      parts.map((part) => toBuffer(part.body)),
      stagedBytes,
    );
    const result = putObject(
      store,
      item,
      key,
      body,
      upload.content_type,
      stagedBytes,
      uploadId,
    );
    audit(store, "platform.s3.multipart.completed", item.id, {
      key,
      uploadId,
      versionId: result.versionId,
      size: result.size,
    });
    return Response.json(result, { status: 201 });
  } catch (failure) {
    const message = failure instanceof Error
      ? failure.message
      : "Object storage request failed";
    const status = /quota|exceeds|too large/.test(message)
      ? 413
      : /invalid|required|must/.test(message)
      ? 400
      : 500;
    return new Response(
      status === 500 ? "Object storage request failed" : message,
      { status },
    );
  }
}

export async function tick(deps: PlatformDeps): Promise<void> {
  const now = Date.now();
  const expired = rows<{ id: string; group_id: string }>(
    deps.store.db,
    "SELECT id,group_id FROM platform_s3_stores WHERE expires_at IS NOT NULL AND expires_at <= ?",
    now,
  );
  const expiredUploads = rows<{ store_id: string }>(
    deps.store.db,
    "SELECT DISTINCT store_id FROM platform_s3_multipart_uploads WHERE expires_at <= ?",
    now,
  );
  deps.store.db.exec("SAVEPOINT platform_s3_expiry");
  try {
    deps.store.db.prepare(
      "DELETE FROM platform_s3_multipart_uploads WHERE expires_at <= ?",
    ).run(now);
    for (const item of expiredUploads) syncUsedBytes(deps.store, item.store_id);
    deps.store.db.prepare(
      "DELETE FROM platform_s3_stores WHERE expires_at IS NOT NULL AND expires_at <= ?",
    ).run(now);
    for (const item of expired) {
      deps.store.db.prepare(
        "DELETE FROM platform_group_members WHERE group_id=? AND resource_kind='s3-storage' AND resource_id=?",
      ).run(item.group_id, item.id);
    }
    deps.store.db.exec("RELEASE SAVEPOINT platform_s3_expiry");
  } catch (error) {
    deps.store.db.exec(
      "ROLLBACK TO SAVEPOINT platform_s3_expiry; RELEASE SAVEPOINT platform_s3_expiry",
    );
    throw error;
  }
}

export function cleanupGroup(store: Store, groupId: string): void {
  if (!uuid.test(groupId)) throw new Error("Group is invalid");
  const ids = rows<{ id: string }>(
    store.db,
    "SELECT id FROM platform_s3_stores WHERE group_id=?",
    groupId,
  ).map((item) => item.id);
  store.db.exec("SAVEPOINT platform_s3_group_cleanup");
  try {
    for (const id of ids) {
      store.db.prepare(
        "DELETE FROM platform_s3_stores WHERE id=? AND group_id=?",
      ).run(id, groupId);
    }
    store.db.prepare(
      "DELETE FROM platform_group_members WHERE group_id=? AND resource_kind='s3-storage'",
    ).run(groupId);
    store.db.exec("RELEASE SAVEPOINT platform_s3_group_cleanup");
  } catch (error) {
    store.db.exec(
      "ROLLBACK TO SAVEPOINT platform_s3_group_cleanup; RELEASE SAVEPOINT platform_s3_group_cleanup",
    );
    throw error;
  }
}
