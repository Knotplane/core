import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentClient } from "../src/control/agent-client.ts";
import {
  cleanupGroup,
  execute,
  install,
  publicRouteTarget,
} from "../src/control/route-policies.ts";
import { execute as executeScaling } from "../src/control/scaling.ts";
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
      sensitivePathAction: "block",
      maxConcurrentRequests: 3,
    }) as { id: string };
    await execute(context, "access", "update", {
      serviceId: service.serviceId,
      id: access.id,
      pathPrefix: "/members",
      mode: "member",
      rateLimitId: rate.id,
    });
    const latestSync = calls.filter((call) => call.action === "sync").at(-1)!;
    const configured = (latestSync.input.config as { policies: Array<Record<string, unknown>> })
      .policies.find((policy) => policy.id === access.id)!;
    assert.equal(configured.sensitivePathAction, "block");
    assert.equal(configured.maxConcurrentRequests, 3);
    await execute(context, "access", "update", {
      serviceId: service.serviceId,
      id: access.id,
      pathPrefix: "/members",
      mode: "member",
      rateLimitId: rate.id,
      sensitivePathAction: "detect",
      maxConcurrentRequests: null,
    });
    const clearedSync = calls.filter((call) => call.action === "sync").at(-1)!;
    const cleared = (clearedSync.input.config as { policies: Array<Record<string, unknown>> })
      .policies.find((policy) => policy.id === access.id)!;
    assert.equal(cleared.sensitivePathAction, undefined);
    assert.equal(cleared.maxConcurrentRequests, undefined);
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

