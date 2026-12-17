import assert from "node:assert/strict";
import test from "node:test";
import { controlRequest } from "../test/e2e/host-transfer.mjs";

const origin = new URL("http://127.0.0.1:4310/api/v1/");
function untilAbort(signal) {
  return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
}

test("host transfer API request bounds a silent Control listener and reaches caller cleanup", async () => {
  let cleaned = false;
  await assert.rejects(async () => {
    try {
      await controlRequest(origin, "session", { timeout: 40, fetchImpl: (_, init) => untilAbort(init.signal) });
    } finally {
      cleaned = true;
    }
  }, (error) => error?.name === "TimeoutError" || error?.name === "AbortError");
  assert.equal(cleaned, true, "a timed-out Control request must allow surrounding cleanup");
});

test("host transfer API request bounds a response body that never completes", async () => {
  await assert.rejects(
    () => controlRequest(origin, "session", {
      timeout: 40,
      fetchImpl: async (_, init) => ({ headers: new Headers({ "content-type": "application/json" }), json: () => untilAbort(init.signal) }),
    }),
    (error) => error?.name === "TimeoutError" || error?.name === "AbortError",
  );
});

test("host transfer API request rejects redirects", async () => {
  await assert.rejects(() => controlRequest(origin, "session", {
    timeout: 1_000,
    fetchImpl: async (_, init) => {
      assert.equal(init.redirect, "error");
      throw new TypeError("redirect rejected");
    },
  }));
});
