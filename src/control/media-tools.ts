import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { Groups } from "./groups.ts";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";
import { writeLocalObject } from "./s3-storage.ts";
import type { Store } from "./store.ts";

const uuid = /^[0-9a-f-]{36}$/i,
  key = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9][A-Za-z0-9._/-]{0,767}$/;
const maxSource = 4 * 1024 * 1024, maxResult = 8 * 1024 * 1024;
/** Covers DNS and every byte of the credential-free source fetch. */
export const browserFetchDeadlineMs = 6_000;
type Row = Record<string, unknown>;
type LocalStore = {
  id: string;
  group_id: string;
  environment_id: string;
  quota_bytes: number;
  used_bytes: number;
};
type ObjectRow = {
  object_key: string;
  version_id: string;
  body: Uint8Array;
  content_type: string;
  size: number;
  deleted: number;
};
const obj = (v: unknown): Row => {
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    throw new Error("Media input must be an object");
  }
  return v as Row;
};
const text = (v: unknown, n: string, p = key): string => {
  if (typeof v !== "string" || !p.test(v)) throw new Error(`${n} is invalid`);
  return v;
};
const integer = (v: unknown, n: string, f: number, max: number): number => {
  if (v === undefined) return f;
  if (!Number.isInteger(v) || Number(v) < 1 || Number(v) > max) {
    throw new Error(`${n} is invalid`);
  }
  return Number(v);
};
const digest = (v: unknown): string =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
const typeFor = (format: string) =>
  format === "pdf" ? "application/pdf" : `image/${format}`;
function audit(store: Store, action: string, target: string, detail: Row) {
  store.db.prepare(
    "INSERT INTO audit_events(id,actor,action,target_id,detail,created_at) VALUES(?,'platform',?,?,?,?)",
  ).run(randomUUID(), action, target, JSON.stringify(detail), Date.now());
}
function storage(ctx: PlatformContext, input: Row): LocalStore {
  const id = text(input.storeId, "storeId", uuid);
  const item = ctx.store.db.prepare(
    "SELECT id,group_id,environment_id,quota_bytes,used_bytes FROM platform_s3_stores WHERE id=? AND group_id=? AND environment_id=? AND backend='local' AND (expires_at IS NULL OR expires_at>?)",
  ).get(id, ctx.groupId, ctx.environmentId, Date.now()) as
    | LocalStore
    | undefined;
  if (!item) throw new Error("A local object store in this Group is required");
  return item;
}
function source(
  store: Store,
  item: LocalStore,
  input: Row,
  browser: boolean,
): ObjectRow {
  const sourceKey = text(input.sourceKey, "sourceKey");
  const value = store.db.prepare(
    "SELECT object_key,version_id,body,content_type,size,deleted FROM platform_s3_objects WHERE store_id=? AND object_key=? AND is_current=1",
  ).get(item.id, sourceKey) as ObjectRow | undefined;
  if (!value || value.deleted || value.size < 1 || value.size > maxSource) {
    throw new Error("Source object is unavailable or exceeds 4 MiB");
  }
  if (
    browser
      ? !/^text\/(html|plain)(;|$)/i.test(value.content_type)
      : !/^image\/(png|jpeg|webp|avif|gif|tiff)(;|$)/i.test(value.content_type)
  ) {
    throw new Error(
      browser
        ? "Browser source must be static HTML"
        : "Image source is unsupported",
    );
  }
  return value;
}
type CachedArtifact = {
  artifact_key: string;
  artifact_version_id: string;
  content_type: string;
  size: number;
};
function cachedArtifact(
  store: Store,
  storeId: string,
  inputHash: string,
): CachedArtifact | undefined {
  return store.db.prepare(
    "SELECT a.artifact_key,a.artifact_version_id,o.content_type,o.size FROM platform_media_artifacts a JOIN platform_s3_objects o ON o.store_id=a.store_id AND o.object_key=a.artifact_key AND o.version_id=a.artifact_version_id WHERE a.store_id=? AND a.input_hash=? AND o.deleted=0",
  ).get(storeId, inputHash) as CachedArtifact | undefined;
}
function cachedResponse(
  store: Store,
  storeId: string,
  inputHash: string,
): {
  key: string;
  versionId: string;
  contentType: string;
  bytes: number;
  cached: true;
} | null {
  const hit = cachedArtifact(store, storeId, inputHash);
  if (!hit) return null;
  store.db.prepare(
    "UPDATE platform_media_artifacts SET last_used_at=? WHERE store_id=? AND input_hash=?",
  ).run(Date.now(), storeId, inputHash);
  return {
    key: hit.artifact_key,
    versionId: hit.artifact_version_id,
    contentType: hit.content_type,
    bytes: hit.size,
    cached: true,
  };
}
function origin(value: unknown): string {
  if (typeof value !== "string") throw new Error("url is invalid");
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error("url is invalid");
  }
  if (
    u.protocol !== "https:" || u.port && u.port !== "443" || u.username ||
    u.password || u.hash
  ) {
    throw new Error("url must be HTTPS without credentials or fragments");
  }
  const allowed = (process.env.KNOTPLANE_BROWSER_ALLOWED_ORIGINS ?? "").split(
    ",",
  ).map((x) => x.trim()).filter(Boolean);
  if (!allowed.includes(u.origin)) {
    throw new Error("Browser URL origin is not allowlisted");
  }
  return u.toString();
}
/** Deliberately accept only globally-routable IPv4.  Browser URL fetching is
 * optional; rejecting IPv6 and special-use IPv4 is safer than guessing. */
