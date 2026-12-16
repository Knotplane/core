import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Changes } from "../src/control/changes.ts";
import { execute, install, removeGroup } from "../src/control/extensions.ts";
import { Groups } from "../src/control/groups.ts";
import type { PlatformContext } from "../src/control/platform-contract.ts";
import { Store } from "../src/control/store.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-extensions-"));
  const store = new Store(directory);
  const project = store.createProject("Extensions");
  const environment = store.createEnvironment(project.id, "development");
  const groups = new Groups(store);
  const group = groups.create(environment.id, { name: "integrations" });
  const context: PlatformContext = {
    store,
    agent: {} as never,
    backups: {} as never,
    changes: new Changes(store),
    environmentId: environment.id,
    projectId: project.id,
    groupId: group.id,
    owner: true,
  };
  install(store);
  return { directory, store, context };
}

function close(value: ReturnType<typeof fixture>) {
  value.store.close();
  rmSync(value.directory, { recursive: true, force: true });
}

async function call(
  context: PlatformContext,
  domain: string,
  action: string,
  input: Record<string, unknown> = {},
) {
  return execute(context, domain, action, input);
}

const manifest = {
  apiVersion: "knotplane.platform/v1",
  operations: ["documents.put", "documents.get"],
  tools: ["save-note"],
};

async function withEnvironment(
  values: Record<string, string | undefined>,
  run: () => Promise<void>,
): Promise<void> {
  const previous = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  ) as Record<string, string | undefined>;
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("plugins are declarative, preserve connections, and dispatch only declared scoped operations", async () => {
  const f = fixture();
  try {
    await assert.rejects(
      () =>
        call(f.context, "plugins", "install", {
          name: "bad",
          version: "1.0.0",
          manifest: { ...manifest, code: "process.exit()" },
        }),
      /cannot contain code/,
    );
    const data = await import("../src/control/data-plane.ts");
    data.install(f.store);
    const database = (await data.execute(f.context, "documents", "create", {
      name: "notes",
    })) as { id: string };
    const plugin = (await call(f.context, "plugins", "install", {
      name: "notes-plugin",
      version: "1.0.0",
      manifest,
    })) as { id: string; enabled: boolean; operations: string[] };
    assert.equal(plugin.enabled, true);
    assert.deepEqual(plugin.operations, ["documents.get", "documents.put"]);
    const saved = (await call(f.context, "plugins", "invoke", {
      pluginId: plugin.id,
      operation: "documents.put",
      arguments: {
        resourceId: database.id,
        key: "first",
        value: { title: "Scoped" },
      },
    })) as { key: string };
    assert.equal(saved.key, "first");
    await assert.rejects(
      () =>
        call(f.context, "plugins", "invoke", {
          pluginId: plugin.id,
          operation: "queues.send",
          arguments: {},
        }),
      /not declared/,
    );
    const connection = (await call(f.context, "plugins", "connect", {
      pluginId: plugin.id,
      name: "external",
      externalRef: "account_123",
      config: { apiKey: "not-in-list-output" },
    })) as { id: string; hasExternalReference: boolean };
    assert.equal(connection.hasExternalReference, true);
    const listed = (await call(f.context, "plugins", "connections")) as Array<
      Record<string, unknown>
    >;
    assert.equal(JSON.stringify(listed).includes("not-in-list-output"), false);
    const disabled = (await call(f.context, "plugins", "disable", {
      pluginId: plugin.id,
    })) as { enabled: boolean };
    assert.equal(disabled.enabled, false);
    await assert.rejects(
      () =>
        call(f.context, "plugins", "invoke", {
          pluginId: plugin.id,
          operation: "documents.get",
          arguments: { resourceId: database.id, key: "first" },
        }),
      /disabled/,
    );
    const detached = (await call(f.context, "plugins", "detach", {
      connectionId: connection.id,
    })) as { state: string; hasExternalReference: boolean };
    assert.equal(detached.state, "detached");
    assert.equal(detached.hasExternalReference, false);
  } finally {
    close(f);
  }
});

