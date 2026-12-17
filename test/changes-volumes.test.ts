import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Changes } from "../src/control/changes.ts";
import { Store } from "../src/control/store.ts";
import type { ServiceSpec } from "../src/control/types.ts";

function withChanges(run: (store: Store, changes: Changes) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-changes-volumes-"));
  const store = new Store(directory);
  try { run(store, new Changes(store)); }
  finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
}

function service(store: Store, environmentId: string, name: string) {
  const value = store.state().services.find((entry) => entry.environmentId === environmentId && entry.name === name);
  assert.ok(value, `service ${name} is missing`);
  return value;
}

function apply(changes: Changes, id: string, hash: string) {
  const approved = changes.act(id, "approve", hash);
  return changes.act(approved.id, "apply", approved.specHash);
}

const sourceSpec: ServiceSpec = {
  source: { kind: "image", image: "busybox:1.36" }, kind: "bot", domains: [], variables: {}, bindings: {}, limits: {},
};

test("Change plans preserve, replace, and explicitly detach service volumes", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Volume change lifecycle");
    const environment = store.createEnvironment(project.id, "production");
    const initialVolumes = [{ name: "state", mountPath: "/var/lib/api" }];

    const created = changes.plan({
      environmentId: environment.id,
      services: [{ name: "api", kind: "bot", image: "busybox:1.36", volumes: initialVolumes }],
    });
    assert.equal(created.status, "awaiting_approval");
    apply(changes, created.id, created.specHash);
    assert.deepEqual(service(store, environment.id, "api").volumes, initialVolumes);

    // Omitting `volumes` while changing the image keeps the existing managed
    // volume declaration. Planning itself has no side effect on the revision.
    const unchangedBeforeApply = service(store, environment.id, "api").revisionId;
    const omitted = changes.plan({
      environmentId: environment.id,
      services: [{ name: "api", kind: "bot", image: "busybox:1.37" }],
    });
    assert.equal(omitted.items[0]?.action, "update");
    assert.equal(omitted.items[0]?.fields?.includes("volumes"), false);
    assert.equal(service(store, environment.id, "api").revisionId, unchangedBeforeApply);
    apply(changes, omitted.id, omitted.specHash);
    assert.deepEqual(service(store, environment.id, "api").volumes, initialVolumes);

    const replacementVolumes = [{ name: "state", mountPath: "/srv/state", readOnly: true }];
    const replaced = changes.plan({
      environmentId: environment.id,
      services: [{ name: "api", kind: "bot", image: "busybox:1.37", volumes: replacementVolumes }],
    });
    assert.deepEqual(replaced.items[0]?.fields, ["volumes"]);
    apply(changes, replaced.id, replaced.specHash);
    assert.deepEqual(service(store, environment.id, "api").volumes, replacementVolumes);

    const detached = changes.plan({
      environmentId: environment.id,
      services: [{ name: "api", kind: "bot", image: "busybox:1.37", volumes: [] }],
    });
    assert.deepEqual(detached.items[0]?.fields, ["volumes"]);
    apply(changes, detached.id, detached.specHash);
    assert.deepEqual(service(store, environment.id, "api").volumes, []);
  }));

test("sync and preview copy volume declarations without sharing service identity", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Volume sync");
    const source = store.createEnvironment(project.id, "development");
    const target = store.createEnvironment(project.id, "staging");
    const sourceVolumes = [{ name: "uploads", mountPath: "/data/uploads" }];
    const sourceService = store.createService(source.id, "api", { ...sourceSpec, volumes: sourceVolumes }, null);
    const targetService = store.createService(target.id, "api", {
      ...sourceSpec,
      source: { kind: "image", image: "busybox:1.35" },
      volumes: [{ name: "legacy", mountPath: "/data/legacy" }],
    }, null);

    const sync = changes.planSelectedSync({
      environmentId: target.id,
      sourceEnvironmentId: source.id,
      selection: { services: ["api"], resources: [] },
    });
    assert.equal(sync.items.find((item) => item.name === "api")?.fields?.includes("volumes"), true);
    changes.act(sync.id, "apply", sync.specHash);
    assert.deepEqual(service(store, target.id, "api").volumes, sourceVolumes);
    assert.notEqual(targetService.serviceId, sourceService.serviceId, "each environment retains an independent service identity for Agent-owned volumes");

    const preview = changes.preview({ sourceEnvironmentId: source.id, name: "pr-volumes" });
    assert.equal(preview.change.status, "applying");
    const previewService = service(store, preview.environment.id, "api");
    assert.deepEqual(previewService.volumes, sourceVolumes);
    assert.notEqual(previewService.id, sourceService.serviceId, "a preview receives its own service identity and therefore its own managed volume names");
  }));

test("a sync explicitly clears stale target volume declarations without replacing the service", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Volume sync removal");
    const source = store.createEnvironment(project.id, "development");
    const target = store.createEnvironment(project.id, "production");
    store.createService(source.id, "api", sourceSpec, null);
    const targetService = store.createService(target.id, "api", {
      ...sourceSpec,
      volumes: [{ name: "legacy", mountPath: "/var/lib/legacy" }],
    }, null);

    const sync = changes.planSelectedSync({
      environmentId: target.id,
      sourceEnvironmentId: source.id,
      selection: { services: ["api"], resources: [] },
    });
    const item = sync.items.find((entry) => entry.name === "api")!;
    assert.equal(sync.status, "awaiting_approval");
    assert.equal(item.action, "update");
    assert.equal(item.fields?.includes("volumes"), true);

    apply(changes, sync.id, sync.specHash);
    const updated = service(store, target.id, "api");
    assert.equal(updated.id, targetService.serviceId, "a declaration update does not replace the existing service or delete its Agent-owned volume data");
    assert.deepEqual(updated.volumes, []);
  }));

test("implicit RPC provider refresh carries its existing volume declaration", () =>
  withChanges((store, changes) => {
    const project = store.createProject("Volume RPC refresh");
    const environment = store.createEnvironment(project.id, "development");
    const providerVolumes = [{ name: "cache", mountPath: "/var/cache/bot" }];
    const provider = store.createService(environment.id, "bot", {
      ...sourceSpec,
      volumes: providerVolumes,
      rpc: { port: 4100, versions: { v1: { getStats: { input: [], output: "number" } } } },
    }, null);
    const caller = store.createService(environment.id, "api", sourceSpec, null);

    const planned = changes.planServiceRpc(caller.serviceId, {
      rpcBindings: { BOT: { service: "bot", version: "v1", methods: ["getStats"] } },
    });
    const encrypted = store.db.prepare("SELECT encrypted_payload FROM changes WHERE id = ?").get(planned.id) as { encrypted_payload: string };
    const declaration = store.vault.decrypt<{ services: Array<{ name: string; volumes?: unknown }> }>(encrypted.encrypted_payload);
    assert.deepEqual(declaration.services.find((entry) => entry.name === "bot")?.volumes, providerVolumes);

    changes.act(planned.id, "apply", planned.specHash);
    assert.deepEqual(service(store, environment.id, "bot").volumes, providerVolumes);
    assert.equal(service(store, environment.id, "bot").id, provider.serviceId);
  }));
