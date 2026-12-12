import http from "node:http";
import { Client } from "pg";
import { createClient } from "redis";

const port = Number.parseInt(process.env.PORT ?? "3000", 10);

function respond(response, status, body) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

function bindingSummary() {
  let bindings = {};
  try { bindings = JSON.parse(process.env.KNOTPLANE_BINDINGS ?? "{}"); } catch { bindings = {}; }
  return { bindings, hasPostgres: Boolean(process.env.DB), hasValkey: Boolean(process.env.CACHE) };
}

async function verifyBindings(key, mode) {
  if (!process.env.DB || !process.env.CACHE) throw new Error("DB and CACHE bindings are required");
  if (!/^[a-z0-9-]{8,128}$/.test(key)) throw new Error("A safe persistence key is required");
  if (mode !== "write" && mode !== "read") throw new Error("mode must be write or read");
  const value = `fixture-${key}`;
  const postgres = new Client({ connectionString: process.env.DB, connectionTimeoutMillis: 5_000 });
  await postgres.connect();
  try {
    await postgres.query("CREATE TABLE IF NOT EXISTS knotplane_e2e (key text PRIMARY KEY, value text NOT NULL)");
    if (mode === "write") await postgres.query("INSERT INTO knotplane_e2e(key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [key, value]);
    const result = await postgres.query("SELECT value FROM knotplane_e2e WHERE key = $1", [key]);
    if (result.rows[0]?.value !== value) throw new Error("PostgreSQL round-trip failed");
  } finally { await postgres.end(); }

  const valkey = createClient({ url: process.env.CACHE, socket: { connectTimeout: 5_000 } });
  await valkey.connect();
  try {
    const cacheKey = `knotplane:e2e:${key}`;
    if (mode === "write") await valkey.set(cacheKey, value);
    if (await valkey.get(cacheKey) !== value) throw new Error("Valkey round-trip failed");
  } finally { await valkey.close(); }
  return { value, mode };
}

http.createServer(async (request, response) => {
  if (request.url === "/health") return respond(response, 200, { ok: true });
  if (request.url === "/bindings") return respond(response, 200, bindingSummary());
  if (request.url?.startsWith("/verify-bindings?")) {
    const url = new URL(request.url, "http://fixture.local");
    try { return respond(response, 200, { ok: true, ...(await verifyBindings(url.searchParams.get("key") ?? "", url.searchParams.get("mode") ?? "")) }); }
    catch (error) { return respond(response, 503, { ok: false, error: error instanceof Error ? error.message : "Binding verification failed" }); }
  }
  return respond(response, 404, { error: "Not found" });
}).listen(port, "0.0.0.0");
