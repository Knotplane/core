import assert from "node:assert/strict";
import test from "node:test";
import { serviceSpec } from "../src/control/service-spec.ts";

const base = {
  kind: "bot",
  image: "busybox:1.36",
  variables: {},
  bindings: {},
};

test("service volume declarations are persisted only when they are named and safe", () => {
  const spec = serviceSpec({
    ...base,
    volumes: [{ name: "uploads", mountPath: "/var/lib/uploads" }, { name: "cache", mountPath: "/cache", readOnly: true }],
  });
  assert.deepEqual(spec?.volumes, [
    { name: "uploads", mountPath: "/var/lib/uploads" },
    { name: "cache", mountPath: "/cache", readOnly: true },
  ]);
  for (const volumes of [
    [{ name: "uploads", mountPath: "/" }],
    [{ name: "uploads", mountPath: "/data" }, { name: "uploads", mountPath: "/other" }],
    [{ name: "uploads", mountPath: "/data" }, { name: "other", mountPath: "/data" }],
    [{ name: "UPPER", mountPath: "/data" }],
  ]) assert.equal(serviceSpec({ ...base, volumes }), null);
});

test("jobs require a command and cannot accept public-service fields", () => {
  assert.deepEqual(serviceSpec({ ...base, kind: "job", command: ["node", "seed.mjs"] })?.command, ["node", "seed.mjs"]);
  assert.equal(serviceSpec({ ...base, kind: "job" }), null);
  assert.equal(serviceSpec({ ...base, kind: "job", command: ["node", "seed.mjs"], port: 3000 }), null);
  assert.equal(serviceSpec({ ...base, kind: "bot", command: ["node", "seed.mjs"] }), null);
});
