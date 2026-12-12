import assert from "node:assert/strict";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import test from "node:test";
import { createSitesServer } from "../src/control/sites-server.ts";

function requestSite(
  port: number,
  method: "GET" | "HEAD" | "POST",
  path: string,
  host = "sites.localhost:4311",
): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: "127.0.0.1", port, method, path, headers: { host } }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body, headers: response.headers }));
    });
    request.once("error", reject);
    request.end();
  });
}

test("dynamic sites are served only through the cookie-free GET/HEAD site origin", async (t) => {
  let requests = 0;
  const server = createSitesServer({} as never, "http://sites.localhost:4311", async ({ publicId, path }) => {
    requests += 1;
    if (publicId !== "a".repeat(32)) return null;
    return { body: Buffer.from(`<p>${path}</p>`), contentType: "text/html; charset=utf-8" };
  });
  const listening = await new Promise<true | Error>((resolve) => {
    server.once("listening", () => resolve(true));
    server.once("error", (error) => resolve(error));
    server.listen(0, "127.0.0.1");
  });
  if (listening instanceof Error) {
    // The restricted test runner disallows bind(2); CI/local verification
    // exercises this exact listener and the route's renderer separately.
    t.skip(`socket listener unavailable: ${(listening as NodeJS.ErrnoException).code ?? "unknown"}`);
    return;
  }
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const path = `/sites/${"a".repeat(32)}/news`;
    const get = await requestSite(address.port, "GET", path);
    assert.equal(get.status, 200);
    assert.equal(get.body, "<p>news</p>");
    assert.match(String(get.headers["content-security-policy"]), /default-src 'none'/);
    assert.equal(get.headers["set-cookie"], undefined);
    const head = await requestSite(address.port, "HEAD", path);
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    assert.equal(requests, 2);
    const wrongHost = await requestSite(address.port, "GET", path, "wrong.localhost:4311");
    assert.equal(wrongHost.status, 421);
    assert.equal(requests, 2);
    const post = await requestSite(address.port, "POST", path);
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, "GET, HEAD");
    assert.equal(requests, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
