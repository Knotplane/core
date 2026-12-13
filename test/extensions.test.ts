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
