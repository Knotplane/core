import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import http from "node:http";
import test from "node:test";
import { createRoutePolicyProxyServer } from "../src/agent/route-policy-proxy.ts";

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}
async function close(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
async function rawRequest(
  port: number,
  path: string,
  options: { method?: string; host?: string; headers?: http.OutgoingHttpHeaders } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: "127.0.0.1",
      port,
      path,
      method: options.method ?? "GET",
      headers: { ...(options.host ? { host: options.host } : {}), ...options.headers },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      response.once("error", reject);
      response.once("end", () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks),
      }));
    });
    request.once("error", reject);
    request.end();
  });
}
function token(key: string, policyId: string): string {
  const value = Buffer.from(
    JSON.stringify({
      policyId,
      userId: "member-1",
      tokenId: "token-1",
      expiresAt: Date.now() + 60_000,
    }),
  ).toString("base64url");
  return `kp_route_${value}.${
    createHmac("sha256", key).update(value).digest("base64url")
  }`;
}

test("route proxy enforces member access, isolates token limits, and only caches safe public responses", async () => {
  let calls = 0;
  let dashboardCredentials = 0;
  const backend = http.createServer((request, response) => {
    calls += 1;
    if (
      /kp_session|kp_passkey_challenge/.test(request.headers.cookie ?? "") ||
      String(request.headers.authorization).startsWith("Bearer kp_route_")
    ) dashboardCredentials += 1;
    if (request.url === "/public/private") {
      response.writeHead(200, { "set-cookie": "private=yes" }).end("private");
      return;
    }
    response.writeHead(200, { "content-type": "text/plain" }).end(
      `reply-${calls}`,
    );
  });
  const backendPort = await listen(backend), key = "k".repeat(32);
  const proxy = createRoutePolicyProxyServer({
    serviceId: "route",
    backendHost: "localhost",
    backendPort,
    signingKey: key,
    policies: [
      {
        id: "public",
        pathPrefix: "/public",
        mode: "public",
        cache: { ttlSeconds: 60, epoch: 1 },
      },
      {
        id: "member",
        pathPrefix: "/member",
        mode: "member",
        rateLimit: { limit: 1, windowSeconds: 60, key: "token" },
      },
      {
        id: "ip",
        pathPrefix: "/ip",
        mode: "public",
        rateLimit: { limit: 1, windowSeconds: 60, key: "ip" },
      },
    ],
  });
  const proxyPort = await listen(proxy);
  try {
    const unauthenticated = await fetch(`http://127.0.0.1:${proxyPort}/member`);
    assert.equal(unauthenticated.status, 401);
    const first = await fetch(`http://127.0.0.1:${proxyPort}/member`, {
      headers: {
        authorization: `Bearer ${token(key, "member")}`,
        cookie: "kp_session=secret; app_session=allowed",
      },
    });
    assert.equal(first.status, 200);
    const throttled = await fetch(`http://127.0.0.1:${proxyPort}/member`, {
      headers: { authorization: `Bearer ${token(key, "member")}` },
    });
    assert.equal(throttled.status, 429);
    assert.equal(
      (await fetch(`http://127.0.0.1:${proxyPort}/ip`, {
        headers: { "x-forwarded-for": "198.51.100.1" },
      })).status,
      200,
    );
    assert.equal(
      (await fetch(`http://127.0.0.1:${proxyPort}/ip`, {
        headers: { "x-forwarded-for": "198.51.100.2" },
      })).status,
      429,
      "untrusted XFF must not split a peer's rate budget",
    );
    const initial = await fetch(`http://127.0.0.1:${proxyPort}/public`);
    assert.equal(initial.headers.get("x-knotplane-cache"), "MISS");
    const cached = await fetch(`http://127.0.0.1:${proxyPort}/public`);
    assert.equal(cached.headers.get("x-knotplane-cache"), "HIT");
    assert.equal(await cached.text(), await initial.text());
    const privateResponse = await fetch(
      `http://127.0.0.1:${proxyPort}/public/private`,
    );
    assert.equal(privateResponse.headers.get("x-knotplane-cache"), "BYPASS");
    assert.equal(
      dashboardCredentials,
      0,
      "dashboard credentials must never reach an app",
    );
  } finally {
    await Promise.all([close(proxy), close(backend)]);
  }
});