test("route policy upgrade adds safeguards with non-blocking defaults", () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-route-policy-safeguard-upgrade-"));
  const store = new Store(directory);
  try {
    install(store);
    store.db.exec("DROP TABLE route_access_policies; CREATE TABLE route_access_policies(id TEXT PRIMARY KEY,service_id TEXT NOT NULL,environment_id TEXT NOT NULL,group_id TEXT NOT NULL,path_prefix TEXT NOT NULL,mode TEXT NOT NULL,rate_limit_id TEXT,cache_policy_id TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)");
    store.db.prepare("INSERT INTO route_access_policies VALUES(?,?,?,?,?,?,?,?,?,?)").run(
      "legacy", "service", "environment", "group", "/", "public", null, null, 1, 1,
    );
    install(store);
    const columns = store.db.prepare("PRAGMA table_info(route_access_policies)").all() as Array<{ name: string }>;
    assert.ok(columns.some((column) => column.name === "sensitive_path_action"));
    assert.ok(columns.some((column) => column.name === "max_concurrent_requests"));
    const defaults = store.db.prepare("SELECT sensitive_path_action,max_concurrent_requests FROM route_access_policies WHERE id='legacy'").get() as {
      sensitive_path_action: string;
      max_concurrent_requests: number | null;
    };
    assert.equal(defaults.sensitive_path_action, "detect");
    assert.equal(defaults.max_concurrent_requests, null);
  } finally {
    store.close();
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

test("Route Access and scale-to-zero reserve one ingress owner and can be removed safely", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-route-scale-owner-"));
  const store = new Store(directory);
  const calls: Array<{ domain: string; action: string }> = [];
  const agent = {
    platform: async (domain: string, action: string) => {
      calls.push({ domain, action });
      return domain === "route-policies" && action === "sync"
        ? { target: "knotplane-route-owner" }
        : { runningReplicas: 1, removed: true };
    },
    reconcile: async () => undefined,
  } as unknown as AgentClient;
  try {
    const project = store.createProject("Ingress owner");
    const environment = store.createEnvironment(project.id, "development");
    const service = store.createService(environment.id, "web", {
      source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 80,
      domains: ["ingress-owner.example.test"], variables: {}, bindings: {}, limits: {},
    }, null);
    const group = new Groups(store).create(environment.id, { name: "ingress" });
    const context = {
      store, agent, backups: {} as never, changes: {} as never,
      environmentId: environment.id, projectId: project.id, groupId: group.id, owner: true,
    };
    await executeScaling(context, "scale", "configure", {
      serviceId: service.serviceId, replicas: 1,
    });
    await assert.rejects(
      () => execute(context, "access", "create", {
        serviceId: service.serviceId, pathPrefix: "/members", mode: "member",
      }),
      /active scale policy/,
    );

    await executeScaling(context, "scale", "remove", { serviceId: service.serviceId });
    const access = await execute(context, "access", "create", {
      serviceId: service.serviceId, pathPrefix: "/members", mode: "member",
    }) as { id: string };
    await assert.rejects(
      () => executeScaling(context, "scale", "configure", {
        serviceId: service.serviceId, replicas: 1,
      }),
      /route access policies/,
    );

    await execute(context, "access", "delete", {
      serviceId: service.serviceId, id: access.id,
    });
    await executeScaling(context, "scale", "configure", {
      serviceId: service.serviceId, replicas: 1,
    });
    const scaleOwner = store.db.prepare(
      "SELECT owner FROM ingress_policy_owners WHERE service_id=?",
    ).get(service.serviceId) as { owner: string } | undefined;
    assert.equal(scaleOwner?.owner, "scale");
    assert.ok(calls.some((call) => call.domain === "route-policies" && call.action === "remove"));
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("legacy route and scale rows repair to Route Access without restoring direct ingress", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-route-scale-legacy-"));
  const store = new Store(directory);
  const calls: Array<{ domain: string; action: string }> = [];
  const agent = {
    platform: async (domain: string, action: string) => {
      calls.push({ domain, action });
      return domain === "route-policies" ? { target: "knotplane-route-legacy" } : { runningReplicas: 1 };
    },
    reconcile: async () => undefined,
  } as unknown as AgentClient;
  try {
    const project = store.createProject("Legacy ingress");
    const environment = store.createEnvironment(project.id, "development");
    const service = store.createService(environment.id, "web", {
      source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 80,
      domains: ["legacy-ingress.example.test"], variables: {}, bindings: {}, limits: {},
    }, null);
    const context = {
      store, agent, backups: {} as never, changes: {} as never,
      environmentId: environment.id, projectId: project.id, groupId: environment.id, owner: true,
    };
    await executeScaling(context, "scale", "configure", {
      serviceId: service.serviceId, replicas: 1,
    });
    // Simulate rows created by an earlier version before ingress ownership was
    // exclusive: member access must win over a later scale removal.
    install(store);
    store.db.prepare(
      "INSERT INTO route_access_policies(id,service_id,environment_id,group_id,path_prefix,mode,rate_limit_id,cache_policy_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    ).run(
      "2f14af2d-437f-4e43-bfec-5aae4cbd6f0f", service.serviceId,
      environment.id, environment.id, "/members", "member", null, null,
      Date.now(), Date.now(),
    );
    calls.length = 0;
    await executeScaling(context, "scale", "remove", { serviceId: service.serviceId });
    assert.deepEqual(calls, [{ domain: "route-policies", action: "sync" }]);
    assert.equal(
      store.db.prepare("SELECT 1 FROM scale_policies WHERE service_id=?")
        .get(service.serviceId),
      undefined,
    );
    const owner = store.db.prepare(
      "SELECT owner FROM ingress_policy_owners WHERE service_id=?",
    ).get(service.serviceId) as { owner: string } | undefined;
    assert.equal(owner?.owner, "route");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("failed Route Access writes roll back membership, ownership, and the prior policy", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-route-atomic-write-"));
  const store = new Store(directory);
  let failSync = false;
  const agent = {
    platform: async (_domain: string, action: string) => {
      if (failSync) throw new Error("proxy unavailable");
      return action === "sync" ? { target: "knotplane-route-atomic" } : { removed: true };
    },
  } as unknown as AgentClient;
  try {
    const project = store.createProject("Route atomic writes");
    const environment = store.createEnvironment(project.id, "development");
    const service = store.createService(environment.id, "web", {
      source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 80,
      domains: ["route-atomic.example.test"], variables: {}, bindings: {}, limits: {},
    }, null);
    const group = new Groups(store).create(environment.id, { name: "routes" });
    const context = {
      store, agent, backups: {} as never, changes: {} as never,
      environmentId: environment.id, projectId: project.id, groupId: group.id, owner: true,
    };
    install(store);
    failSync = true;
    await assert.rejects(
      () => execute(context, "access", "create", {
        serviceId: service.serviceId, pathPrefix: "/members", mode: "member",
      }),
      /proxy unavailable/,
    );
    assert.equal(store.db.prepare("SELECT 1 FROM route_access_policies").get(), undefined);
    const ownerTable = store.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='ingress_policy_owners'",
    ).get();
    assert.equal(
      ownerTable
        ? store.db.prepare("SELECT 1 FROM ingress_policy_owners").get()
        : undefined,
      undefined,
    );
    assert.equal(store.db.prepare("SELECT 1 FROM platform_group_members WHERE group_id=?").get(group.id), undefined);

    failSync = false;
    const saved = await execute(context, "access", "create", {
      serviceId: service.serviceId, pathPrefix: "/members", mode: "member",
    }) as { id: string };
    failSync = true;
    await assert.rejects(
      () => execute(context, "access", "update", {
        serviceId: service.serviceId, id: saved.id, pathPrefix: "/changed", mode: "member",
      }),
      /proxy unavailable/,
    );
    assert.equal(
      (store.db.prepare("SELECT path_prefix FROM route_access_policies WHERE id=?")
        .get(saved.id) as { path_prefix: string }).path_prefix,
      "/members",
    );

    failSync = false;
    store.db.exec("CREATE TRIGGER reject_route_insert BEFORE INSERT ON route_access_policies WHEN NEW.path_prefix = '/rejected' BEGIN SELECT RAISE(ABORT, 'rejected insert'); END");
    await assert.rejects(
      () => execute(context, "access", "create", {
        serviceId: service.serviceId, pathPrefix: "/rejected", mode: "member",
      }),
      /rejected insert/,
    );
    assert.equal(
      (store.db.prepare("SELECT count(*) AS count FROM route_access_policies")
        .get() as { count: number }).count,
      1,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Route group cleanup retains ownership for remaining access and releases it after proxy removal", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-route-cleanup-owner-"));
  const store = new Store(directory);
  const calls: Array<{ domain: string; action: string }> = [];
  const agent = {
    platform: async (domain: string, action: string) => {
      calls.push({ domain, action });
      if (domain === "route-policies" && action === "sync") return { target: "knotplane-route-cleanup" };
      return { removed: true, runningReplicas: 1 };
    },
    reconcile: async () => undefined,
  } as unknown as AgentClient;
  try {
    const project = store.createProject("Route cleanup owner");
    const environment = store.createEnvironment(project.id, "development");
    const service = store.createService(environment.id, "web", {
      source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 80,
      domains: ["route-cleanup.example.test"], variables: {}, bindings: {}, limits: {},
    }, null);
    const first = new Groups(store).create(environment.id, { name: "first" });
    const second = new Groups(store).create(environment.id, { name: "second" });
    const base = {
      store, agent, backups: {} as never, changes: {} as never,
      environmentId: environment.id, projectId: project.id, owner: true,
    };
    await execute({ ...base, groupId: first.id }, "access", "create", {
      serviceId: service.serviceId, pathPrefix: "/first", mode: "member",
    });
    await execute({ ...base, groupId: second.id }, "access", "create", {
      serviceId: service.serviceId, pathPrefix: "/second", mode: "member",
    });
    await cleanupGroup({ ...base, agent }, first.id);
    assert.equal(
      (store.db.prepare("SELECT owner FROM ingress_policy_owners WHERE service_id=?")
        .get(service.serviceId) as { owner: string }).owner,
      "route",
    );
    assert.equal(
      (store.db.prepare("SELECT count(*) AS count FROM route_access_policies")
        .get() as { count: number }).count,
      1,
    );
    await assert.rejects(
      () => executeScaling({ ...base, groupId: environment.id }, "scale", "configure", {
        serviceId: service.serviceId, replicas: 1,
      }),
      /route access policies/,
    );
    await cleanupGroup({ ...base, agent }, second.id);
    assert.equal(store.db.prepare("SELECT 1 FROM ingress_policy_owners WHERE service_id=?").get(service.serviceId), undefined);
    await executeScaling({ ...base, groupId: environment.id }, "scale", "configure", {
      serviceId: service.serviceId, replicas: 1,
    });
    assert.ok(calls.some((call) => call.domain === "route-policies" && call.action === "remove"));
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Route group cleanup keeps the policy and owner when proxy removal fails", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-route-cleanup-retry-"));
  const store = new Store(directory);
  const agent = {
    platform: async (_domain: string, action: string) => {
      if (action === "remove") throw new Error("route proxy unavailable");
      return { target: "knotplane-route-retry" };
    },
  } as unknown as AgentClient;
  try {
    const project = store.createProject("Route cleanup retry");
    const environment = store.createEnvironment(project.id, "development");
    const service = store.createService(environment.id, "web", {
      source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 80,
      domains: ["route-cleanup-retry.example.test"], variables: {}, bindings: {}, limits: {},
    }, null);
    const group = new Groups(store).create(environment.id, { name: "routes" });
    const context = {
      store, agent, backups: {} as never, changes: {} as never,
      environmentId: environment.id, projectId: project.id, groupId: group.id, owner: true,
    };
    await execute(context, "access", "create", {
      serviceId: service.serviceId, pathPrefix: "/members", mode: "member",
    });
    await assert.rejects(
      () => cleanupGroup({ ...context, agent }, group.id),
      /route proxy unavailable/,
    );
    assert.ok(store.db.prepare("SELECT 1 FROM route_access_policies WHERE service_id=?").get(service.serviceId));
    assert.equal(
      (store.db.prepare("SELECT owner FROM ingress_policy_owners WHERE service_id=?")
        .get(service.serviceId) as { owner: string }).owner,
      "route",
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a pending Route Access sync cannot roll back an unrelated project", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-route-unrelated-write-"));
  const store = new Store(directory);
  let rejectSync!: (error: Error) => void;
  let entered!: () => void;
  const enteredSync = new Promise<void>((resolve) => { entered = resolve; });
  const agent = {
    platform: async () => {
      entered();
      return new Promise<never>((_resolve, reject) => { rejectSync = reject; });
    },
  } as unknown as AgentClient;
  try {
    const project = store.createProject("Route isolated write");
    const environment = store.createEnvironment(project.id, "development");
    const service = store.createService(environment.id, "web", {
      source: { kind: "image", image: "nginx:alpine" }, kind: "web", port: 80,
      domains: ["route-isolated.example.test"], variables: {}, bindings: {}, limits: {},
    }, null);
    const group = new Groups(store).create(environment.id, { name: "routes" });
    const context = {
      store, agent, backups: {} as never, changes: {} as never,
      environmentId: environment.id, projectId: project.id, groupId: group.id, owner: true,
    };
    const creating = execute(context, "access", "create", {
      serviceId: service.serviceId, pathPrefix: "/members", mode: "member",
    });
    await enteredSync;
    const unrelated = store.createProject("Must survive route failure");
    rejectSync(new Error("route proxy unavailable"));
    await assert.rejects(creating, /route proxy unavailable/);
    assert.ok(store.db.prepare("SELECT 1 FROM projects WHERE id=?").get(unrelated.id));
    assert.equal(store.db.prepare("SELECT 1 FROM route_access_policies WHERE service_id=?").get(service.serviceId), undefined);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
