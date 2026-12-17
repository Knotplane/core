import { createHmac, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { isIP } from "node:net";

/** Configuration is supplied only by the Agent over the private Docker API. */
export type RoutePolicyProxyConfig = {
  serviceId: string;
  backendHost: string;
  backendPort: number;
  signingKey: string;
  /** Docker IPs of this Knotplane ingress on the service environment network. */
  trustedIngressIps?: string[];
  policies: Array<{
    id: string;
    pathPrefix: string;
    mode: "public" | "member";
    rateLimit?: {
      limit: number;
      windowSeconds: number;
      key: "ip" | "token" | "user";
    };
    cache?: { ttlSeconds: number; epoch: number };
    /** Detects .env and .git paths by default. Blocking requires an explicit opt-in. */
    sensitivePathAction?: "block";
    /** Disabled unless an explicit positive per-policy limit is supplied. */
    maxConcurrentRequests?: number;
  }>;
};

type AccessToken = {
  policyId: string;
  userId: string;
  expiresAt: number;
  tokenId: string;
};
type CacheEntry = {
  expiresAt: number;
  status: number;
  headers: http.OutgoingHttpHeaders;
  body: Buffer;
};
const requestLimit = 8 * 1024 * 1024;
const cacheLimit = 2 * 1024 * 1024;
// These live in a small, per-service proxy. Bound both maps so a public route
// cannot turn arbitrary paths or rate-limit identities into unbounded memory.
const cacheEntryLimit = 1_024;
const counterLimit = 10_000;

function noHop(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const output: http.OutgoingHttpHeaders = { ...headers };
  const connection = typeof output.connection === "string"
    ? output.connection.split(",")
    : [];
  for (
    const name of [
      "connection",
      "keep-alive",
      "proxy-authenticate",
      "proxy-authorization",
      "te",
      "trailer",
      "transfer-encoding",
      "upgrade",
      ...connection,
    ]
  ) delete output[name.trim().toLowerCase()];
  return output;
}

function tokenFrom(
  request: http.IncomingMessage,
  key: string,
): AccessToken | null {
  const value = request.headers.authorization;
  if (typeof value !== "string" || !value.startsWith("Bearer kp_route_")) {
    return null;
  }
  const raw = value.slice("Bearer kp_route_".length);
  const dot = raw.lastIndexOf(".");
  if (dot < 1) return null;
  const encoded = raw.slice(0, dot), signature = raw.slice(dot + 1);
  const expected = createHmac("sha256", key).update(encoded).digest(
    "base64url",
  );
  if (!/^[A-Za-z0-9_-]{43}$/.test(signature)) return null;
  const supplied = Buffer.from(signature, "base64url");
  const expectedBytes = Buffer.from(expected, "base64url");
  if (
    supplied.length !== expectedBytes.length ||
    !timingSafeEqual(supplied, expectedBytes)
  ) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as AccessToken;
    if (
      !parsed || typeof parsed.policyId !== "string" ||
      typeof parsed.userId !== "string" || typeof parsed.tokenId !== "string" ||
      !Number.isSafeInteger(parsed.expiresAt) || parsed.expiresAt <= Date.now()
    ) return null;
    return parsed;
  } catch {
    return null;
  }
}

function select(config: RoutePolicyProxyConfig, path: string) {
  return config.policies.filter((policy) =>
    path === policy.pathPrefix ||
    path.startsWith(
      policy.pathPrefix.endsWith("/")
        ? policy.pathPrefix
        : policy.pathPrefix + "/",
    )
  )
    .sort((left, right) =>
      right.pathPrefix.length - left.pathPrefix.length
    )[0] ?? null;
}

function cacheable(
  request: http.IncomingMessage,
  policy: NonNullable<ReturnType<typeof select>>,
): boolean {
  return policy.mode === "public" && Boolean(policy.cache) &&
    (request.method === "GET" || request.method === "HEAD") &&
    !request.headers.authorization && !request.headers.cookie &&
    // A partial representation must never be satisfied from, or overwrite,
    // the full-response cache. If-Range has the same representation semantics
    // even before a client sends Range on a retry.
    !request.headers.range && !request.headers["if-range"] &&
    !/(?:^|,)\s*(?:no-cache|no-store)\b/i.test(
      String(request.headers["cache-control"] ?? ""),
    ) && request.headers.pragma?.toLowerCase() !== "no-cache";
}

