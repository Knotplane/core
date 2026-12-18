import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";

function jsonRequest(
  path: string,
  body: unknown,
  cookie?: string,
  key?: string,
): Request {
  return new Request(`http://control.test${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://control.test",
      ...(cookie ? { cookie } : {}),
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

test("control API initializes, authenticates, queues services and hides variable values", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-api-"));
  const store = new Store(directory);
  const agent = {
    healthy: async () => true,
    logs: async () => ({ logs: "" }),
  } as unknown as AgentClient;
  const app = createApp({ allowPasswordSetupForTests: true,
    store,
    agent,
    reconciler: {
      reconcileOne: async () => undefined,
    } as unknown as Reconciler,
    resources: store.resources,
    resourceReconciler: {
      reconcileOne: async () => undefined,
    } as unknown as ResourceReconciler,
    publicDir: directory,
    sessionTtlMs: 60_000,
  });
  try {
    const setup = await app.request(
      jsonRequest("/api/v1/setup", {
        token: store.setupToken(),
        password: "a safely long local password",
      }),
    );
    assert.equal(setup.status, 201);
    const cookie = setup.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);

    const projectResponse = await app.request(
      jsonRequest("/api/v1/projects", { name: "Example" }, cookie),
    );
    const project = (await projectResponse.json()) as { id: string };
    const environmentResponse = await app.request(
      jsonRequest(
        "/api/v1/environments",
        { projectId: project.id, name: "Development" },
        cookie,
      ),
    );
    const environment = (await environmentResponse.json()) as { id: string };
    const service = {
      environmentId: environment.id,
      name: "worker",
      image: "busybox:1.36",
      variables: { API_TOKEN: "never-return-this" },
    };
    const first = await app.request(
      jsonRequest("/api/v1/services", service, cookie, "create-worker"),
    );
    assert.equal(first.status, 202);
    const replay = await app.request(
      jsonRequest("/api/v1/services", service, cookie, "create-worker"),
    );
    assert.equal(replay.status, 202);
    assert.deepEqual(await replay.json(), await first.clone().json());

    const state = await app.request(
      new Request("http://control.test/api/v1/state", { headers: { cookie } }),
    );
    const stateText = await state.text();
    assert.ok(stateText.includes("API_TOKEN"));
    assert.equal(stateText.includes("never-return-this"), false);

    const rpc = { port: 4100, versions: { v1: { getStats: { input: [], output: "number" } } } };
    const providerResponse = await app.request(jsonRequest("/api/v1/services", {
      environmentId: environment.id, name: "rpcbot", image: "busybox:1.36", rpc,
    }, cookie));
    assert.equal(providerResponse.status, 202);
    const providerId = ((await providerResponse.json()) as { serviceId: string }).serviceId;
    const callerResponse = await app.request(jsonRequest("/api/v1/services", {
      environmentId: environment.id, name: "rpccaller", image: "busybox:1.36",
      rpcBindings: { BOT: { service: "rpcbot", version: "v1", methods: ["getStats"] } },
    }, cookie));
    assert.equal(callerResponse.status, 202);
    const callerId = ((await callerResponse.json()) as { serviceId: string }).serviceId;
    const providerOperationId = (store.db.prepare("SELECT id FROM operations WHERE service_id = ? ORDER BY created_at DESC LIMIT 1").get(providerId) as { id: string }).id;
    const providerOperation = store.getOperation(providerOperationId)!;
    store.startOperation(providerOperation.id);
    store.completeOperation(providerOperation, { containerId: "rpcbot", state: "running" });
    const ordinaryDeploy = await app.request(jsonRequest(`/api/v1/services/${callerId}/deploy`, {
      image: "busybox:1.37",
    }, cookie));
    assert.equal(ordinaryDeploy.status, 202, "an ordinary deploy must retain omitted RPC config");
    assert.deepEqual(store.state().services.find((item) => item.id === callerId)?.rpcBindings, {
      BOT: { service: "rpcbot", version: "v1", methods: ["getStats"] },
    });

    const protectedEnvironment = await app.request(
      jsonRequest(
        "/api/v1/environments",
        { projectId: project.id, name: "Production" },
        cookie,
      ),
    );
    const protectedId = ((await protectedEnvironment.json()) as { id: string }).id;
    const rejected = await app.request(
      jsonRequest("/api/v1/services", {
        ...service,
        environmentId: protectedId,
        name: "must-be-approved",
      }, cookie),
    );
    assert.equal(rejected.status, 409);

    const planned = await app.request(
      jsonRequest("/api/v1/changes", {
        environmentId: protectedId,
        resources: [],
        services: [],
        actions: [],
      }, cookie),
    );
    assert.equal(planned.status, 201);
    const change = (await planned.json()) as { id: string; specHash: string; status: string };
    assert.equal(change.status, "awaiting_approval");
    const approved = await app.request(
      jsonRequest(`/api/v1/changes/${change.id}/approve`, { specHash: change.specHash }, cookie),
    );
    assert.equal(approved.status, 200);
    const hashRejected = await app.request(
      jsonRequest(`/api/v1/changes/${change.id}/apply`, { specHash: "different" }, cookie),
    );
    assert.equal(hashRejected.status, 409);

    const previewSourceResponse = await app.request(
      jsonRequest("/api/v1/environments", { projectId: project.id, name: "Preview source" }, cookie),
    );
    const previewSource = (await previewSourceResponse.json()) as { id: string };
    const previewResponse = await app.request(
      jsonRequest("/api/v1/previews", { sourceEnvironmentId: previewSource.id, name: "Preview" }, cookie),
    );
    assert.equal(previewResponse.status, 201);
    const preview = (await previewResponse.json()) as { environment: { id: string } };
    const closedPreview = await app.request(
      jsonRequest(`/api/v1/previews/${preview.environment.id}/close`, {}, cookie),
    );
    assert.equal(closedPreview.status, 200);
    assert.notEqual(((await closedPreview.json()) as { closedAt: number | null }).closedAt, null);
    const closedMutation = await app.request(
      jsonRequest("/api/v1/services", { ...service, environmentId: preview.environment.id, name: "after-close" }, cookie),
    );
    assert.equal(closedMutation.status, 409);

    const csrf = await app.request(new Request("http://control.test/api/v1/changes", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://elsewhere.test", cookie },
      body: JSON.stringify({ environmentId: protectedId }),
    }));
    assert.equal(csrf.status, 403);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("selected sync API requires an owner, same-origin, and an exact derived selection", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-selected-sync-api-"));
  const store = new Store(directory);
  const app = createApp({ allowPasswordSetupForTests: true,
    store,
    agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
    resources: store.resources,
    resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
    publicDir: directory,
    sessionTtlMs: 60_000,
  });
  try {
    const setup = await app.request(jsonRequest("/api/v1/setup", { token: store.setupToken(), password: "a safely long local password" }));
    const cookie = setup.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const project = store.createProject("Selected sync API");
    const source = store.createEnvironment(project.id, "development");
    const target = store.createEnvironment(project.id, "production");
    store.createService(source.id, "api", {
      source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: { SOURCE_SECRET: "never-copy" }, bindings: {}, limits: {},
    }, null);
    const body = { environmentId: target.id, sourceEnvironmentId: source.id, selection: { services: ["api"], resources: [] } };
    const unauthorized = await app.request(jsonRequest("/api/v1/changes/sync", body));
    assert.equal(unauthorized.status, 401);
    const crossOrigin = await app.request(new Request("http://control.test/api/v1/changes/sync", { method: "POST", headers: { "content-type": "application/json", origin: "https://elsewhere.test", cookie }, body: JSON.stringify(body) }));
    assert.equal(crossOrigin.status, 403);
    const planned = await app.request(jsonRequest("/api/v1/changes/sync", body, cookie));
    assert.equal(planned.status, 201);
    const change = await planned.json() as { status: string; items: Array<{ name: string }> };
    assert.equal(change.status, "awaiting_approval");
    assert.deepEqual(change.items.map((item) => item.name), ["api"]);
    const forged = await app.request(jsonRequest("/api/v1/changes/sync", { ...body, services: [{ name: "forged" }] }, cookie));
    assert.equal(forged.status, 409);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("control rejects unsupported sources before creating a service or operation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-source-api-"));
  const store = new Store(directory);
  const app = createApp({ allowPasswordSetupForTests: true,
    store,
    agent: {
      healthy: async () => true,
      logs: async () => ({ logs: "" }),
    } as unknown as AgentClient,
    reconciler: {
      reconcileOne: async () => undefined,
    } as unknown as Reconciler,
    resources: store.resources,
    resourceReconciler: {
      reconcileOne: async () => undefined,
    } as unknown as ResourceReconciler,
    publicDir: directory,
    sessionTtlMs: 60_000,
  });
  try {
    const setup = await app.request(
      jsonRequest("/api/v1/setup", {
        token: store.setupToken(),
        password: "a safely long local password",
      }),
    );
    const cookie = setup.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const project = (await (
      await app.request(
        jsonRequest("/api/v1/projects", { name: "Sources" }, cookie),
      )
    ).json()) as { id: string };
    const environment = (await (
      await app.request(
        jsonRequest(
          "/api/v1/environments",
          { projectId: project.id, name: "Development" },
          cookie,
        ),
      )
    ).json()) as { id: string };
    const base = { environmentId: environment.id, name: "source-test" };
    const badSpecs = [
      { ...base, git: { url: "git@github.com:acme/demo.git" } },
      { ...base, git: { url: "https://github.com/acme/demo" } },
      { ...base, git: { url: "https://github.com:8443/acme/demo.git" } },
      {
        ...base,
        git: { url: "https://owner:token@github.com/acme/demo.git" },
      },
      { ...base, git: { url: "https://github.com/acme/demo.git?ref=main" } },
      { ...base, git: { url: "https://github.com/acme/demo.git#main" } },
      {
        ...base,
        git: { url: "https://github.com/acme/demo.git", ref: "bad ref" },
      },
      {
        ...base,
        git: {
          url: "https://github.com/acme/demo.git",
          subdirectory: "../outside",
        },
      },
      { ...base, image: "BusyBox:latest" },
      {
        ...base,
        image: "busybox:1.36",
        git: { url: "https://github.com/acme/demo.git" },
      },
      { ...base, image: "busybox:1.36", variables: { bad_name: "value" } },
      {
        ...base,
        image: "busybox:1.36",
        variables: { KNOTPLANE_BINDINGS: "value" },
      },
      {
        ...base,
        image: "busybox:1.36",
        variables: { DB: "value" },
        bindings: { DB: "cc641b9a-d1b1-4ec5-9f7c-5b63e5422af8" },
      },
      { ...base, image: "busybox:1.36", links: { API_URL: "Bad_Service" } },
      { ...base, image: "busybox:1.36", links: { API_URL: "backend" }, variables: { API_URL: "collision" } },
    ];
    for (const spec of badSpecs) {
      const response = await app.request(
        jsonRequest("/api/v1/services", spec, cookie),
      );
      assert.equal(response.status, 400);
    }
    assert.equal(store.state().services.length, 0);
    assert.equal(
      (store.db.prepare("SELECT COUNT(*) AS count FROM operations").get() as {
        count: number;
      }).count,
      0,
    );

    const digest = "a".repeat(64);
    const created = await app.request(
      jsonRequest(
        "/api/v1/services",
        { ...base, image: `busybox@sha256:${digest}` },
        cookie,
        "valid-image",
      ),
    );
    assert.equal(created.status, 202);
    const createdBody = (await created.json()) as { serviceId: string };
    const deployed = await app.request(
      jsonRequest(
        `/api/v1/services/${createdBody.serviceId}/deploy`,
        {
          git: {
            url: "https://github.com/acme/demo.git",
            ref: "main",
            subdirectory: "apps/worker/",
          },
        },
        cookie,
        "valid-git",
      ),
    );
    assert.equal(deployed.status, 202);
    assert.equal(store.state().services.length, 1);
    assert.equal(
      (store.db.prepare("SELECT COUNT(*) AS count FROM operations").get() as {
        count: number;
      }).count,
      2,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