test("trusted ingress uses only the right-most valid XFF hop", async () => {
  const backend = http.createServer((_request, response) => response.end("ok"));
  const backendPort = await listen(backend);
  const proxy = createRoutePolicyProxyServer({
    serviceId: "route",
    backendHost: "localhost",
    backendPort,
    signingKey: "k".repeat(32),
    trustedIngressIps: ["127.0.0.1"],
    policies: [{
      id: "ip",
      pathPrefix: "/",
      mode: "public",
      rateLimit: { limit: 1, windowSeconds: 60, key: "ip" },
    }],
  });
  const port = await listen(proxy);
  try {
    assert.equal(
      (await fetch(`http://127.0.0.1:${port}/`, {
        headers: { "x-forwarded-for": "198.51.100.3, 203.0.113.9" },
      })).status,
      200,
    );
    assert.equal(
      (await fetch(`http://127.0.0.1:${port}/`, {
        headers: { "x-forwarded-for": "198.51.100.4, 203.0.113.9" },
      })).status,
      429,
      "forged prefix must not bypass the right-most ingress hop budget",
    );
    assert.equal(
      (await fetch(`http://127.0.0.1:${port}/`, {
        headers: { "x-forwarded-for": "not-an-ip" },
      })).status,
      200,
      "invalid XFF must safely fall back to the peer IP",
    );
  } finally {
    await Promise.all([close(proxy), close(backend)]);
  }
});

test("route proxy detects sensitive paths, blocks only when enabled, and releases concurrency", async () => {
  let forwarded = 0;
  let releaseSlow: (() => void) | undefined;
  let slowStarted!: () => void;
  const slowStartedPromise = new Promise<void>((resolve) => { slowStarted = resolve; });
  const backend = http.createServer((request, response) => {
    forwarded += 1;
    if (request.url === "/slow") {
      slowStarted();
      releaseSlow = () => response.end("slow");
      return;
    }
    response.end("ok");
  });
  const backendPort = await listen(backend);
  const detect = createRoutePolicyProxyServer({
    serviceId: "route",
    backendHost: "localhost",
    backendPort,
    signingKey: "k".repeat(32),
    policies: [{ id: "detect", pathPrefix: "/", mode: "public" }],
  });
  const block = createRoutePolicyProxyServer({
    serviceId: "route",
    backendHost: "localhost",
    backendPort,
    signingKey: "k".repeat(32),
    policies: [{
      id: "block",
      pathPrefix: "/",
      mode: "public",
      sensitivePathAction: "block",
      maxConcurrentRequests: 1,
    }],
  });
  const detectPort = await listen(detect), blockPort = await listen(block);
  try {
    assert.equal(
      (await fetch(`http://127.0.0.1:${detectPort}/%2eenv`)).status,
      200,
      "detection is non-blocking by default",
    );
    assert.equal(
      (await fetch(`http://127.0.0.1:${blockPort}/.git/config`)).status,
      403,
      "blocking is an explicit route setting",
    );
    assert.equal(forwarded, 1, "blocked requests do not reach the service");

    const first = fetch(`http://127.0.0.1:${blockPort}/slow`);
    await slowStartedPromise;
    assert.equal(
      (await fetch(`http://127.0.0.1:${blockPort}/next`)).status,
      429,
    );
    releaseSlow?.();
    assert.equal((await first).status, 200);
    assert.equal(
      (await fetch(`http://127.0.0.1:${blockPort}/next`)).status,
      200,
      "a completed request releases its policy slot",
    );
  } finally {
    await Promise.all([close(detect), close(block), close(backend)]);
  }
});

test("a disconnected client releases the slot and cancels its upstream request", async () => {
  let started!: () => void, closed!: () => void, requests = 0;
  const startedPromise = new Promise<void>((resolve) => { started = resolve; });
  const closedPromise = new Promise<void>((resolve) => { closed = resolve; });
  const backend = http.createServer((request, response) => {
    requests += 1;
    if (requests === 1) {
      started();
      request.once("close", closed);
      return;
    }
    response.end("ok");
  });
  const backendPort = await listen(backend);
  const proxy = createRoutePolicyProxyServer({
    serviceId: "route",
    backendHost: "localhost",
    backendPort,
    signingKey: "k".repeat(32),
    policies: [{ id: "public", pathPrefix: "/", mode: "public", maxConcurrentRequests: 1 }],
  });
  const port = await listen(proxy);
  try {
    const client = http.get(`http://127.0.0.1:${port}/slow`);
    client.on("error", () => undefined);
    await startedPromise;
    client.destroy();
    await closedPromise;
    assert.equal(
      (await fetch(`http://127.0.0.1:${port}/next`)).status,
      200,
      "a client disconnect must not retain the concurrency reservation",
    );
  } finally {
    await Promise.all([close(proxy), close(backend)]);
  }
});

