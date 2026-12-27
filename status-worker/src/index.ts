import {
  parsePublicStatus,
  statusHeaders,
  statusHtml,
  type PublicStatus,
} from "../../src/status/public.ts";

/** The maximum age for a snapshot to be presented as current. */
export const staleAfterMs = 3 * 60_000;
/** A status page stops serving a snapshot after this age. */
export const discardAfterMs = 60 * 60_000;
// 100 maximum-length names can expand substantially after JSON escaping.
export const maxSnapshotBytes = 96 * 1024;
export const mirrorObjectKey = "latest.json";

export interface R2ObjectBody {
  /** Quoted HTTP ETag, suitable for an If-Match header. */
  httpEtag: string;
  text(): Promise<string>;
}

export interface R2Bucket {
  get(key: string): Promise<R2ObjectBody | null>;
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string }; onlyIf?: Headers }): Promise<unknown | null>;
  delete(key: string): Promise<unknown>;
}

export interface StatusWorkerEnv {
  /** Deploy-time configuration. This Worker never accepts a source URL from a request. */
  STATUS_SNAPSHOT_URL: string;
  STATUS_SNAPSHOTS: R2Bucket;
}

interface StoredSnapshot {
  sourceUrl: string;
  retrievedAt: number;
  failedAt: number | null;
  snapshot: PublicStatus;
}

function validSourceUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  // The configured source is intentionally a public hostname, never a local
  // address. This narrows the blast radius of a mistaken deployment setting.
  const ipLiteral = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":");
  if (
    url.protocol !== "https:" || url.username || url.password || url.port ||
    url.search || url.hash || host === "localhost" || !host.includes(".") || ipLiteral ||
    !/^\/status\/[a-f0-9]{32}\/snapshot\.json$/.test(url.pathname)
  ) return null;
  return url.toString();
}

function storedSnapshot(value: unknown): StoredSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 4 || typeof record.sourceUrl !== "string" ||
    typeof record.retrievedAt !== "number" || !Number.isInteger(record.retrievedAt) ||
    !Number.isSafeInteger(record.retrievedAt) || record.retrievedAt <= 0 ||
    (record.failedAt !== null && (typeof record.failedAt !== "number" ||
      !Number.isInteger(record.failedAt) || !Number.isSafeInteger(record.failedAt) ||
      record.failedAt < record.retrievedAt))) return null;
  const sourceUrl = validSourceUrl(record.sourceUrl);
  const snapshot = parsePublicStatus(record.snapshot);
  return sourceUrl && snapshot ? {
    sourceUrl,
    retrievedAt: record.retrievedAt,
    failedAt: record.failedAt as number | null,
    snapshot,
  } : null;
}

type StoredRead = { record: StoredSnapshot | null; httpEtag: string | null };

async function readStored(bucket: R2Bucket): Promise<StoredRead> {
  const object = await bucket.get(mirrorObjectKey);
  if (!object) return { record: null, httpEtag: null };
  try {
    return { record: storedSnapshot(JSON.parse(await object.text())), httpEtag: object.httpEtag };
  } catch {
    return { record: null, httpEtag: object.httpEtag };
  }
}

function onlyVersion(httpEtag: string | null): Headers {
  return new Headers(httpEtag ? { "If-Match": httpEtag } : { "If-None-Match": "*" });
}

async function recordFailure(env: StatusWorkerEnv, sourceUrl: string, now: number, prior: StoredRead): Promise<void> {
  if (!prior.record || prior.record.sourceUrl !== sourceUrl) return;
  await env.STATUS_SNAPSHOTS.put(mirrorObjectKey, JSON.stringify({ ...prior.record, failedAt: now }), {
    httpMetadata: { contentType: "application/json" },
    onlyIf: onlyVersion(prior.httpEtag),
  });
}

async function markUnpublished(env: StatusWorkerEnv, prior: StoredRead): Promise<"unpublished" | "retained"> {
  const marker = JSON.stringify({ withdrawn: crypto.randomUUID() });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // The withdrawal must replace exactly the object that this run observed.
      // A delayed 404 must never hide a later successful mirror.
      const written = await env.STATUS_SNAPSHOTS.put(mirrorObjectKey, marker, {
        httpMetadata: { contentType: "application/json" },
        onlyIf: onlyVersion(prior.httpEtag),
      });
      // A null result is a checked conflict, not a storage outage. A newer
      // mirror owns the object and must remain visible.
      return written === null ? "retained" : "unpublished";
    } catch {
      // Retry the same conditional replacement once before considering the
      // fail-closed fallback below.
    }
  }
  try {
    const current = await readStored(env.STATUS_SNAPSHOTS);
    if (current.httpEtag !== prior.httpEtag) return "retained";
    if (current.httpEtag === null) return "unpublished";
    // R2 has no conditional delete. This final best-effort deletion can race
    // with another writer after the read, so it is only used after conditional
    // writes repeatedly fail and preserving revoked content is the greater risk.
    await env.STATUS_SNAPSHOTS.delete(mirrorObjectKey);
    return "unpublished";
  } catch {
    // A complete R2 failure cannot revoke cached content from this Worker.
    return "retained";
  }
}

