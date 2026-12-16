import assert from "node:assert/strict";
import test from "node:test";
import { alertDetail, collectAlerts } from "../web/activity-model.ts";

const environmentId = "env-production";
const checkout = {
  id: "service-checkout",
  environmentId,
  name: "checkout",
  kind: "web",
  state: "failed",
  lastError: "Health check did not become ready",
};
const primary = {
  id: "resource-primary",
  environmentId,
  name: "primary",
  type: "postgresql",
  state: "running",
};

function alertInput(overrides: Record<string, unknown> = {}) {
  return {
    data: { agentOnline: true, changes: [], backups: [], ...overrides },
    services: [checkout],
    resources: [primary],
    environmentId,
  };
}

test("alerts combine current service failures with an actionable target", () => {
  const alerts = collectAlerts(alertInput());
  assert.deepEqual(
    alerts.map((alert) => alert.key),
    ["service:service-checkout"],
  );
  assert.equal(alerts[0]?.item, checkout);
  assert.match(alerts[0]?.detail ?? "", /Health check/);
});

test("alert detail makes a pre-deploy failure useful without changing other errors", () => {
  assert.match(alertDetail("pre-deploy command did not complete safely"), /Pre-deploy command/);
  assert.equal(alertDetail("Health check did not become ready"), "Health check did not become ready");
});

test("system sync failure is the first notification for its environment", () => {
  const alerts = collectAlerts({
    ...alertInput(),
    syncError: "Control state fixture temporarily unavailable",
  });
  assert.equal(alerts[0]?.key, `sync:${environmentId}`);
  assert.equal(alerts[0]?.system, true);
  assert.equal(alerts[1]?.key, "service:service-checkout");
});

test("a failed backup is cleared after a later successful backup for the same resource", () => {
  const alerts = collectAlerts(
    alertInput({
      backups: [
        {
          id: "backup-failed",
          environmentId,
          kind: "backup",
          resourceId: primary.id,
          status: "failed",
          createdAt: 100,
        },
        {
          id: "backup-recovered",
          environmentId,
          kind: "backup",
          resourceId: primary.id,
          status: "succeeded",
          createdAt: 200,
        },
      ],
    }),
  );
  assert.equal(
    alerts.some((alert) => alert.key === "backup:backup-failed"),
    false,
  );
});

test("a failed change is scoped to the selected environment and selects its failing service", () => {
  const alerts = collectAlerts(
    alertInput({
      changes: [
        {
          id: "change-failed",
          environmentId,
          status: "partially_failed",
          items: [{ name: "checkout", error: "pre-deploy command did not complete safely" }],
        },
        {
          id: "change-other-environment",
          environmentId: "env-staging",
          status: "partially_failed",
          items: [{ name: "checkout", error: "should not leak" }],
        },
      ],
    }),
  );
  const change = alerts.find((alert) => alert.key === "change:change-failed");
  assert.equal(change?.item, checkout);
  assert.match(change?.detail ?? "", /Pre-deploy command/);
  assert.equal(
    alerts.some((alert) => alert.key === "change:change-other-environment"),
    false,
  );
});