function cacheHost(request: http.IncomingMessage): string {
  // The policy is scoped to a Service, but one Service can own several
  // domains. Keep their representations distinct for host-aware apps.
  const raw = typeof request.headers.host === "string"
    ? request.headers.host.trim().toLowerCase()
    : "";
  return raw.length <= 255 && /^[a-z0-9.-]*(?::\d{1,5})?$/i.test(raw)
    ? raw
    : "";
}

function pruneCounters(
  counters: Map<string, { resetAt: number; used: number }>,
  now: number,
): void {
  for (const [key, entry] of counters) {
    if (entry.resetAt <= now) counters.delete(key);
  }
  while (counters.size >= counterLimit) {
    const oldest = counters.keys().next().value as string | undefined;
    if (!oldest) return;
    counters.delete(oldest);
  }
}

function getCached(
  cache: Map<string, CacheEntry>,
  key: string,
  now: number,
): CacheEntry | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    cache.delete(key);
    return undefined;
  }
  // Map order gives us a compact LRU eviction policy.
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function storeCached(
  cache: Map<string, CacheEntry>,
  key: string,
  entry: CacheEntry,
): void {
  cache.delete(key);
  while (cache.size >= cacheEntryLimit) {
    const oldest = cache.keys().next().value as string | undefined;
    if (!oldest) break;
    cache.delete(oldest);
  }
  cache.set(key, entry);
}
function applicationCookies(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const kept = value.split(";").map((part) => part.trim()).filter((part) =>
    !/^kp_(?:session|passkey_challenge)=/i.test(part)
  );
  return kept.length ? kept.join("; ") : undefined;
}

function isSensitivePath(pathname: string): boolean {
  let decoded = pathname;
  // Decode a bounded number of layers so encoded dot-files are detected too.
  // A malformed escape stays as-is and cannot turn this detection into a 5xx.
  for (let round = 0; round < 2; round += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      break;
    }
  }
  return /(?:^|[\\/])\.(?:env(?:\.[^\\/]*)?|git)(?:[\\/]|$)/i.test(decoded);
}

