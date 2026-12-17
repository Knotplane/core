import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { executeMedia } from "../src/agent/media.ts";

test("a media worker that exceeds its deadline is killed and removed", async () => {
  const calls: Array<{ method: string; path: string }> = [];
  const docker = {
    async request(method: string, path: string) {
      calls.push({ method, path });
      if (method === "POST" && path.startsWith("/containers/create")) {
        return { status: 201, body: { Id: "timeout-container" } };
      }
      if (method === "GET" && path.endsWith("/json")) {
        return { status: 200, body: { State: { Running: true } } };
      }
      return { status: 204, body: "" };
    },
    async requestBuffer(method: string, path: string) {
      calls.push({ method, path });
      return { status: 200, body: Buffer.alloc(0) };
    },
  };
  const realNow = Date.now;
  let reads = 0;
  Date.now = () => {
    reads += 1;
    // One inspection reports a still-running container; the next deadline
    // check advances beyond 15 seconds without making the test sleep 15s.
    return reads === 1 ? 0 : reads === 2 ? 1 : 15_001;
  };
  try {
    await assert.rejects(
      () => executeMedia(docker, "transform", {
        instanceId: randomUUID(),
        groupId: randomUUID(),
        operationId: randomUUID(),
        kind: "image",
        input: Buffer.from("input").toString("base64url"),
        format: "webp",
        width: 1,
        height: 1,
        quality: 80,
      }),
      /Media worker timed out/,
    );
  } finally {
    Date.now = realNow;
  }
  const killed = calls.findIndex((call) =>
    call.method === "POST" && call.path === "/containers/timeout-container/kill"
  );
  const removed = calls.findIndex((call) =>
    call.method === "DELETE" &&
    call.path === "/containers/timeout-container?force=true&v=true"
  );
  assert.ok(killed >= 0, "deadline expiry must kill the running media container");
  assert.ok(removed > killed, "the timed-out media container must be force-removed after kill");
});
