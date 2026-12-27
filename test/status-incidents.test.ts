import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { installStatusIncidents, listStatusIncidents } from "../src/control/status-incidents.ts";

const ids = {
  project: "project-a",
  otherProject: "project-b",
  environment: "environment-a",
  otherEnvironment: "environment-b",
  service: "service-a",
  otherService: "service-b",
  public: "a".repeat(32),
  otherPublic: "b".repeat(32),
};

function createDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  // This intentionally resembles an upgraded database: environment columns
  // are present before incident triggers are installed, as Store guarantees.
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY);
    CREATE TABLE environments (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      source_environment_id TEXT,
      expires_at INTEGER,
      closed_at INTEGER
    );
    CREATE TABLE services (
      id TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL,
      state TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE status_pages (
      project_id TEXT PRIMARY KEY,
      environment_id TEXT,
      service_ids_json TEXT NOT NULL,
      published INTEGER NOT NULL,
      public_id TEXT
    );
  `);
  db.prepare("INSERT INTO projects(id) VALUES (?)").run(ids.project);
  db.prepare("INSERT INTO projects(id) VALUES (?)").run(ids.otherProject);
  db.prepare("INSERT INTO environments(id, project_id, source_environment_id, expires_at, closed_at) VALUES (?, ?, NULL, NULL, NULL)")
    .run(ids.environment, ids.project);
  db.prepare("INSERT INTO environments(id, project_id, source_environment_id, expires_at, closed_at) VALUES (?, ?, NULL, NULL, NULL)")
    .run(ids.otherEnvironment, ids.otherProject);
  db.prepare("INSERT INTO services(id, environment_id, state, updated_at) VALUES (?, ?, 'running', 1)")
    .run(ids.service, ids.environment);
  db.prepare("INSERT INTO services(id, environment_id, state, updated_at) VALUES (?, ?, 'running', 1)")
    .run(ids.otherService, ids.otherEnvironment);
  installStatusIncidents(db);
  // Reinstalling is part of normal Store startup, including an old DB.
  installStatusIncidents(db);
  return db;
}

function publish(db: DatabaseSync, options: {
  projectId?: string;
  publicId?: string;
  environmentId?: string;
  serviceIds?: string[];
  published?: number;
} = {}): void {
  const projectId = options.projectId ?? ids.project;
  const publicId = options.publicId ?? ids.public;
  const environmentId = options.environmentId ?? ids.environment;
  const serviceIds = options.serviceIds ?? [ids.service];
  const published = options.published ?? 1;
  db.prepare("INSERT INTO status_pages(project_id, environment_id, service_ids_json, published, public_id) VALUES (?, ?, ?, ?, ?)")
    .run(projectId, environmentId, JSON.stringify(serviceIds), published, publicId);
}

function setState(db: DatabaseSync, serviceId: string, state: string): void {
  db.prepare("UPDATE services SET state = ?, updated_at = updated_at + 1 WHERE id = ?").run(state, serviceId);
}

function rows(db: DatabaseSync, publicId = ids.public, services = [ids.service]) {
  return listStatusIncidents(db, publicId, services);
}

test("records only failure transitions detected after a selected service is public", () => {
  const db = createDatabase();
  try {
    // A failed service before publication does not become a retroactive event.
    setState(db, ids.service, "failed");
    publish(db);
    assert.deepEqual(rows(db), []);

    setState(db, ids.service, "pending");
    setState(db, ids.service, "failed");
    const [incident] = rows(db);
    assert.ok(incident);
    assert.equal(incident.serviceIndex, 0);
    assert.equal(incident.resolvedAt, null);
    assert.ok(incident.startedAt > 0);

    // Repeating failed and intermediate states does not duplicate or resolve it.
    setState(db, ids.service, "failed");
    setState(db, ids.service, "pending");
    setState(db, ids.service, "unknown");
    setState(db, ids.service, "stopped");
    assert.deepEqual(rows(db), [incident]);

    setState(db, ids.service, "running");
    const [resolved] = rows(db);
    assert.ok(resolved.resolvedAt !== null);
    assert.ok(resolved.resolvedAt >= resolved.startedAt);
  } finally {
    db.close();
  }
});

test("ignores unselected, unpublished, preview, closed, expired, and other-project services", () => {
  const db = createDatabase();
  try {
    setState(db, ids.service, "failed");
    assert.deepEqual(rows(db), []);
    setState(db, ids.service, "running");

    publish(db, { serviceIds: [] });
    setState(db, ids.service, "failed");
    assert.deepEqual(rows(db), []);
    setState(db, ids.service, "running");

    publish(db, { projectId: ids.otherProject, publicId: ids.otherPublic, environmentId: ids.otherEnvironment, serviceIds: [ids.otherService] });
    setState(db, ids.otherService, "failed");
    assert.deepEqual(rows(db), []);
    assert.equal(rows(db, ids.otherPublic, [ids.otherService]).length, 1);
    setState(db, ids.otherService, "running");

    db.prepare("UPDATE status_pages SET environment_id = ?, service_ids_json = ? WHERE project_id = ?")
      .run(ids.otherEnvironment, JSON.stringify([ids.service]), ids.project);
    setState(db, ids.service, "failed");
    assert.deepEqual(rows(db), []);
    setState(db, ids.service, "running");

    db.prepare("UPDATE status_pages SET environment_id = ?, service_ids_json = ? WHERE project_id = ?")
      .run(ids.environment, JSON.stringify([ids.service]), ids.project);
    db.prepare("UPDATE environments SET source_environment_id = 'source' WHERE id = ?").run(ids.environment);
    setState(db, ids.service, "failed");
    assert.deepEqual(rows(db), []);
    db.prepare("UPDATE environments SET source_environment_id = NULL WHERE id = ?").run(ids.environment);
    db.prepare("UPDATE environments SET closed_at = 2 WHERE id = ?").run(ids.environment);
    setState(db, ids.service, "running");
    setState(db, ids.service, "failed");
    assert.deepEqual(rows(db), []);
    db.prepare("UPDATE environments SET closed_at = NULL, expires_at = 1 WHERE id = ?").run(ids.environment);
    setState(db, ids.service, "running");
    setState(db, ids.service, "failed");
    assert.deepEqual(rows(db), []);
  } finally {
    db.close();
  }
});

test("configuration changes purge a timeline while title and display-name-only edits preserve it", () => {
  const db = createDatabase();
  try {
    publish(db);
    setState(db, ids.service, "failed");
    assert.equal(rows(db).length, 1);

    // The real table has these columns; adding them lets this old-schema-like
    // fixture prove non-scope settings never clear an event.
    db.exec("ALTER TABLE status_pages ADD COLUMN title TEXT NOT NULL DEFAULT ''; ALTER TABLE status_pages ADD COLUMN display_names_json TEXT NOT NULL DEFAULT '{}';");
    db.prepare("UPDATE status_pages SET title = ?, display_names_json = ? WHERE project_id = ?")
      .run("Renamed", JSON.stringify({ [ids.service]: "Public API" }), ids.project);
    assert.equal(rows(db).length, 1);

    // A selection edit only clears services that are no longer selected.
    db.prepare("INSERT INTO services(id, environment_id, state, updated_at) VALUES ('service-kept', ?, 'running', 1)")
      .run(ids.environment);
    db.prepare("UPDATE status_pages SET service_ids_json = ? WHERE project_id = ?")
      .run(JSON.stringify(["service-kept", ids.service]), ids.project);
    assert.equal(rows(db).length, 1);
    db.prepare("UPDATE status_pages SET service_ids_json = ? WHERE project_id = ?")
      .run(JSON.stringify([ids.service, "service-kept"]), ids.project);
    assert.equal(rows(db).length, 1);

    db.prepare("UPDATE status_pages SET service_ids_json = ? WHERE project_id = ?").run("[]", ids.project);
    assert.deepEqual(rows(db), []);
    db.prepare("UPDATE status_pages SET service_ids_json = ? WHERE project_id = ?").run(JSON.stringify([ids.service]), ids.project);
    assert.deepEqual(rows(db), []);
    // It is still failed: selecting it again must not backfill an outage.
    setState(db, ids.service, "failed");
    assert.deepEqual(rows(db), []);

    setState(db, ids.service, "running");
    setState(db, ids.service, "failed");
    assert.equal(rows(db).length, 1);
    db.prepare("UPDATE status_pages SET published = 0, public_id = NULL WHERE project_id = ?").run(ids.project);
    assert.deepEqual(rows(db), []);
    db.prepare("UPDATE status_pages SET published = 1, public_id = ? WHERE project_id = ?").run("c".repeat(32), ids.project);
    assert.deepEqual(rows(db, "c".repeat(32)), []);

    setState(db, ids.service, "running");
    setState(db, ids.service, "failed");
    assert.equal(rows(db, "c".repeat(32)).length, 1);
    db.prepare("UPDATE status_pages SET environment_id = ? WHERE project_id = ?").run(ids.otherEnvironment, ids.project);
    assert.deepEqual(rows(db, "c".repeat(32)), []);
  } finally {
    db.close();
  }
});

test("returns every active incident plus twenty newest resolved incidents, and retains active rows for recovery", () => {
  const db = createDatabase();
  try {
    const serviceIds = Array.from({ length: 25 }, (_, index) => `service-${index}`);
    for (const serviceId of serviceIds) {
      db.prepare("INSERT INTO services(id, environment_id, state, updated_at) VALUES (?, ?, 'running', 1)").run(serviceId, ids.environment);
    }
    publish(db, { serviceIds });
    for (const serviceId of serviceIds) setState(db, serviceId, "failed");
    const active = rows(db, ids.public, serviceIds);
    assert.equal(active.length, 25);
    assert.ok(active.every((incident) => incident.resolvedAt === null));

    // An older active row omitted from the public top 20 stays persisted and
    // resolves correctly rather than leaving a stale open incident forever.
    setState(db, serviceIds[0]!, "running");
    const persisted = db.prepare("SELECT resolved_at FROM status_incidents WHERE public_id = ? AND service_id = ?").get(ids.public, serviceIds[0]) as { resolved_at: number | null };
    assert.ok(persisted.resolved_at !== null);

    for (const serviceId of serviceIds.slice(1)) setState(db, serviceId, "running");
    const allStored = db.prepare("SELECT COUNT(*) AS count FROM status_incidents WHERE public_id = ?").get(ids.public) as { count: number };
    assert.equal(allStored.count, 20);
    const resolved = rows(db, ids.public, serviceIds);
    assert.equal(resolved.length, 20);
    assert.ok(resolved.every((incident) => incident.resolvedAt !== null));
  } finally {
    db.close();
  }
});

test("maps to the supplied public service order without accepting ambiguous input", () => {
  const db = createDatabase();
  try {
    publish(db);
    setState(db, ids.service, "failed");
    assert.deepEqual(rows(db, ids.public, ["unselected", ids.service]), [{
      serviceIndex: 1,
      startedAt: rows(db)[0]!.startedAt,
      resolvedAt: null,
    }]);
    assert.deepEqual(rows(db, ids.public, [ids.service, ids.service]), []);
    assert.deepEqual(rows(db, ids.public, Array.from({ length: 101 }, (_, index) => `s-${index}`)), []);
  } finally {
    db.close();
  }
});

test("a harmless expiry extension preserves history and a corrupted selection cannot block service state writes", () => {
  const db = createDatabase();
  try {
    publish(db);
    setState(db, ids.service, "failed");
    assert.equal(rows(db).length, 1);

    const firstExpiry = Date.now() + 60_000;
    db.prepare("UPDATE environments SET expires_at = ? WHERE id = ?").run(firstExpiry, ids.environment);
    db.prepare("UPDATE environments SET expires_at = ? WHERE id = ?").run(firstExpiry + 60_000, ids.environment);
    assert.equal(rows(db).length, 1);

    // Raw corruption must fail closed for public data, but a JSON function in
    // the trigger must never prevent the reconciler updating service state.
    db.prepare("UPDATE status_pages SET service_ids_json = '{bad json' WHERE project_id = ?").run(ids.project);
    assert.deepEqual(rows(db), []);
    assert.doesNotThrow(() => setState(db, ids.service, "running"));
    assert.doesNotThrow(() => setState(db, ids.service, "failed"));
    assert.deepEqual(rows(db), []);
  } finally {
    db.close();
  }
});