async function body(request: http.IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const item of request) {
    const part = Buffer.from(item as Buffer);
    size += part.length;
    if (size > requestLimit) throw new Error("Request body is too large");
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/** Public ingress proxy: strips control cookies, enforces policy before forwarding, and caches only safe public replies. */
export function createRoutePolicyProxyServer(
  config: RoutePolicyProxyConfig,
): http.Server {
  if (
    !/^(?:[a-z0-9-]{1,63}|[a-z0-9-]{1,63}\.knotplane\.internal)$/i.test(
      config.backendHost,
    ) || !Number.isInteger(config.backendPort) || config.backendPort < 1 ||
    config.backendPort > 65535 || config.signingKey.length < 32
  ) throw new Error("Route policy proxy configuration is invalid");
  if (config.policies.some((policy) =>
    policy.sensitivePathAction !== undefined && policy.sensitivePathAction !== "block" ||
    policy.maxConcurrentRequests !== undefined &&
      (!Number.isInteger(policy.maxConcurrentRequests) || policy.maxConcurrentRequests < 1 || policy.maxConcurrentRequests > 10_000)
  )) throw new Error("Route policy proxy configuration is invalid");
  const counters = new Map<string, { resetAt: number; used: number }>();
  const cache = new Map<string, CacheEntry>();
  const sensitiveDetections = new Map<string, {
    count: number;
    lastReportedAt: number;
    flushTimer?: NodeJS.Timeout;
  }>();
  const inFlight = new Map<string, number>();
  const reportSensitiveDetection = (policyId: string) => {
    const now = Date.now(), current = sensitiveDetections.get(policyId) ?? {
      count: 0,
      lastReportedAt: 0,
    };
    current.count += 1;
    const flush = () => {
      const pending = sensitiveDetections.get(policyId);
      if (!pending || pending.count === 0) return;
      // Do not include a URL, client address, headers, or token in ingress logs.
      console.warn(`Knotplane sensitive path detections policy=${policyId} count=${pending.count}`);
      pending.count = 0;
      pending.lastReportedAt = Date.now();
      pending.flushTimer = undefined;
      sensitiveDetections.set(policyId, pending);
    };
    if (now - current.lastReportedAt >= 60_000) {
      sensitiveDetections.set(policyId, current);
      flush();
      return;
    }
    if (!current.flushTimer) {
      current.flushTimer = setTimeout(flush, 60_000 - (now - current.lastReportedAt));
      current.flushTimer.unref();
    }
    sensitiveDetections.set(policyId, current);
  };
  const reserve = (policy: NonNullable<ReturnType<typeof select>>, response: http.ServerResponse): boolean => {
    const limit = policy.maxConcurrentRequests;
    if (!limit) return true;
    const active = inFlight.get(policy.id) ?? 0;
    if (active >= limit) return false;
    inFlight.set(policy.id, active + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const remaining = (inFlight.get(policy.id) ?? 1) - 1;
      if (remaining > 0) inFlight.set(policy.id, remaining);
      else inFlight.delete(policy.id);
    };
    response.once("finish", release);
    response.once("close", release);
    return true;
  };
  return http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://route.local");
    const policy = select(config, url.pathname);
    if (!policy) {
      response.writeHead(404, { "cache-control": "no-store" });
      response.end("Route is not configured");
      return;
    }
    const access = tokenFrom(request, config.signingKey);
    if (
      policy.mode === "member" && (!access || access.policyId !== policy.id)
    ) {
      response.writeHead(401, {
        "www-authenticate": "Bearer",
        "cache-control": "no-store",
      });
      response.end("Member access required");
      return;
    }
    if (isSensitivePath(url.pathname)) {
      reportSensitiveDetection(policy.id);
      if (policy.sensitivePathAction === "block") {
        response.writeHead(403, { "cache-control": "no-store" });
        response.end("Sensitive path blocked");
        return;
      }
    }
    if (policy.rateLimit) {
      const peer = (request.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
      const forwardedCandidate =
        typeof request.headers["x-forwarded-for"] === "string"
          ? request.headers["x-forwarded-for"].split(",").at(-1)?.trim()
          : undefined;
      const forwarded = forwardedCandidate && isIP(forwardedCandidate) !== 0
        ? forwardedCandidate
        : undefined;
      // XFF is trusted only from the exact ingress endpoint attached to this
      // environment network; an application container cannot forge client IPs.
      const identity = policy.rateLimit.key === "ip"
        ? (config.trustedIngressIps?.includes(peer) && forwarded
          ? forwarded
          : peer || "unknown")
        : policy.rateLimit.key === "token"
        ? access?.tokenId
        : access?.userId;
      if (!identity) {
        response.writeHead(401, { "cache-control": "no-store" });
        response.end("Access token required");
        return;
      }
      const now = Date.now();
      pruneCounters(counters, now);
      const
        key = `${policy.id}:${identity}`,
        current = counters.get(key);
      const entry = !current || current.resetAt <= now
        ? { resetAt: now + policy.rateLimit.windowSeconds * 1000, used: 0 }
        : current;
      entry.used += 1;
      counters.set(key, entry);
      if (entry.used > policy.rateLimit.limit) {
        response.writeHead(429, {
          "retry-after": String(
            Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
          ),
          "cache-control": "no-store",
        });
        response.end("Rate limit exceeded");
        return;
      }
    }
    if (!reserve(policy, response)) {
      response.writeHead(429, { "cache-control": "no-store" });
      response.end("Too many concurrent requests");
      return;
    }
    const isCacheable = cacheable(request, policy);
    const cacheKey = `${policy.id}:${
      policy.cache?.epoch ?? 0
    }:${cacheHost(request)}:${url.pathname}${url.search}`;
    const hit = isCacheable ? getCached(cache, cacheKey, Date.now()) : undefined;
    if (hit) {
      response.writeHead(hit.status, {
        ...hit.headers,
        "x-knotplane-cache": "HIT",
      });
      response.end(request.method === "HEAD" ? undefined : hit.body);
      return;
    }
    try {
      const payload = await body(request);
      const headers = noHop(request.headers);
      // Dashboard identity is never an application credential.
      const cookies = applicationCookies(
        typeof request.headers.cookie === "string"
          ? request.headers.cookie
          : undefined,
      );
      if (cookies) headers.cookie = cookies;
      else delete headers.cookie;
      if (
        typeof request.headers.authorization === "string" &&
        request.headers.authorization.startsWith("Bearer kp_route_")
      ) delete headers.authorization;
      delete headers.host;
      headers["content-length"] = String(payload.length);
      const upstream = http.request({
        hostname: config.backendHost,
        port: config.backendPort,
        method: request.method === "HEAD" ? "GET" : request.method,
        path: request.url,
        headers,
        timeout: 30_000,
      }, (upstreamResponse) => {
        const output = noHop(upstreamResponse.headers);
        const disallowed = Boolean(output["set-cookie"]) ||
          (upstreamResponse.statusCode ?? 500) === 206 ||
          Boolean(output["content-range"]) ||
          /(?:^|,)\s*(?:private|no-store|no-cache)\b/i.test(
            String(output["cache-control"] ?? ""),
          ) || Boolean(output.vary);
        const canStore = isCacheable && !disallowed &&
          (upstreamResponse.statusCode ?? 500) >= 200 &&
          (upstreamResponse.statusCode ?? 500) < 300;
        if (!canStore) {
          response.writeHead(upstreamResponse.statusCode ?? 502, {
            ...output,
            "cache-control": output["cache-control"] ?? "no-store",
            "x-knotplane-cache": "BYPASS",
          });
          upstreamResponse.pipe(response);
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        let streaming = false;
        let sent = false;
        const sendStreamingHeaders = () => {
          if (sent) return;
          sent = true;
          response.writeHead(upstreamResponse.statusCode ?? 200, {
            ...output,
            "x-knotplane-cache": "BYPASS",
          });
        };
        upstreamResponse.on("data", (part: Buffer) => {
          size += part.length;
          if (!streaming && size <= cacheLimit) {
            chunks.push(Buffer.from(part));
            return;
          }
          if (!streaming) {
            streaming = true;
            sendStreamingHeaders();
            if (request.method !== "HEAD") {
              for (const buffered of chunks) response.write(buffered);
            }
            chunks.length = 0;
          }
          if (request.method !== "HEAD") response.write(part);
        });
        upstreamResponse.on("end", () => {
          if (streaming) {
            response.end();
            return;
          }
          const result = Buffer.concat(chunks);
          storeCached(cache, cacheKey, {
            expiresAt: Date.now() + policy.cache!.ttlSeconds * 1000,
            status: upstreamResponse.statusCode ?? 200,
            headers: output,
            body: result,
          });
          response.writeHead(upstreamResponse.statusCode ?? 200, {
            ...output,
            "x-knotplane-cache": "MISS",
          });
          response.end(request.method === "HEAD" ? undefined : result);
        });
      });
      upstream.once(
        "timeout",
        () => upstream.destroy(new Error("Backend timed out")),
      );
      upstream.once("error", () => {
        if (!response.headersSent) {
          response.writeHead(502, { "cache-control": "no-store" });
          response.end("Backend unavailable");
        }
      });
      response.once("close", () => {
        // A disconnected client must not leave an upstream request consuming
        // the policy's finite concurrency budget until its own timeout.
        if (!response.writableEnded) upstream.destroy();
      });
      upstream.end(payload);
    } catch (error) {
      const status =
        error instanceof Error && error.message === "Request body is too large"
          ? 413
          : 502;
      response.writeHead(status, { "cache-control": "no-store" });
      response.end(
        status === 413 ? "Request body is too large" : "Backend unavailable",
      );
    }
  });
}

function configFromEnvironment(): RoutePolicyProxyConfig & { port: number } {
  const encoded = process.env.KNOTPLANE_ROUTE_POLICY_CONFIG ?? "";
  const port = Number.parseInt(process.env.PORT ?? "8080", 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Route policy proxy port is invalid");
  }
  try {
    return {
      ...(JSON.parse(
        Buffer.from(encoded, "base64url").toString("utf8"),
      ) as RoutePolicyProxyConfig),
      port,
    };
  } catch {
    throw new Error("Route policy proxy configuration is invalid");
  }
}
if (process.argv[1]?.endsWith("/route-policy-proxy.ts")) {
  const { port, ...config } = configFromEnvironment();
  createRoutePolicyProxyServer(config).listen(port, "0.0.0.0");
}