export function isGlobalIpv4(address: string): boolean {
  const p = address.split(".").map(Number);
  if (
    p.length !== 4 ||
    !p.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
  ) return false;
  const [a, b] = p as [number, number, number, number];
  return a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 0 || b === 168)) &&
    !(a === 198 && (b === 18 || b === 19 || b === 51)) &&
    !(a === 203 && b === 0);
}
export function withinDeadline<T>(
  task: () => Promise<T>,
  deadline: number,
  message: string,
): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.reject(new Error(message));
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), remaining);
    void task().then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
async function fetchStatic(urlText: string): Promise<Buffer> {
  const url = new URL(urlText), deadline = Date.now() + browserFetchDeadlineMs,
    timeoutMessage = "Browser URL fetch timed out",
    resolved = await withinDeadline(() => lookup(url.hostname, {
      all: true,
      verbatim: true,
      family: 4,
    }), deadline, timeoutMessage);
  if (
    !resolved.length || resolved.some((item) => !isGlobalIpv4(item.address))
  ) throw new Error("Browser URL resolves to a private address");
  const chosen = resolved[0]!;
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(timeoutMessage);
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (callback: (value: any) => void, value: any) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      callback(value);
    };
    const req = httpsRequest({
      protocol: "https:",
      hostname: url.hostname,
      port: 443,
      path: url.pathname + url.search,
      method: "GET",
      headers: {
        accept: "text/html, text/plain;q=0.9",
        "user-agent": "KnotplaneMedia/1",
        "accept-encoding": "identity",
      },
      lookup: (_host, _options, callback) =>
        callback(null, chosen.address, chosen.family),
      family: chosen.family,
      agent: false,
    }, (res) => {
      if ((res.statusCode ?? 500) !== 200) {
        res.resume();
        finish(reject,
          new Error(
            "Browser URL must return one static 200 response without redirects",
          ),
        );
        return;
      }
      if (
        !/^text\/(html|plain)(;|$)/i.test(
          String(res.headers["content-type"] ?? ""),
        )
      ) {
        res.resume();
        finish(reject, new Error("Browser URL must return static HTML"));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk) => {
        const part = Buffer.from(chunk);
        total += part.length;
        if (total > maxSource) {
          req.destroy(new Error("Browser document exceeds 4 MiB"));
          return;
        }
        chunks.push(part);
      });
      res.on("end", () => finish(resolve, Buffer.concat(chunks)));
    });
    timer = setTimeout(
      () => req.destroy(new Error(timeoutMessage)),
      remaining,
    );
    req.setTimeout(remaining, () => req.destroy(new Error(timeoutMessage)));
    req.once("error", (error) => finish(reject, error));
    req.end();
  });
}