test("route cache streams oversized replies intact and never shares unsafe or host-specific entries", async () => {
  let largeCalls = 0;
  let hostCalls = 0;
  let noCacheCalls = 0;
  let rangeCalls = 0;
  const oversized = Buffer.alloc(2 * 1024 * 1024 + 257, "z");
  const backend = http.createServer((request, response) => {
    if (request.url === "/large") {
      largeCalls += 1;
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(oversized);
      return;
    }
    if (request.url === "/no-cache") {
      noCacheCalls += 1;
      response.writeHead(200, { "cache-control": "no-cache" }).end(`no-cache-${noCacheCalls}`);
      return;
    }
    if (request.url === "/range") {
      rangeCalls += 1;
      if (request.headers.range) {
        response.writeHead(206, {
          "content-range": "bytes 0-2/12",
          "content-type": "text/plain",
        }).end("par");
        return;
      }
      response.writeHead(200, { "content-type": "text/plain" }).end(`range-full-${rangeCalls}`);
      return;
    }
    hostCalls += 1;
    response.writeHead(200, { "content-type": "text/plain" }).end(`host-${hostCalls}`);
  });
  const backendPort = await listen(backend);
  const proxy = createRoutePolicyProxyServer({
    serviceId: "route",
    backendHost: "localhost",
    backendPort,
    signingKey: "k".repeat(32),
    policies: [{
      id: "public",
      pathPrefix: "/",
      mode: "public",
      cache: { ttlSeconds: 60, epoch: 1 },
    }],
  });
  const port = await listen(proxy);
  try {
    const firstLarge = await rawRequest(port, "/large");
    const secondLarge = await rawRequest(port, "/large");
    assert.equal(firstLarge.headers["x-knotplane-cache"], "BYPASS");
    assert.equal(secondLarge.headers["x-knotplane-cache"], "BYPASS");
    assert.deepEqual(firstLarge.body, oversized);
    assert.deepEqual(secondLarge.body, oversized);
    assert.equal(largeCalls, 2, "oversized replies must stream rather than cache a truncated body");

    const firstHost = await rawRequest(port, "/host", { host: "one.example.test" });
    const secondHost = await rawRequest(port, "/host", { host: "two.example.test" });
    const repeatHost = await rawRequest(port, "/host", { host: "one.example.test" });
    assert.equal(firstHost.headers["x-knotplane-cache"], "MISS");
    assert.equal(secondHost.headers["x-knotplane-cache"], "MISS");
    assert.equal(repeatHost.headers["x-knotplane-cache"], "HIT");
    assert.equal(hostCalls, 2, "a cached response cannot cross public hostnames");

    const firstNoCache = await rawRequest(port, "/no-cache");
    const secondNoCache = await rawRequest(port, "/no-cache");
    assert.equal(firstNoCache.headers["x-knotplane-cache"], "BYPASS");
    assert.equal(secondNoCache.headers["x-knotplane-cache"], "BYPASS");
    assert.equal(noCacheCalls, 2);

    const partialFirst = await rawRequest(port, "/range", {
      headers: { range: "bytes=0-2" },
    });
    assert.equal(partialFirst.status, 206);
    assert.equal(partialFirst.headers["x-knotplane-cache"], "BYPASS");
    const fullAfterRange = await rawRequest(port, "/range");
    assert.equal(fullAfterRange.headers["x-knotplane-cache"], "MISS");
    const fullHit = await rawRequest(port, "/range");
    assert.equal(fullHit.headers["x-knotplane-cache"], "HIT");
    const partialAfterFull = await rawRequest(port, "/range", {
      headers: { range: "bytes=0-2" },
    });
    assert.equal(partialAfterFull.status, 206);
    assert.equal(partialAfterFull.headers["x-knotplane-cache"], "BYPASS");
    const ifRange = await rawRequest(port, "/range", {
      headers: { "if-range": "an-etag" },
    });
    assert.equal(ifRange.headers["x-knotplane-cache"], "BYPASS");
    assert.equal(rangeCalls, 4, "Range and If-Range must bypass both cache reads and writes");

    const head = await rawRequest(port, "/host", { method: "HEAD", host: "one.example.test" });
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0, "HEAD must not return a cached response body");
  } finally {
    await Promise.all([close(proxy), close(backend)]);
  }
});
