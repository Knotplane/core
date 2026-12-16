import assert from "node:assert/strict";
import test from "node:test";
import { execute } from "../src/agent/runtime.ts";
import type { DockerTransport } from "../src/agent/docker.ts";

function frame(text: string): Buffer {
  const value = Buffer.from(text); const header = Buffer.alloc(8); header[0] = 1; header.writeUInt32BE(value.length, 4); return Buffer.concat([header, value]);
}
function input() {
  return {
    runId: crypto.randomUUID(), workerId: crypto.randomUUID(), revisionId: crypto.randomUUID(), groupId: crypto.randomUUID(), instanceId: crypto.randomUUID(),
    trusted: true, code: Buffer.from("async () => ({ok:true})").toString("base64url"), input: null,
  };
}

test("trusted agent runtime uses an ephemeral isolated container and cleans it up", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = []; let inspections = 0;
  const docker: DockerTransport = {
    request: async (method, path, body) => {
      calls.push({ method, path, body });
      if (path.startsWith("/images/") && method === "GET") return { status: 404, body: {} };
      if (path.startsWith("/images/create")) return { status: 200, body: {} };
      if (path.startsWith("/containers/create")) return { status: 201, body: { Id: "runtime-container" } };
      if (path.endsWith("/json")) return { status: 200, body: { State: inspections++ === 0 ? { Running: true } : { Running: false, ExitCode: 0 } } };
      return { status: 204, body: {} };
    },
    requestBuffer: async () => ({ status: 200, body: frame('{"ok":true}') }),
  };
  const result = await execute(docker, "run", input()) as { status: string; output: unknown };
  assert.deepEqual(result.status, "succeeded"); assert.deepEqual(result.output, { ok: true });
  const created = calls.find((call) => call.path.startsWith("/containers/create")); const body = created?.body as Record<string, unknown>;
  assert.equal(body.User, "1000:1000"); assert.equal(body.NetworkDisabled, true);
  const host = body.HostConfig as Record<string, unknown>; assert.equal(host.NetworkMode, "none"); assert.equal(host.ReadonlyRootfs, true); assert.deepEqual(host.CapDrop, ["ALL"]);
  assert.equal(calls.some((call) => call.method === "DELETE" && call.path.includes("runtime-container")), true);
  assert.equal(JSON.stringify(body).includes("KNOTPLANE_RUNTIME_CODE"), true);
});

test("agent runtime denies untrusted source and limits cleanup to its instance", async () => {
  const base = input(); const docker: DockerTransport = { request: async () => ({ status: 200, body: [] }) };
  await assert.rejects(() => execute(docker, "run", { ...base, trusted: false }), /trusted/);
  await assert.rejects(() => execute(docker, "gc", { before: Date.now() }), /instanceId/);
});

test("agent runtime reports Docker measurements only when the daemon provides stats", async () => {
  const base = input(); let inspections = 0; let stats = 0;
  const docker: DockerTransport = {
    request: async (method, path) => {
      if (path.startsWith("/images/") && method === "GET") return { status: 200, body: {} };
      if (path.startsWith("/containers/create")) return { status: 201, body: { Id: "metered-container" } };
      if (path.includes("/stats?")) {
        stats += 1;
        return { status: 200, body: { cpu_stats: { cpu_usage: { total_usage: stats * 4_000_000 } }, memory_stats: { usage: stats * 100 }, networks: { none: { rx_bytes: stats * 5, tx_bytes: stats * 7 } } } };
      }
      if (path.endsWith("/json")) return { status: 200, body: { State: inspections++ === 0 ? { Running: true } : { Running: false, ExitCode: 0 } } };
      return { status: 204, body: {} };
    },
    requestBuffer: async () => ({ status: 200, body: frame('{"ok":true}') }),
  };
  const result = await execute(docker, "run", base) as { status: string; metrics?: { cpuTimeMs?: number; memoryBytes?: number; networkBytes?: number } };
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.metrics, { cpuTimeMs: 4, memoryBytes: 200, networkBytes: 12 });
});