export function install(store: Store) {
  store.db.exec(
    "CREATE TABLE IF NOT EXISTS platform_media_artifacts(id TEXT PRIMARY KEY,environment_id TEXT NOT NULL,group_id TEXT NOT NULL,store_id TEXT NOT NULL,input_hash TEXT NOT NULL,source_version_id TEXT NOT NULL,artifact_key TEXT NOT NULL,artifact_version_id TEXT NOT NULL,kind TEXT NOT NULL,created_at INTEGER NOT NULL,last_used_at INTEGER NOT NULL,UNIQUE(store_id,input_hash)); CREATE INDEX IF NOT EXISTS platform_media_artifacts_scope ON platform_media_artifacts(environment_id,group_id,last_used_at);",
  );
}
export async function execute(
  ctx: PlatformContext,
  domain: string,
  action: string,
  raw: Row,
): Promise<unknown> {
  const image = domain === "images" && action === "transform",
    browser = domain === "browser" &&
      (action === "capture" || action === "pdf");
  if (!image && !browser) throw new Error("Unsupported media action");
  install(ctx.store);
  const group = new Groups(ctx.store).get(ctx.groupId);
  if (
    !group || group.environmentId !== ctx.environmentId ||
    group.state !== "active"
  ) throw new Error("Group is unavailable in this environment");
  const input = obj(raw),
    item = storage(ctx, input),
    format = browser && action === "pdf" ? "pdf" : text(
      input.format ?? (browser ? "png" : "webp"),
      "format",
      /^(png|jpeg|webp|avif)$/,
    );
  if (image && !["png", "jpeg", "webp", "avif"].includes(format)) {
    throw new Error("format is invalid");
  }
  if (browser && !["png", "jpeg", "webp", "pdf"].includes(format)) {
    throw new Error("format is invalid");
  }
  const url = browser ? origin(input.url) : undefined;
  const save = (objectKey: string, body: Buffer, contentType: string) =>
    writeLocalObject(ctx.store, {
      storeId: item.id,
      environmentId: ctx.environmentId,
      groupId: ctx.groupId,
      key: objectKey,
      body,
      contentType,
    });
  if (browser && input.sourceKey === undefined) {
    const body = await fetchStatic(url!);
    const current = new Groups(ctx.store).get(ctx.groupId);
    if (
      !current || current.environmentId !== ctx.environmentId ||
      current.state !== "active"
    ) {
      throw new Error("Group became unavailable while fetching browser HTML");
    }
    storage(ctx, input);
    const fetchedKey = `media/sources/${
      digest({ url, body: body.toString("base64url") }).slice(0, 48)
    }.html`;
    const prior = ctx.store.db.prepare(
      "SELECT etag FROM platform_s3_objects WHERE store_id=? AND object_key=? AND is_current=1 AND deleted=0",
    ).get(item.id, fetchedKey) as { etag: string } | undefined;
    const fetchedEtag = createHash("sha256").update(body).digest("hex");
    if (!prior || prior.etag !== fetchedEtag) {
      save(fetchedKey, body, "text/html; charset=utf-8");
    }
    input.sourceKey = fetchedKey;
  }
  const original = source(ctx.store, item, input, browser),
    width = integer(input.width, "width", browser ? 1280 : 1024, 4096),
    height = integer(input.height, "height", browser ? 720 : 1024, 4096),
    quality = integer(input.quality, "quality", 82, 100),
    fit = input.fit === undefined
      ? "inside"
      : text(input.fit, "fit", /^(cover|contain|inside|outside)$/);
  const resultKey = input.resultKey === undefined
    ? `media/results/${
      digest({
        source: original.version_id,
        format,
        width,
        height,
        quality,
        fit,
        url,
      }).slice(0, 48)
    }.${format === "jpeg" ? "jpg" : format}`
    : text(input.resultKey, "resultKey");
  if (!resultKey.startsWith("media/results/")) {
    throw new Error(
      "resultKey must stay in the reserved media/results/ prefix",
    );
  }
  if (resultKey === original.object_key) {
    throw new Error("resultKey must not overwrite the source object");
  }
  const inputHash = digest({
    source: original.version_id,
    format,
    width,
    height,
    quality,
    fit,
    url,
    resultKey,
    kind: browser ? "browser" : "image",
  });
  const cached = cachedResponse(ctx.store, item.id, inputHash);
  if (cached) return cached;
  const result = await ctx.agent.platform(
    "media",
    image ? "transform" : action,
    {
      instanceId: ctx.store.instanceId(),
      groupId: ctx.groupId,
      operationId: randomUUID(),
      kind: browser ? "browser" : "image",
      input: Buffer.from(original.body).toString("base64url"),
      format,
      width,
      height,
      quality,
      fit,
      ...(url ? { url } : {}),
    },
  ) as Row;
  if (
    typeof result.body !== "string" || typeof result.contentType !== "string"
  ) throw new Error("Media worker returned invalid output");
  const bytes = Buffer.from(result.body, "base64url");
  if (
    !bytes.length || bytes.length > maxResult ||
    bytes.toString("base64url") !== result.body ||
    result.contentType !== typeFor(format)
  ) throw new Error("Media worker returned invalid output");
  const currentGroup = new Groups(ctx.store).get(ctx.groupId);
  if (
    !currentGroup || currentGroup.environmentId !== ctx.environmentId ||
    currentGroup.state !== "active"
  ) throw new Error("Group became unavailable while rendering media");
  let saved: { versionId: string; etag: string; size: number };
  ctx.store.db.exec("SAVEPOINT media_result");
  try {
    // A second cache read closes the await race: a concurrent renderer that
    // won while this worker ran is returned without creating another version.
    const winner = cachedResponse(ctx.store, item.id, inputHash);
    if (winner) {
      ctx.store.db.exec("RELEASE SAVEPOINT media_result");
      return winner;
    }
    // Never claim or replace an existing object merely because it sits under
    // the reserved prefix. Only a deleted old cache record may be recreated.
    const occupied = ctx.store.db.prepare(
      "SELECT 1 FROM platform_s3_objects WHERE store_id=? AND object_key=? AND is_current=1 AND deleted=0",
    ).get(item.id, resultKey);
    if (occupied) throw new Error("resultKey is already occupied");
    storage(ctx, input);
    saved = save(resultKey, bytes, result.contentType);
    const now = Date.now();
    ctx.store.db.prepare(
      "DELETE FROM platform_media_artifacts WHERE store_id=? AND input_hash=?",
    ).run(item.id, inputHash);
    ctx.store.db.prepare(
      "INSERT INTO platform_media_artifacts(id,environment_id,group_id,store_id,input_hash,source_version_id,artifact_key,artifact_version_id,kind,created_at,last_used_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      randomUUID(),
      ctx.environmentId,
      ctx.groupId,
      item.id,
      inputHash,
      original.version_id,
      resultKey,
      saved.versionId,
      browser ? "browser" : "image",
      now,
      now,
    );
    ctx.store.db.exec("RELEASE SAVEPOINT media_result");
  } catch (error) {
    ctx.store.db.exec(
      "ROLLBACK TO SAVEPOINT media_result; RELEASE SAVEPOINT media_result",
    );
    throw error;
  }
  audit(
    ctx.store,
    browser ? "platform.browser.rendered" : "platform.images.transformed",
    item.id,
    { sourceVersionId: original.version_id, bytes: saved.size, format },
  );
  return {
    key: resultKey,
    versionId: saved.versionId,
    contentType: result.contentType,
    bytes: saved.size,
    cached: false,
  };
}
export async function tick(deps: PlatformDeps) {
  install(deps.store);
  deps.store.db.prepare(
    "DELETE FROM platform_media_artifacts WHERE last_used_at<?",
  ).run(Date.now() - 7 * 24 * 60 * 60_000);
}
export function removeGroup(store: Store, groupId: string) {
  if (!uuid.test(groupId)) throw new Error("Group is invalid");
  install(store);
  store.db.prepare("DELETE FROM platform_media_artifacts WHERE group_id=?").run(
    groupId,
  );
}
