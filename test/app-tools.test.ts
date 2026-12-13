import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentClient } from "../src/control/agent-client.ts";
import { Groups } from "../src/control/groups.ts";
import { Platform } from "../src/control/platform.ts";
import { Store } from "../src/control/store.ts";

test("registered application tools allow only their named Worker and fixed read target", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-app-tools-"));
  const store = new Store(directory);
  const originalNow = Date.now;
  let clock = originalNow();
  Date.now = () => clock;
  try {
    const project = store.createProject("Tools");
    const environment = store.createEnvironment(project.id, "development");
    const groups = new Groups(store);
    const source = groups.create(environment.id, { name: "source" });
    const consumer = groups.create(environment.id, { name: "consumer" });
    const outsider = groups.create(environment.id, { name: "outsider" });
    const agent = {
      platform: async (domain: string, action: string) => {
        if (domain === "runtime" && action === "run") return { status: "succeeded", durationMs: 1, output: { appTool: { name: "guild-read", input: { key: "guild" } } } };
        return {};
      },
    } as unknown as AgentClient;
    const platform = new Platform({ store, agent, backups: {} as never, changes: {} as never });
    const owner = (domain: string, action: string, input: Record<string, unknown>) => platform.executeOwner(domain, action, { environmentId: environment.id, groupId: source.id, ...input });
    const document = await owner("documents", "create", { name: "guilds" }) as { id: string };
    await owner("documents", "put", { resourceId: document.id, key: "guild", value: { id: "1", name: "Knotplane" } });
    const worker = await owner("workers", "create", { name: "reader", trusted: true, code: Buffer.from("async () => null").toString("base64url"), expiresInSeconds: 600 }) as { id: string };
    const tool = await owner("app-tools", "create", { name: "guild-read", workerId: worker.id, targetDomain: "documents", targetAction: "get", targetResourceId: document.id, expiresAt: clock + 120_000 }) as { id: string };

    const run = await owner("workers", "run", { workerId: worker.id, input: null }) as { appToolResult: { result: { value: { name: string } } } };
    assert.equal(run.appToolResult.result.value.name, "Knotplane");

    const share = groups.issueShare(source.id, { targetGroupId: consumer.id, resourceKind: "documents", resourceId: document.id, operations: ["documents.get"], expiresAt: clock + 90_000 });
    const consumerCapability = groups.issue(consumer.id, { audience: "client", operations: ["app-tools.invoke"], expiresAt: clock + 90_000 });
    const result = await platform.executeCapability(consumerCapability.token, "app-tools", "invoke", { environmentId: environment.id, groupId: consumer.id, audience: "client", toolId: tool.id, input: { key: "guild" } }) as { result: { value: { id: string } } };
    assert.equal(result.result.value.id, "1");
    await assert.rejects(platform.executeCapability(consumerCapability.token, "app-tools", "invoke", { environmentId: environment.id, groupId: consumer.id, audience: "client", toolId: tool.id, input: { key: "guild", resourceId: document.id } }), /reserved field/);

    const outsiderCapability = groups.issue(outsider.id, { audience: "client", operations: ["app-tools.invoke"], expiresAt: clock + 90_000 });
    await assert.rejects(platform.executeCapability(outsiderCapability.token, "app-tools", "invoke", { environmentId: environment.id, groupId: outsider.id, audience: "client", toolId: tool.id, input: { key: "guild" } }), /not shared/);
    groups.revokeShare(source.id, share.id);
    await assert.rejects(platform.executeCapability(consumerCapability.token, "app-tools", "invoke", { environmentId: environment.id, groupId: consumer.id, audience: "client", toolId: tool.id, input: { key: "guild" } }), /not shared/);

    await owner("app-tools", "revoke", { toolId: tool.id });
    await assert.rejects(owner("workers", "run", { workerId: worker.id, input: null }), /Application tool is unavailable/);
    const tool2 = await owner("app-tools", "create", { name: "guild-read-later", workerId: worker.id, targetDomain: "documents", targetAction: "get", targetResourceId: document.id, expiresAt: clock + 60_000 }) as { id: string };
    clock += 60_001;
    await assert.rejects(owner("app-tools", "invoke", { toolId: tool2.id, input: { key: "guild" } }), /Application tool is unavailable/);
    await owner("groups", "delete", { id: source.id });
    await platform.tick();
    const remaining = store.db.prepare("SELECT count(*) AS count FROM platform_app_tools WHERE group_id = ?").get(source.id) as { count: number };
    assert.equal(remaining.count, 0, "group cleanup removes its application tools");
  } finally {
    Date.now = originalNow;
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("application tools cannot cross environments or borrow another Worker identity", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-app-tools-scope-"));
  const store = new Store(directory);
  try {
    const project = store.createProject("Tool scope");
    const first = store.createEnvironment(project.id, "first");
    const second = store.createEnvironment(project.id, "second");
    const groups = new Groups(store);
    const firstGroup = groups.create(first.id, { name: "first-group" });
    const secondGroup = groups.create(second.id, { name: "second-group" });
    const platform = new Platform({
      store,
      agent: { platform: async () => ({ status: "succeeded", durationMs: 1, output: { appTool: { name: "read", input: { key: "x" } } } }) } as unknown as AgentClient,
      backups: {} as never,
      changes: {} as never,
    });
    const owner = (environmentId: string, groupId: string, domain: string, action: string, input: Record<string, unknown>) => platform.executeOwner(domain, action, { environmentId, groupId, ...input });
    const doc = await owner(first.id, firstGroup.id, "documents", "create", { name: "docs" }) as { id: string };
    await owner(first.id, firstGroup.id, "documents", "put", { resourceId: doc.id, key: "x", value: { active: true } });
    const one = await owner(first.id, firstGroup.id, "workers", "create", { name: "one", trusted: true, code: Buffer.from("async () => null").toString("base64url"), expiresInSeconds: 600 }) as { id: string };
    const two = await owner(first.id, firstGroup.id, "workers", "create", { name: "two", trusted: true, code: Buffer.from("async () => null").toString("base64url"), expiresInSeconds: 600 }) as { id: string };
    await assert.rejects(owner(first.id, firstGroup.id, "workers", "run", { workerId: one.id }), /unavailable to this worker/);
    const tool = await owner(first.id, firstGroup.id, "app-tools", "create", { name: "read", workerId: one.id, targetDomain: "documents", targetAction: "get", targetResourceId: doc.id, expiresAt: Date.now() + 120_000 }) as { id: string };
    await assert.rejects(owner(first.id, firstGroup.id, "workers", "run", { workerId: two.id }), /unavailable to this worker/);
    const cap = groups.issue(secondGroup.id, { audience: "client", operations: ["app-tools.invoke"], expiresAt: Date.now() + 60_000 });
    await assert.rejects(platform.executeCapability(cap.token, "app-tools", "invoke", { environmentId: second.id, groupId: secondGroup.id, audience: "client", toolId: tool.id, input: {} }), /unavailable/);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