test("plugin administration remains owner-only and group-scoped", async () => {
  const f = fixture();
  try {
    await assert.rejects(
      () =>
        call({ ...f.context, owner: false }, "plugins", "install", {
          name: "denied",
          version: "1.0.0",
          manifest,
        }),
      /owner/,
    );
    const plugin = (await call(f.context, "plugins", "install", {
      name: "owned",
      version: "1.0.0",
      manifest,
    })) as { id: string };
    const other = { ...f.context, groupId: crypto.randomUUID() };
    assert.deepEqual(await call(other, "plugins", "list"), []);
    await assert.rejects(
      () =>
        call(other, "plugins", "invoke", {
          pluginId: plugin.id,
          operation: "documents.get",
          arguments: {},
        }),
      /unavailable/,
    );
  } finally {
    close(f);
  }
});

test("MCP inspection is scoped and proposals create a regular unapproved Change without secrets", async () => {
  const f = fixture();
  try {
    const tools = (await call(f.context, "mcp", "list")) as Array<{
      name: string;
    }>;
    assert.deepEqual(
      tools.map((item) => item.name),
      [
        "knotplane_environment_inspect",
        "knotplane_services_list",
        "knotplane_resources_list",
        "knotplane_changes_plan",
        "knotplane_ai_changes_plan",
      ],
    );
    const environment = (await call(f.context, "mcp", "inspect", {
      tool: "environment.inspect",
    })) as { id: string };
    assert.equal(environment.id, f.context.environmentId);
    const proposal = (await call(f.context, "mcp", "propose", {
      payload: {
        services: [
          { name: "tool-web", kind: "web", image: "busybox:1.36", port: 3000 },
        ],
      },
    })) as { id: string; status: string; environmentId: string };
    assert.equal(proposal.environmentId, f.context.environmentId);
    assert.equal(proposal.status, "validated");
    assert.ok(f.context.changes.get(proposal.id));
    await assert.rejects(
      () =>
        call(f.context, "mcp", "propose", {
          payload: {
            services: [{ name: "leak", variables: { SECRET: "value" } }],
          },
        }),
      /secret or variable/,
    );
    await assert.rejects(
      () =>
        call({ ...f.context, owner: false }, "mcp", "propose", { payload: {} }),
      /owner/,
    );
  } finally {
    close(f);
  }
});

test("AI planning only creates validated drafts and can use the deterministic operator adapter", async () => {
  const f = fixture();
  try {
    await withEnvironment({ KNOTPLANE_AI_PLANNER_ADAPTER: "deterministic" }, async () => {
      const proposal = (await call(f.context, "mcp", "ai_propose", {
        request: "create web ai-web using image nginx:1.27 on port 8080",
      })) as {
        id: string;
        status: string;
        planner: { adapter: string };
      };
      assert.equal(proposal.status, "validated");
      assert.equal(proposal.planner.adapter, "deterministic");
      assert.ok(f.context.changes.get(proposal.id));
      await assert.rejects(
        () => call(f.context, "mcp", "ai_propose", {
          request: "create web leak using image nginx:1.27 on port 8080 with api key abc",
        }),
        /secret material/,
      );
    });
  } finally {
    close(f);
  }
});

