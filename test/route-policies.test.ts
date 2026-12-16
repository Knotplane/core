import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentClient } from "../src/control/agent-client.ts";
import {
  execute,
  install,
  publicRouteTarget,
} from "../src/control/route-policies.ts";
import { Groups } from "../src/control/groups.ts";
import { Store } from "../src/control/store.ts";

test("route policies are environment scoped, issue expiring member tokens, and synchronize ingress", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-route-policy-"));
  const store = new Store(directory);
  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  const agent = {
    platform: async (
      _domain: string,
      action: string,
      input: Record<string, unknown>,
    ) => {
      calls.push({ action, input });
      return action === "sync"
        ? {
          target: `knotplane-route-${
            String((input.request as Record<string, unknown>).serviceId)
              .replaceAll("-", "")
          }-test`,
        }
        : { removed: true };
    },
  } as unknown as AgentClient;
  try {
    store.completeSetup("test-password-hash");
    const project = store.createProject("Routes");
    const environment = store.createEnvironment(project.id, "development");
    const service = store.createService(environment.id, "web", {
      source: { kind: "image", image: "nginx:alpine" },
      kind: "web",
      port: 80,
      domains: ["route.example.test"],
      variables: {},
      bindings: {},
      limits: {},
    }, null);
    const group = new Groups(store).create(environment.id, { name: "routes" });
    const otherGroup = new Groups(store).create(environment.id, {
      name: "other-routes",
    });
    const context = {
      store,
      agent,
      backups: {} as never,
      changes: {} as never,
      environmentId: environment.id,
      projectId: project.id,
      groupId: group.id,
      owner: true,
    };
    install(store);
    const rate = await execute(context, "rate-limits", "create", {
      serviceId: service.serviceId,
      name: "per-token",
      limit: 2,
      windowSeconds: 60,
      key: "token",
    }) as { id: string };
    await assert.rejects(
      () =>
        execute({ ...context, groupId: otherGroup.id }, "access", "create", {
          serviceId: service.serviceId,
          pathPrefix: "/forbidden-group",
          mode: "public",
          rateLimitId: rate.id,
        }),
      /Referenced route policy is unavailable/,
    );
    const otherService = store.createService(environment.id, "other-web", {
      source: { kind: "image", image: "nginx:alpine" },
      kind: "web",
      port: 80,
      domains: ["other-route.example.test"],
      variables: {},
      bindings: {},
      limits: {},
    }, null);
    await assert.rejects(
      () =>
        execute(context, "access", "create", {
          serviceId: otherService.serviceId,
          pathPrefix: "/forbidden-service",
          mode: "public",
          rateLimitId: rate.id,
        }),
      /Referenced route policy is unavailable/,
    );
    const access = await execute(context, "access", "create", {
      serviceId: service.serviceId,
      pathPrefix: "/members",
      mode: "member",
      rateLimitId: rate.id,
    }) as { id: string };
    const issued = await execute(context, "access", "issue", {
      policyId: access.id,
      userId: "member-user",
      ttlSeconds: 60,
    }) as { token: string; expiresAt: number };
    assert.match(issued.token, /^kp_route_/);
    assert.ok(issued.expiresAt > Date.now());
    assert.equal(
      publicRouteTarget(store, service.serviceId),
      `knotplane-route-${service.serviceId.replaceAll("-", "")}-test`,
    );
    assert.ok(calls.some((call) => call.action === "sync"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Store upgrades a saved route policy database without a target table", () => {
  const directory = mkdtempSync(
    join(tmpdir(), "knotplane-route-policy-upgrade-"),
  );
  try {
    const older = new Store(directory);
    install(older);
    older.db.exec("DROP TABLE route_policy_targets");
    older.db.close();
    const upgraded = new Store(directory);
    const target = upgraded.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='route_policy_targets'",
    ).get();
    assert.ok(
      target,
      "Store migration must restore a missing target table before reconciliation",
    );
    upgraded.db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