function unavailableResponse(): Response {
  return new Response("Status is temporarily unavailable.", {
    status: 503,
    headers: { ...statusHeaders(), "retry-after": "60" },
  });
}

async function responseJson(response: Response): Promise<unknown> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxSnapshotBytes) {
    throw new Error("Snapshot exceeds the size limit");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Snapshot has no response body");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > maxSnapshotBytes) throw new Error("Snapshot exceeds the size limit");
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(body));
}

/** Fetch one configured public snapshot and atomically replace the private cache. */
export async function mirrorSnapshot(
  env: StatusWorkerEnv,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
): Promise<"updated" | "unpublished" | "retained" | "invalid-configuration" | "invalid-snapshot"> {
  const sourceUrl = validSourceUrl(env.STATUS_SNAPSHOT_URL);
  if (!sourceUrl) return "invalid-configuration";
  let prior: StoredRead;
  try {
    // Capture the version before any network wait. Every later mutation is
    // conditional on this exact object, preventing delayed cron runs from
    // reviving data that a newer run withdrew.
    prior = await readStored(env.STATUS_SNAPSHOTS);
  } catch {
    return "retained";
  }
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 2_000);
  let response: Response;
  try {
    response = await fetcher(sourceUrl, {
      method: "GET",
      redirect: "error",
      headers: { accept: "application/json" },
      signal: abort.signal,
    });
    if ([401, 403, 404, 410].includes(response.status)) {
      return markUnpublished(env, prior);
    }
    if (!response.ok) throw new Error("Snapshot request failed");
    let raw: unknown;
    try {
      raw = await responseJson(response);
    } catch {
      try { await recordFailure(env, sourceUrl, now, prior); } catch {}
      return "invalid-snapshot";
    }
    const snapshot = parsePublicStatus(raw);
    if (!snapshot) {
      try { await recordFailure(env, sourceUrl, now, prior); } catch {}
      return "invalid-snapshot";
    }
    // The source must advance generatedAt. Repeated old payloads cannot keep
    // a normally-presented page alive indefinitely.
    if (prior.record && prior.record.sourceUrl === sourceUrl && snapshot.generatedAt <= prior.record.snapshot.generatedAt) {
      return "updated";
    }
    // The remote clock must not create a future freshness window. Conversely,
    // an already-old first snapshot must not be presented as newly observed.
    const retrievedAt = snapshot.generatedAt <= now
      ? Math.max(1, snapshot.generatedAt)
      : now;
    const record: StoredSnapshot = { sourceUrl, retrievedAt, failedAt: null, snapshot };
    const written = await env.STATUS_SNAPSHOTS.put(mirrorObjectKey, JSON.stringify(record), {
      httpMetadata: { contentType: "application/json" },
      onlyIf: onlyVersion(prior.httpEtag),
    });
    if (written === null) return "retained";
    return "updated";
  } catch {
    try { await recordFailure(env, sourceUrl, now, prior); } catch {}
    return "retained";
  } finally {
    // Do not clear this until streaming the body has completed.
    clearTimeout(timeout);
  }
}

export async function statusPage(env: StatusWorkerEnv, now = Date.now()): Promise<Response> {
  const sourceUrl = validSourceUrl(env.STATUS_SNAPSHOT_URL);
  if (!sourceUrl) return unavailableResponse();
  let record: StoredSnapshot | null;
  try {
    record = (await readStored(env.STATUS_SNAPSHOTS)).record;
  } catch {
    return unavailableResponse();
  }
  // A record created under a previous deploy-time URL must never be reused.
  if (!record || record.sourceUrl !== sourceUrl || record.retrievedAt > now) return unavailableResponse();
  const age = now - record.retrievedAt;
  if (age > discardAfterMs) return unavailableResponse();
  return new Response(statusHtml(record.snapshot, record.failedAt !== null || age > staleAfterMs), {
    headers: statusHeaders(),
  });
}

const worker = {
  fetch(request: Request, env: StatusWorkerEnv): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") return Promise.resolve(new Response("Method not allowed", { status: 405 }));
    const path = new URL(request.url).pathname;
    if (path !== "/") return Promise.resolve(new Response("Not found", { status: 404 }));
    return statusPage(env);
  },
  async scheduled(_controller: unknown, env: StatusWorkerEnv): Promise<void> {
    await mirrorSnapshot(env);
  },
};

export default worker;