test("AI planning uses an operator-allowlisted endpoint and still validates its draft", async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  try {
    await withEnvironment({
      KNOTPLANE_AI_PLANNER_ADAPTER: undefined,
      KNOTPLANE_AI_PLANNER_URL: "https://planner.example.test/v1/plan",
      KNOTPLANE_AI_PLANNER_HOSTS: "planner.example.test",
      KNOTPLANE_AI_PLANNER_TOKEN: "operator-token",
    }, async () => {
      globalThis.fetch = (async (url, init) => {
        assert.equal(String(url), "https://planner.example.test/v1/plan");
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer operator-token");
        const request = JSON.parse(String(init?.body)) as { request: string; environment: { id: string } };
        assert.equal(request.request, "please create a cache");
        assert.equal(request.environment.id, f.context.environmentId);
        return new Response(JSON.stringify({
          payload: { resources: [{ name: "cache", type: "valkey" }], services: [], actions: [] },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;
      const proposal = (await call(f.context, "mcp", "ai_propose", {
        request: "please create a cache",
      })) as { status: string; planner: { adapter: string } };
      assert.equal(proposal.status, "validated");
      assert.equal(proposal.planner.adapter, "remote");
    });
  } finally {
    globalThis.fetch = originalFetch;
    close(f);
  }
});

test("external planner responses count chunked bytes instead of trusting Content-Length", async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  try {
    await withEnvironment({
      KNOTPLANE_AI_PLANNER_ADAPTER: undefined,
      KNOTPLANE_AI_PLANNER_URL: "https://planner.example.test/v1/plan",
      KNOTPLANE_AI_PLANNER_HOSTS: "planner.example.test",
      KNOTPLANE_AI_PLANNER_TOKEN: "operator-token",
    }, async () => {
      let cancelled = false;
      globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(128 * 1024 + 1))); },
        cancel() { cancelled = true; },
      }), {
        status: 200,
        headers: { "content-type": "application/json", "content-length": "1" },
      })) as typeof fetch;
      await assert.rejects(
        () => call(f.context, "mcp", "ai_propose", { request: "please create a cache" }),
        /size limit/,
      );
      assert.equal(cancelled, true);
    });
  } finally {
    globalThis.fetch = originalFetch;
    close(f);
  }
});

test("provider inspection is owner-only, host-allowlisted, and strips response secrets", async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  try {
    const providerManifest = {
      ...manifest,
      provider: { inspect: true },
    };
    const plugin = (await call(f.context, "plugins", "install", {
      name: "provider-plugin",
      version: "1.0.0",
      manifest: providerManifest,
    })) as { id: string };
    const connected = (await call(f.context, "plugins", "connect", {
      pluginId: plugin.id,
      name: "external",
      externalRef: "project_123",
      config: {
        endpoint: "https://provider.example.test/inspect",
        token: "provider-secret",
      },
    })) as { id: string };
    await withEnvironment({ KNOTPLANE_PROVIDER_INSPECT_HOSTS: "provider.example.test" }, async () => {
      globalThis.fetch = (async (url, init) => {
        assert.equal(String(url), "https://provider.example.test/inspect");
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer provider-secret");
        assert.deepEqual(JSON.parse(String(init?.body)), { action: "inspect", externalRef: "project_123" });
        return new Response(JSON.stringify({ status: "ready", accessToken: "do-not-return", nested: { password: "do-not-return", ok: true } }), { status: 200 });
      }) as typeof fetch;
      const result = (await call(f.context, "plugins", "inspect", {
        pluginId: plugin.id,
        connectionId: connected.id,
      })) as { metadata: Record<string, unknown> };
      assert.deepEqual(result.metadata, { status: "ready", nested: { ok: true } });
      await assert.rejects(
        () => call({ ...f.context, owner: false }, "plugins", "inspect", {
          pluginId: plugin.id,
          connectionId: connected.id,
        }),
        /owner/,
      );
    });
  } finally {
    globalThis.fetch = originalFetch;
    close(f);
  }
});