test("sandbox executes only a bounded trusted npm argv in an isolated ephemeral container", async () => {
  const base = input(); const calls: Array<{ method: string; path: string; body?: unknown }> = []; let inspections = 0;
  const docker: DockerTransport = {
    request: async (method, path, body) => {
      calls.push({ method, path, body });
      if (path.startsWith("/images/") && method === "GET") return { status: 200, body: {} };
      if (path.startsWith("/containers/create")) return { status: 201, body: { Id: "sandbox-container" } };
      if (path.endsWith("/json")) return { status: 200, body: { State: inspections++ === 0 ? { Running: true } : { Running: false, ExitCode: 0 } } };
      return { status: 204, body: {} };
    },
    requestBuffer: async () => ({ status: 200, body: frame(`ok\n__KNOTPLANE_SANDBOX_EXIT__${JSON.stringify({ exitCode: 0, artifacts: { "dist/index.html": Buffer.from("<h1>ok</h1>").toString("base64url") } })}\n`) }),
  };
  const result = await execute(docker, "sandbox", { runId: base.runId, sessionId: crypto.randomUUID(), groupId: base.groupId, instanceId: base.instanceId, trusted: true, command: ["npm", "run", "test"], artifacts: ["dist/index.html"], files: {} }) as { status: string; stdout: string; exitCode: number; artifacts: Record<string, string> };
  assert.equal(result.status, "succeeded"); assert.equal(result.stdout, "ok"); assert.equal(result.exitCode, 0);
  assert.equal(Buffer.from(result.artifacts["dist/index.html"]!, "base64url").toString("utf8"), "<h1>ok</h1>");
  const created = calls.find((call) => call.path.startsWith("/containers/create"))?.body as Record<string, unknown>;
  assert.equal(created.NetworkDisabled, true); assert.equal(created.User, "1000:1000");
  const host = created.HostConfig as Record<string, unknown>; assert.equal(host.NetworkMode, "none"); assert.equal(host.ReadonlyRootfs, true); assert.deepEqual(host.CapDrop, ["ALL"]);
  await assert.rejects(() => execute(docker, "sandbox", { runId: base.runId, sessionId: crypto.randomUUID(), groupId: base.groupId, instanceId: base.instanceId, trusted: true, command: ["sh", "-c", "id"], artifacts: ["dist/index.html"] }), /approved/);
  await assert.rejects(() => execute(docker, "sandbox", { runId: base.runId, sessionId: crypto.randomUUID(), groupId: base.groupId, instanceId: base.instanceId, trusted: true, command: ["node", "-e", "process.exit()"], artifacts: ["dist/index.html"] }), /approved/);
  await assert.rejects(() => execute(docker, "sandbox", { runId: base.runId, sessionId: crypto.randomUUID(), groupId: base.groupId, instanceId: base.instanceId, trusted: false, command: ["npm", "run", "test"], artifacts: ["dist/index.html"] }), /trusted/);
});

test("trusted sandbox HTTP previews fetch only container-local loopback without publishing a host port", async () => {
  const base = input(); const calls: Array<{ method: string; path: string; body?: unknown }> = []; let inspections = 0;
  const docker: DockerTransport = {
    request: async (method, path, body) => {
      calls.push({ method, path, body });
      if (path.startsWith("/images/") && method === "GET") return { status: 200, body: {} };
      if (path.startsWith("/containers/create")) return { status: 201, body: { Id: "sandbox-preview-container" } };
      if (path.endsWith("/json")) return { status: 200, body: { State: inspections++ === 0 ? { Running: true } : { Running: false, ExitCode: 0 } } };
      return { status: 204, body: {} };
    },
    requestBuffer: async () => ({ status: 200, body: frame(`__KNOTPLANE_HTTP_PREVIEW__${JSON.stringify({ statusCode: 200, contentType: "text/html; charset=utf-8", body: Buffer.from("<h1>Preview</h1>").toString("base64url") })}`) }),
  };
  const result = await execute(docker, "sandbox-preview", { runId: base.runId, sessionId: crypto.randomUUID(), workerId: base.workerId, revisionId: base.revisionId, groupId: base.groupId, instanceId: base.instanceId, trusted: true, command: ["node", "server.mjs"], port: 3_000, path: "/", files: { "server.mjs": Buffer.from("// trusted").toString("base64url") } }) as { status: string; body: string };
  assert.equal(result.status, "succeeded"); assert.equal(Buffer.from(result.body, "base64url").toString("utf8"), "<h1>Preview</h1>");
  const created = calls.find((call) => call.path.startsWith("/containers/create"))?.body as Record<string, unknown>;
  assert.equal(created.NetworkDisabled, true); assert.equal("ExposedPorts" in created, false);
  const host = created.HostConfig as Record<string, unknown>; assert.equal(host.NetworkMode, "none"); assert.equal("PortBindings" in host, false);
  await assert.rejects(() => execute(docker, "sandbox-preview", { runId: base.runId, sessionId: crypto.randomUUID(), workerId: base.workerId, revisionId: base.revisionId, groupId: base.groupId, instanceId: base.instanceId, trusted: false, command: ["node", "server.mjs"], port: 3_000, path: "/", files: {} }), /trusted/);
});
