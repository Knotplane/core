import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ResourceStore, SecretVault } from "../src/control/resources.ts";
import { resolveReferences, validateReferences } from "../src/control/references.ts";
import { Store } from "../src/control/store.ts";
import {
  ResourceReconciler,
  validateResourceReconcileRequest,
  type ManagedResourceRequest,
} from "../src/agent/resources.ts";
import type { DockerResponse, DockerTransport } from "../src/agent/docker.ts";

const ids = {
  instanceId: "2badd766-fef1-4ce6-b15b-d90afe6a37ab",
  projectId: "a6bc9f77-c9fd-45d3-b340-68b3d1d68dc8",
  environmentId: "d2b20f4c-72f1-48b1-b1c7-e8a2bc2a2c61",
  resourceId: "cc641b9a-d1b1-4ec5-9f7c-5b63e5422af8",
  revisionId: "b3f3e7b5-412e-4be3-bc3b-15ccb96288a4",
};

function fixtureStore(): {
  store: ResourceStore;
  db: DatabaseSync;
  dir: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "knotplane-resource-test-"));
  const db = new DatabaseSync(join(dir, "control.sqlite"));
  db.exec(
    "PRAGMA foreign_keys=ON; CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL); CREATE TABLE environments (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL); CREATE TABLE services (id TEXT PRIMARY KEY); CREATE TABLE revisions (id TEXT PRIMARY KEY, service_id TEXT NOT NULL REFERENCES services(id));",
  );
  db.prepare("INSERT INTO projects VALUES (?, ?)").run(ids.projectId, "app");
  db.prepare("INSERT INTO environments VALUES (?, ?, ?)").run(
    ids.environmentId,
    ids.projectId,
    "production",
  );
  return { store: new ResourceStore(db, dir), db, dir };
}

test("vault encrypts values with a separately stored private key", () => {
  const dir = mkdtempSync(join(tmpdir(), "knotplane-vault-test-"));
  const vault = new SecretVault(dir);
  const encrypted = vault.encrypt({ password: "never-plaintext" });
  assert.ok(!encrypted.includes("never-plaintext"));
  assert.deepEqual(vault.decrypt(encrypted), { password: "never-plaintext" });
  assert.equal(statSync(join(dir, "secret-key")).mode & 0o777, 0o600);
  rmSync(dir, { recursive: true });
});