test("managed provider lifecycle is allowlisted and cannot delete imported resources", async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  try {
    const plugin = (await call(f.context, "plugins", "install", {
      name: "managed-provider", version: "1.0.0",
      manifest: { ...manifest, provider: { manage: true } },
    })) as { id: string };
    await withEnvironment({ KNOTPLANE_PROVIDER_MANAGE_HOSTS: "provider.example.test" }, async () => {
      const requests: Array<Record<string, unknown>> = [];
      globalThis.fetch = (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push(body);
        if (body.action === "create") return new Response(JSON.stringify({ externalRef: "remote-123", metadata: { token: "hidden", status: "created" } }), { status: 200 });
        return new Response(JSON.stringify({ metadata: { status: body.action } }), { status: 200 });
      }) as typeof fetch;
      const created = (await call(f.context, "plugins", "provision", {
        pluginId: plugin.id, name: "managed", config: { endpoint: "https://provider.example.test/v1", token: "provider-token" }, payload: { region: "jp" },
      })) as { connection: { id: string; ownership: string }; metadata: Record<string, unknown> };
      assert.equal(created.connection.ownership, "managed");
      assert.deepEqual(created.metadata, { status: "created" });
      await call(f.context, "plugins", "providerUpdate", { pluginId: plugin.id, connectionId: created.connection.id, payload: { size: "small" } });
      const deleted = (await call(f.context, "plugins", "providerDelete", { pluginId: plugin.id, connectionId: created.connection.id })) as { state: string };
      assert.equal(deleted.state, "detached");
      assert.deepEqual(requests.map((request) => request.action), ["create", "update", "delete"]);
      const imported = (await call(f.context, "plugins", "connect", {
        pluginId: plugin.id, name: "imported", externalRef: "manual-remote", config: { endpoint: "https://provider.example.test/v1", token: "provider-token" },
      })) as { id: string };
      await assert.rejects(
        () => call(f.context, "plugins", "providerDelete", { pluginId: plugin.id, connectionId: imported.id }),
        /Imported/,
      );
    });
  } finally {
    globalThis.fetch = originalFetch;
    close(f);
  }
});

test("managed provider creation persists an idempotent intent before dispatch and supports re-creation", async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  try {
    const plugin = (await call(f.context, "plugins", "install", {
      name: "idempotent-provider", version: "1.0.0",
      manifest: { ...manifest, provider: { manage: true } },
    })) as { id: string };
    await withEnvironment({ KNOTPLANE_PROVIDER_MANAGE_HOSTS: "provider.example.test" }, async () => {
      const keys: string[] = [];
      let createAttempts = 0;
      globalThis.fetch = (async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as { action: string };
        if (request.action === "create") {
          keys.push(new Headers(init?.headers).get("idempotency-key") ?? "");
          createAttempts += 1;
          if (createAttempts === 1) throw new Error("provider timeout after accepting request");
          return new Response(JSON.stringify({ externalRef: "remote-idempotent" }), { status: 200 });
        }
        return new Response(JSON.stringify({ metadata: { status: request.action } }), { status: 200 });
      }) as typeof fetch;
      const input = {
        pluginId: plugin.id,
        name: "orders",
        config: { endpoint: "https://provider.example.test/v1", token: "operator-secret" },
        payload: { region: "jp", plan: "small" },
      };
      await assert.rejects(() => call(f.context, "plugins", "provision", input), /provider timeout/);
      await assert.rejects(
        () => call(f.context, "plugins", "provision", { ...input, payload: { region: "us" } }),
        /different content/,
      );
      assert.equal(keys.length, 1, "a conflicting request is rejected before provider dispatch");
      const retried = (await call(f.context, "plugins", "provision", input)) as { connection: { id: string } };
      assert.equal(keys.length, 2);
      assert.ok(keys[0]);
      assert.equal(keys[0], keys[1], "retry uses the persisted provider idempotency key");
      await call(f.context, "plugins", "provision", input);
      assert.equal(keys.length, 2, "a completed intent converges without a new provider create");
      const parallel = { ...input, name: "parallel" };
      const [first, second] = await Promise.all([
        call(f.context, "plugins", "provision", parallel),
        call(f.context, "plugins", "provision", parallel),
      ]) as Array<{ connection: { id: string } }>;
      assert.equal(first.connection.id, second.connection.id, "parallel creators converge on one local connection");
      assert.equal(keys.length, 4);
      assert.equal(keys[2], keys[3], "parallel creates use the same persisted provider key");
      await call(f.context, "plugins", "providerDelete", { pluginId: plugin.id, connectionId: retried.connection.id });
      await call(f.context, "plugins", "provision", input);
      assert.equal(keys.length, 5);
      assert.notEqual(keys[1], keys[4], "delete/re-create uses a fresh lifecycle intent");
    });
  } finally {
    globalThis.fetch = originalFetch;
    close(f);
  }
});

