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
