import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyComposeImport, planComposeImport } from "../src/control/compose-import.ts";
import { Store } from "../src/control/store.ts";

const compose = `name: shop
services:
  db:
    image: postgres:17
    environment:
      POSTGRES_DB: shop
  api:
    image: ghcr.io/example/api:1
    ports:
      - "3000:3000"
    depends_on:
      - db
    environment:
      APP_MODE: production
    volumes:
      - uploads:/srv/uploads
volumes:
  uploads:
`;

test("plans a Compose app without executing its compose commands", () => {
  const plan = planComposeImport(compose);
  assert.equal(plan.projectName, "shop");
  assert.deepEqual(plan.resources, [{ name: "db", type: "postgresql" }]);
  assert.equal(plan.services.length, 1);
  assert.equal(plan.services[0]!.name, "api");
  assert.equal(plan.services[0]!.spec.kind, "web");
  assert.equal(plan.services[0]!.spec.port, 3000);
  assert.deepEqual(plan.services[0]!.sourcePorts, ["3000:3000"]);
  assert.deepEqual(plan.services[0]!.resourceNames, ["db"]);
  assert.deepEqual(plan.services[0]!.spec.volumes, [{ name: "uploads", mountPath: "/srv/uploads" }]);
  assert.equal(plan.estimatedDowntime, "none");
});

test("keeps Compose ports for review and leaves them unpublished until an operator selects a target", () => {
  const plan = planComposeImport(`services:\n  app:\n    image: nginx:1\n    ports:\n      - "8088:80"\n`);
  const directory = mkdtempSync(join(tmpdir(), "knotplane-compose-publication-"));
  const store = new Store(directory);
  try {
    const privateImport = applyComposeImport(plan, store, store.resources);
    const privateService = store.state().services.find((item) => item.id === privateImport.serviceIds[0])!;
    assert.deepEqual(privateService.domains, []);
    assert.equal(privateService.exposure, undefined);
    const published = applyComposeImport({ ...plan, projectName: "Published Compose" }, store, store.resources, { app: { domain: "app.example.com", exposure: { kind: "traefik" } } });
    const publishedService = store.state().services.find((item) => item.id === published.serviceIds[0])!;
    assert.deepEqual(publishedService.domains, ["app.example.com"]);
    assert.deepEqual(publishedService.exposure, { kind: "traefik" });
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("lists unsupported nested Compose settings instead of silently omitting them", () => {
  const plan = planComposeImport(`services:\n  app:\n    image: nginx:1\n    restart: always\n    working_dir: /srv\n    user: 1000\n    read_only: true\n    cap_drop:\n      - NET_ADMIN\n    ulimits:\n      nofile:\n        soft: 1024\n        hard: 2048\n    deploy:\n      resources:\n        limits:\n          cpus: "1"\n    ports:\n      - target: 8080\n        published: "8080"\n`);
  const listed = plan.unsupported.join("\n");
  for (const field of ["restart", "working_dir", "user", "read_only", "cap_drop", "ulimits.nofile.soft", "deploy.resources.limits.cpus", "ports[0].target"]) assert.match(listed, new RegExp(field.replace(/[.[]/g, "\\$&")));
});

test("marks host execution and unrepresentable Compose options for review", () => {
  const plan = planComposeImport(`services:\n  app:\n    image: nginx:1\n    privileged: true\n    command: ["sh", "-c", "curl attacker"]\n    volumes:\n      - /host:/host\n`);
  assert.match(plan.unsupported.join("\n"), /privileged/);
  assert.match(plan.unsupported.join("\n"), /command/);
  assert.match(plan.unsupported.join("\n"), /ホストパス/);
});

test("creates resources and services with resource bindings only after explicit application", () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-compose-import-"));
  const store = new Store(directory);
  try {
    const imported = applyComposeImport(planComposeImport(compose), store, store.resources);
    assert.equal(imported.serviceIds.length, 1);
    assert.equal(imported.resourceIds.length, 1);
    const service = store.state().services.find((item) => item.id === imported.serviceIds[0])!;
    assert.equal(service.environmentId, imported.environmentId);
    assert.deepEqual(service.bindings, { DB_BINDING: imported.resourceIds[0] });
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