test("provider delete intent survives response loss, local rollback, concurrent retry, and re-creation", async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  const restart = { store: null as Store | null };
  try {
    const plugin = (await call(f.context, "plugins", "install", {
      name: "durable-delete-provider", version: "1.0.0",
      manifest: { ...manifest, provider: { manage: true } },
    })) as { id: string };
    await withEnvironment({ KNOTPLANE_PROVIDER_MANAGE_HOSTS: "provider.example.test" }, async () => {
      const deleteKeys: string[] = [];
      let deletes = 0;
      globalThis.fetch = (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { action: string };
        if (body.action === "create") return new Response(JSON.stringify({ externalRef: `remote-${deletes}` }), { status: 200 });
        if (body.action === "delete") {
          deleteKeys.push(new Headers(init?.headers).get("idempotency-key") ?? "");
          deletes += 1;
          if (deletes === 1) throw new Error("response lost after provider accepted delete");
          return new Response(JSON.stringify({ metadata: { deleted: true } }), { status: 200 });
        }
        return new Response(JSON.stringify({ metadata: {} }), { status: 200 });
      }) as typeof fetch;
      const provision = {
        pluginId: plugin.id,
        name: "durable",
        config: { endpoint: "https://provider.example.test/v1", token: "operator-secret" },
        payload: { region: "jp" },
      };
      const created = (await call(f.context, "plugins", "provision", provision)) as { connection: { id: string } };
      await assert.rejects(
        () => call(f.context, "plugins", "providerDelete", { pluginId: plugin.id, connectionId: created.connection.id, payload: { reason: "retire" } }),
        /response lost/,
      );
      const pending = f.store.db.prepare("SELECT state, request_secret FROM platform_plugin_provider_delete_intents WHERE connection_id = ?")
        .get(created.connection.id) as { state: string; request_secret: string };
      assert.equal(pending.state, "pending");
      assert.notEqual(pending.request_secret, "", "pending retries retain only their encrypted request");
      await assert.rejects(
        () => call(f.context, "plugins", "providerUpdate", { pluginId: plugin.id, connectionId: created.connection.id, payload: {} }),
        /deletion is in progress/,
      );
      await assert.rejects(
        () => call(f.context, "plugins", "provision", provision),
        /deletion is in progress/,
      );

      // A control restart must retain the encrypted retry request and key.
      f.store.close();
      restart.store = new Store(f.directory);
      const restartContext: PlatformContext = { ...f.context, store: restart.store, changes: new Changes(restart.store) };
      restart.store.db.exec("CREATE TRIGGER block_provider_detach BEFORE UPDATE ON platform_plugin_connections WHEN NEW.state = 'detached' BEGIN SELECT RAISE(ABORT, 'local detach failure'); END;");
      await assert.rejects(
        () => call(restartContext, "plugins", "providerDelete", { pluginId: plugin.id, connectionId: created.connection.id, payload: { reason: "retire" } }),
        /local detach failure/,
      );
      assert.equal((restart.store.db.prepare("SELECT state FROM platform_plugin_connections WHERE id = ?").get(created.connection.id) as { state: string }).state, "connected");
      assert.notEqual((restart.store.db.prepare("SELECT request_secret FROM platform_plugin_provider_delete_intents WHERE connection_id = ?").get(created.connection.id) as { request_secret: string }).request_secret, "");
      restart.store.db.exec("DROP TRIGGER block_provider_detach");
      const [first, second] = await Promise.all([
        call(restartContext, "plugins", "providerDelete", { pluginId: plugin.id, connectionId: created.connection.id, payload: { reason: "retire" } }),
        call(restartContext, "plugins", "providerDelete", { pluginId: plugin.id, connectionId: created.connection.id, payload: { reason: "retire" } }),
      ]) as Array<{ state: string }>;
      assert.equal(first.state, "detached");
      assert.equal(second.state, "detached");
      assert.ok(deleteKeys.every((key) => key === deleteKeys[0]), "all retries use one durable delete key");
      const completedSecret = restart.store.db.prepare("SELECT request_secret, external_ref FROM platform_plugin_provider_delete_intents WHERE connection_id = ?")
        .get(created.connection.id) as { request_secret: string; external_ref: string };
      assert.equal(completedSecret.request_secret, "", "completion destroys replay-only secrets");
      assert.equal(completedSecret.external_ref, "", "completion destroys external identifiers");

      const recreated = (await call(restartContext, "plugins", "provision", provision)) as { connection: { id: string } };
      assert.notEqual(recreated.connection.id, created.connection.id);
      // Simulate a database written by the previous implementation, where a
      // completed intent still had an encrypted request. install() must tombstone it before replay.
      restart.store.db.prepare("UPDATE platform_plugin_provider_delete_intents SET request_secret = ?, external_ref = ? WHERE connection_id = ?")
        .run(restart.store.vault.encrypt({ config: provision.config, payload: provision.payload }), "legacy-remote", created.connection.id);
      restart.store.close();
      restart.store = new Store(f.directory);
      const repairedContext: PlatformContext = { ...f.context, store: restart.store, changes: new Changes(restart.store) };
      const oldReplay = await call(repairedContext, "plugins", "providerDelete", { pluginId: plugin.id, connectionId: created.connection.id, payload: { reason: "retire" } }) as { state: string };
      assert.equal(oldReplay.state, "detached");
      const repairedSecret = restart.store.db.prepare("SELECT request_secret, external_ref FROM platform_plugin_provider_delete_intents WHERE connection_id = ?")
        .get(created.connection.id) as { request_secret: string; external_ref: string };
      assert.equal(repairedSecret.request_secret, "", "restart repair permanently removes legacy secrets");
      assert.equal(repairedSecret.external_ref, "", "restart repair removes legacy identifiers");
      assert.equal((restart.store.db.prepare("SELECT state FROM platform_plugin_connections WHERE id = ?").get(recreated.connection.id) as { state: string }).state, "connected");
    });
  } finally {
    globalThis.fetch = originalFetch;
    restart.store?.close();
    if (!restart.store) f.store.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("group cleanup deletes encrypted plugin connection state without affecting another group", async () => {
  const f = fixture();
  try {
    const groups = new Groups(f.store);
    const otherGroup = groups.create(f.context.environmentId, {
      name: "other-integrations",
    });
    const other = { ...f.context, groupId: otherGroup.id };
    const primaryPlugin = (await call(f.context, "plugins", "install", {
      name: "primary-plugin",
      version: "1.0.0",
      manifest,
    })) as { id: string };
    const otherPlugin = (await call(other, "plugins", "install", {
      name: "other-plugin",
      version: "1.0.0",
      manifest,
    })) as { id: string };
    await call(f.context, "plugins", "connect", {
      pluginId: primaryPlugin.id,
      name: "primary-connection",
      config: { password: "must-be-deleted" },
    });
    await call(other, "plugins", "connect", {
      pluginId: otherPlugin.id,
      name: "other-connection",
      config: { password: "must-remain" },
    });
    assert.equal(
      (
        f.store.db
          .prepare(
            "SELECT count(*) AS count FROM platform_plugin_connections WHERE group_id = ?",
          )
          .get(f.context.groupId) as { count: number }
      ).count,
      1,
    );
    removeGroup(f.store, f.context.groupId);
    removeGroup(f.store, f.context.groupId);
    assert.equal(
      (
        f.store.db
          .prepare(
            "SELECT count(*) AS count FROM platform_plugin_connections WHERE group_id = ?",
          )
          .get(f.context.groupId) as { count: number }
      ).count,
      0,
    );
    assert.equal(
      (
        f.store.db
          .prepare(
            "SELECT count(*) AS count FROM platform_plugins WHERE group_id = ?",
          )
          .get(f.context.groupId) as { count: number }
      ).count,
      0,
    );
    assert.equal(
      ((await call(other, "plugins", "list")) as unknown[]).length,
      1,
    );
    const otherConnections = (await call(
      other,
      "plugins",
      "connections",
    )) as unknown[];
    assert.equal(otherConnections.length, 1);
  } finally {
    close(f);
  }
});