test("creates environment-scoped resource credentials without placing them in resource rows", () => {
  const { store, db, dir } = fixtureStore();
  const created = store.createResource(
    ids.environmentId,
    "primary-db",
    "postgresql",
  );
  assert.match(created.resourceId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(store.listResources(), [
    {
      id: created.resourceId,
      environmentId: ids.environmentId,
      name: "primary-db",
      type: "postgresql",
      state: "pending",
      lastError: null,
    },
  ]);
  const encrypted = db
    .prepare(
      "SELECT encrypted_value FROM resource_credentials WHERE resource_id = ?",
    )
    .get(created.resourceId) as { encrypted_value: string };
  assert.ok(!encrypted.encrypted_value.includes("app_"));
  assert.equal(
    (
      db
        .prepare("SELECT * FROM resources WHERE id = ?")
        .get(created.resourceId) as Record<string, unknown>
    ).applicationPassword,
    undefined,
  );
  db.close();
  rmSync(dir, { recursive: true });
});

test("resolves only same-environment bindings and keeps variables encrypted", () => {
  const { store, db, dir } = fixtureStore();
  const resource = store.createResource(ids.environmentId, "cache", "valkey");
  store.completeResource(resource.resourceId, "running", "container");
  db.prepare("INSERT INTO services(id) VALUES (?)").run("service-1");
  store.saveServiceRuntime(
    "service-1",
    ids.environmentId,
    { API_TOKEN: "a-secret" },
    { CACHE: resource.resourceId },
  );
  const spec = db
    .prepare(
      "SELECT encrypted_variables FROM service_runtime_specs WHERE service_id = ?",
    )
    .get("service-1") as { encrypted_variables: string };
  assert.ok(!spec.encrypted_variables.includes("a-secret"));
  const runtime = store.resolveServiceRuntime("service-1", ids.environmentId);
  assert.deepEqual(runtime.variables, { API_TOKEN: "a-secret" });
  assert.deepEqual(runtime.bindings, { CACHE: "valkey" });
  assert.match(runtime.environment.CACHE, /^redis:\/\/:/);
  assert.equal(runtime.environment.KNOTPLANE_BINDINGS, '{"CACHE":"valkey"}');
  assert.throws(
    () =>
      store.saveServiceRuntime(
        "service-1",
        "wrong",
        {},
        { CACHE: resource.resourceId },
      ),
    /same environment/,
  );
  db.close();
  rmSync(dir, { recursive: true });
});

test("keeps secret runtime configuration with its immutable revision", () => {
  const { store, db, dir } = fixtureStore();
  const resource = store.createResource(
    ids.environmentId,
    "primary-db",
    "postgresql",
  );
  store.completeResource(resource.resourceId, "running", "container");
  db.prepare("INSERT INTO services(id) VALUES (?)").run("service-2");
  db.prepare("INSERT INTO revisions(id, service_id) VALUES (?, ?)").run(
    "revision-2",
    "service-2",
  );
  store.saveRevisionRuntime(
    "revision-2",
    ids.environmentId,
    { OLD_TOKEN: "old-secret" },
    { DB: resource.resourceId },
  );
  const metadata = store.runtimeMetadata("revision-2");
  assert.deepEqual(metadata, {
    variableNames: ["OLD_TOKEN"],
    bindings: { DB: resource.resourceId },
  });
  const resolved = store.resolveRevisionRuntime(
    "revision-2",
    ids.environmentId,
  );
  assert.equal(resolved.environment.OLD_TOKEN, "old-secret");
  assert.match(resolved.environment.DB, /^postgresql:\/\//);
  db.close();
  rmSync(dir, { recursive: true });
});

class FakeDocker implements DockerTransport {
  readonly calls: Array<{ method: string; path: string; body: unknown }> = [];
  readonly containers = new Map<
    string,
    { id: string; labels: Record<string, string>; running: boolean }
  >();
  readonly networks = new Map<string, Record<string, string>>();
  readonly volumes = new Map<string, Record<string, string>>();
  private id = 1;
  async request(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<DockerResponse> {
    this.calls.push({ method, path, body });
    if (path.startsWith("/containers/json"))
      return {
        status: 200,
        body: [...this.containers.values()].map((v) => ({
          Id: v.id,
          Labels: v.labels,
        })),
      };
    if (path.startsWith("/images/")) return { status: 200, body: {} };
    if (path.startsWith("/networks/") && method === "GET") {
      const key = decodeURIComponent(path.slice(10));
      return this.networks.has(key)
        ? { status: 200, body: { Labels: this.networks.get(key) } }
        : { status: 404, body: {} };
    }
    if (path === "/networks/create") {
      const item = body as { Name: string; Labels: Record<string, string> };
      this.networks.set(item.Name, item.Labels);
      return { status: 201, body: {} };
    }
    if (path.startsWith("/volumes/") && method === "GET") {
      const key = decodeURIComponent(path.slice(9));
      return this.volumes.has(key)
        ? { status: 200, body: { Labels: this.volumes.get(key) } }
        : { status: 404, body: {} };
    }
    if (path === "/volumes/create") {
      const item = body as { Name: string; Labels: Record<string, string> };
      this.volumes.set(item.Name, item.Labels);
      return { status: 201, body: {} };
    }
    if (path.startsWith("/containers/create")) {
      const item = body as { Labels: Record<string, string> };
      const id = `c${this.id++}`;
      this.containers.set(id, { id, labels: item.Labels, running: false });
      return { status: 201, body: { Id: id } };
    }
    const container = path.match(
      /^\/containers\/([^/]+)\/(json|start|stop|exec)/,
    );
    if (container) {
      const found = this.containers.get(decodeURIComponent(container[1]));
      if (!found) return { status: 404, body: {} };
      if (container[2] === "json")
        return {
          status: 200,
          body: {
            Id: found.id,
            Config: { Labels: found.labels },
            State: { Running: found.running, Health: { Status: "healthy" } },
          },
        };
      if (container[2] === "start") {
        found.running = true;
        return { status: 204, body: {} };
      }
      if (container[2] === "stop") {
        found.running = false;
        return { status: 204, body: {} };
      }
      return { status: 201, body: { Id: "exec1" } };
    }
    if (path === "/exec/exec1/start") return { status: 200, body: "" };
    if (path === "/exec/exec1/json")
      return { status: 200, body: { ExitCode: 0 } };
    return { status: 500, body: {} };
  }
}

const agentRequest: ManagedResourceRequest = {
  ...ids,
  name: "primary-db",
  type: "postgresql",
  desired: "running",
  credentials: {
    adminPassword: "A12345678901234567890123",
    applicationUser: "app_cc641b9ad1b1",
    applicationPassword: "B12345678901234567890123",
    database: "db_cc641b9ad1b1",
  },
};

test("agent provisions a labelled persistent PostgreSQL resource without ports", async () => {
  const docker = new FakeDocker();
  const result = await new ResourceReconciler(docker).reconcile(agentRequest);
  assert.deepEqual(result, { containerId: "c1", state: "running" });
  const create = docker.calls.find((call) =>
    call.path.startsWith("/containers/create"),
  );
  assert.ok(create);
  const payload = create?.body as {
    HostConfig: { Mounts: unknown[]; PortBindings?: unknown };
    Image: string;
  };
  assert.equal(payload.Image, "postgres:16-alpine");
  assert.equal(payload.HostConfig.Mounts.length, 1);
  assert.equal(payload.HostConfig.PortBindings, undefined);
});

test("an explicit PostgreSQL pool creates an owned private PgBouncer without changing default direct resources", async () => {
  const docker = new FakeDocker();
  await new ResourceReconciler(docker).reconcile({ ...agentRequest, poolEnabled: true });
  const creates = docker.calls.filter((call) => call.path.startsWith("/containers/create"));
  assert.equal(creates.length, 2);
  const database = creates[0]?.body as { NetworkingConfig: { EndpointsConfig: Record<string, { Aliases: string[] }> } };
  const pool = creates[1]?.body as { Image: string; Env: string[]; Labels: Record<string, string>; NetworkingConfig: { EndpointsConfig: Record<string, { Aliases: string[] }> }; Healthcheck?: { Test?: string[] }; HostConfig: { PortBindings?: unknown } };
  const databaseAlias = Object.values(database.NetworkingConfig.EndpointsConfig)[0]?.Aliases?.[0];
  assert.match(databaseAlias ?? "", /^kpdb-[a-f0-9]{32}$/);
  assert.ok((databaseAlias?.length ?? 0) <= 63, "backing database alias must remain a valid DNS label");
  assert.equal(pool.Image, "edoburu/pgbouncer:v1.24.1-p1");
  assert.equal(pool.Labels["io.knotplane.resource-role"], "pool");
  assert.ok(pool.Env.some((value) => value.startsWith("DATABASE_URL=postgresql://app_")));
  assert.ok(pool.Env.includes("AUTH_TYPE=scram-sha-256"), "PgBouncer must preserve PostgreSQL SCRAM authentication");
  assert.deepEqual(Object.values(pool.NetworkingConfig.EndpointsConfig)[0]?.Aliases, [`knotplane-resource-${ids.resourceId}`]);
  assert.ok(pool.Env.some((value) => value.includes(`@${databaseAlias}:5432/`)), "pool must target only the backing database alias");
  assert.match(pool.Healthcheck?.Test?.[1] ?? "", new RegExp(`-U ${agentRequest.credentials.applicationUser} -d ${agentRequest.credentials.database}`));
  assert.equal(pool.HostConfig.PortBindings, undefined);
  assert.throws(() => validateResourceReconcileRequest({ ...agentRequest, type: "mysql", poolEnabled: true }), /PgBouncer/);
});

test("agent provisions private MySQL and MariaDB resources with their own data volume", async () => {
  for (const [type, image] of [["mysql", "mysql:8.4"], ["mariadb", "mariadb:11.4"]] as const) {
    const docker = new FakeDocker();
    const result = await new ResourceReconciler(docker).reconcile({ ...agentRequest, type });
    assert.deepEqual(result, { containerId: "c1", state: "running" });
    const create = docker.calls.find((call) => call.path.startsWith("/containers/create"));
    const payload = create?.body as { Image: string; Env: string[]; HostConfig: { Mounts: Array<{ Target: string }>; PortBindings?: unknown } };
    assert.equal(payload.Image, image);
    assert.ok(payload.Env.some((entry) => entry.startsWith("MYSQL_ROOT_PASSWORD=")));
    assert.ok(payload.Env.some((entry) => entry.startsWith("MYSQL_USER=app_")));
    assert.deepEqual(payload.HostConfig.Mounts.map((mount) => mount.Target), ["/var/lib/mysql"]);
    assert.equal(payload.HostConfig.PortBindings, undefined);
  }
});

test("resolves MySQL-family resources through a private mysql URL", () => {
  const { store, db, dir } = fixtureStore();
  try {
    for (const type of ["mysql", "mariadb"] as const) {
      const resource = store.createResource(ids.environmentId, `${type}-db`, type);
      store.completeResource(resource.resourceId, "running", `container-${type}`);
      db.prepare("INSERT OR IGNORE INTO services(id) VALUES (?)").run(`service-${type}`);
      store.saveServiceRuntime(`service-${type}`, ids.environmentId, {}, { DB: resource.resourceId });
      const runtime = store.resolveServiceRuntime(`service-${type}`, ids.environmentId);
      assert.match(runtime.environment.DB, /^mysql:\/\//);
      assert.equal(runtime.bindings.DB, type);
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

test("persists PgBouncer opt-in only for a new PostgreSQL resource", () => {
  const { store, db, dir } = fixtureStore();
  try {
    const resource = store.createResource(ids.environmentId, "pooled-db", "postgresql", { pool: "pgbouncer" });
    assert.equal(store.listResources()[0]?.pool, "pgbouncer");
    assert.equal(store.resourceRuntime(resource.resourceId)?.poolEnabled, true);
    assert.throws(() => store.createResource(ids.environmentId, "bad-pool", "mysql", { pool: "pgbouncer" }), /PostgreSQL/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

test("a new opt-in PostgreSQL resource enables resource-local WAL archiving", async () => {
  const docker = new FakeDocker();
  await new ResourceReconciler(docker).reconcile({ ...agentRequest, pitrEnabled: true });
  const create = docker.calls.find((call) => call.path.startsWith("/containers/create"));
  const payload = create?.body as { Cmd?: string[] };
  assert.deepEqual(payload.Cmd?.slice(0, 6), ["postgres", "-c", "wal_level=replica", "-c", "archive_mode=on", "-c"]);
  assert.match(payload.Cmd?.at(-1) ?? "", /archive_command=.*knotplane-wal/);
});

test("validation refuses secrets with shell metacharacters before Docker", () => {
  assert.throws(
    () =>
      validateResourceReconcileRequest({
        ...agentRequest,
        credentials: {
          ...agentRequest.credentials,
          applicationPassword: "$(bad)",
        },
      }),
    /credentials are invalid/,
  );
});

test("revision runtime rejects reserved and overlapping names", () => {
  const { store, db, dir } = fixtureStore();
  try {
    const resource = store.createResource(ids.environmentId, "cache", "valkey");
    db.prepare("INSERT INTO services(id) VALUES (?)").run("service-alias");
    db.prepare("INSERT INTO revisions(id, service_id) VALUES (?, ?)").run(
      "revision-alias",
      "service-alias",
    );
    assert.throws(
      () =>
        store.saveRevisionRuntime(
          "revision-alias",
          ids.environmentId,
          { CACHE: "value" },
          { CACHE: resource.resourceId },
        ),
      /distinct/,
    );
    assert.throws(
      () =>
        store.saveRevisionRuntime(
          "revision-alias",
          ids.environmentId,
          { KNOTPLANE_BINDINGS: "value" },
          {},
        ),
      /reserved/,
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

test("resolves declared variable and binding references without evaluating code", () => {
  const variables = {
    API_URL: "https://api.example.test",
    DATABASE_URL: "${{DB.DATABASE_URL}}",
    DSN: "${{DATABASE_URL}}?application_name=worker",
  };
  validateReferences(variables, { DB: "resource-id" });
  assert.deepEqual(resolveReferences(variables, { DB: "postgresql://safe" }), {
    API_URL: "https://api.example.test",
    DATABASE_URL: "postgresql://safe",
    DSN: "postgresql://safe?application_name=worker",
  });
  assert.throws(
    () => validateReferences({ BAD: "${{MISSING.URL}}" }, {}),
    /declared binding/,
  );
  assert.throws(
    () => validateReferences({ A: "${{B}}", B: "${{A}}" }, {}),
    /cycle/,
  );
});

test("production is protected and preview lifecycle metadata stays non-secret", () => {
  const dir = mkdtempSync(join(tmpdir(), "knotplane-environment-test-"));
  const store = new Store(dir);
  try {
    const project = store.createProject("app");
    const production = store.createEnvironment(project.id, "production");
    const preview = store.createEnvironment(project.id, "pr-42", {
      sourceEnvironmentId: production.id,
      expiresAt: Date.now() + 60_000,
    });
    assert.equal(production.protected, true);
    assert.equal(preview.preview, true);
    assert.equal(preview.protected, false);
    store.markClosed(preview.id);
    const saved = store.environment(preview.id);
    assert.ok(saved?.closedAt);
    assert.deepEqual(store.state().environments.map((item) => item.id).sort(), [preview.id, production.id].sort());
  } finally {
    store.close();
    rmSync(dir, { recursive: true });
  }
});
