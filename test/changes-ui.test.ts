import assert from "node:assert/strict";
import test from "node:test";
import {
  allowedChangeActions,
  changeDescription,
  logicalBindings,
  pendingChanges,
  scopedDrafts,
} from "../web/changes-model.ts";

test("change drawer scopes pending changes to the selected environment", () => {
  const changes = [
    { id: "change-prod", environmentId: "prod", status: "awaiting_approval" },
    { id: "change-stage", environmentId: "stage", status: "partially_failed" },
    { id: "change-done", environmentId: "prod", status: "applied" },
  ];
  assert.deepEqual(
    pendingChanges(changes, "prod").map((change) => change.id),
    ["change-prod"],
  );
});

test("only legal actions are rendered for each change state", () => {
  assert.deepEqual(allowedChangeActions("awaiting_approval"), ["approve", "reject", "discard"]);
  assert.deepEqual(allowedChangeActions("validated"), ["apply", "discard"]);
  assert.deepEqual(allowedChangeActions("approved"), ["apply", "reject", "discard"]);
  assert.deepEqual(allowedChangeActions("partially_failed"), ["retry", "discard"]);
  assert.deepEqual(allowedChangeActions("applying"), []);
  assert.deepEqual(allowedChangeActions("applied"), []);
});

test("staging and discarding a selected environment keeps other environment drafts", () => {
  const drafts = {
    "service-prod": { bindings: { DATABASE: "resource-prod" }, links: {}, rpcBindings: {} },
    "service-stage": { bindings: { DATABASE: "resource-stage" }, links: {}, rpcBindings: {} },
  };
  assert.deepEqual(scopedDrafts(drafts, [{ id: "service-prod" }]), {
    "service-stage": drafts["service-stage"],
  });
});

test("change descriptions expose target, changed fields and failure reason", () => {
  assert.deepEqual(
    changeDescription({
      items: [{ action: "update", name: "api", fields: ["bindings", "rpc"], error: "provider unavailable" }],
    }),
    { title: "update api", detail: "bindings・rpc · provider unavailable" },
  );
  assert.deepEqual(logicalBindings({ DATABASE: "resource-1" }, [{ id: "resource-1", name: "main-db" }]), {
    DATABASE: "main-db",
  });
});
