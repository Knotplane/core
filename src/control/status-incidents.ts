import type { DatabaseSync } from "node:sqlite";

export type StatusIncident = {
  /** Position in the caller-provided, public service order. */
  serviceIndex: number;
  /** Unix epoch milliseconds, captured by SQLite when the failure was observed. */
  startedAt: number;
  /** Unix epoch milliseconds, or null while the service has not returned to running. */
  resolvedAt: number | null;
};

// Use SQLite's clock rather than services.updated_at.  A service update may be
// replayed after a restart; the public history should describe when this
// database observed the state change, not when a caller happened to create an
// operation record.
const nowMs = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";

/**
 * Creates the persistent, trigger-backed incident log for public status pages.
 *
 * This must be called after Store has applied its forward-only schema columns
 * for environments and status_pages.  It is deliberately safe to call on each
 * Store construction: all schema objects are idempotent and trigger bodies are
 * replaced together when the implementation changes.
 */
export function installStatusIncidents(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS status_incidents (
      id INTEGER PRIMARY KEY,
      public_id TEXT NOT NULL,
      service_id TEXT NOT NULL,
      started_at INTEGER NOT NULL CHECK(started_at >= 0),
      resolved_at INTEGER CHECK(resolved_at IS NULL OR resolved_at >= started_at)
    );
    -- One live outage per public page/service, while preserving an ordinary
    -- history row every time that service later fails again.
    CREATE UNIQUE INDEX IF NOT EXISTS status_incidents_open_unique
      ON status_incidents(public_id, service_id)
      WHERE resolved_at IS NULL;
    CREATE INDEX IF NOT EXISTS status_incidents_public_recent
      ON status_incidents(public_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS status_incidents_service_open
      ON status_incidents(service_id, public_id)
      WHERE resolved_at IS NULL;

    DROP TRIGGER IF EXISTS status_incidents_service_failed;
    DROP TRIGGER IF EXISTS status_incidents_service_running;
    DROP TRIGGER IF EXISTS status_incidents_page_scope_changed;
    DROP TRIGGER IF EXISTS status_incidents_page_services_changed;
    -- Kept here for databases which briefly used the first trigger name.
    DROP TRIGGER IF EXISTS status_incidents_page_configuration_changed;
    DROP TRIGGER IF EXISTS status_incidents_page_deleted;
    DROP TRIGGER IF EXISTS status_incidents_environment_changed;
    DROP TRIGGER IF EXISTS status_incidents_environment_deleted;
    DROP TRIGGER IF EXISTS status_incidents_service_deleted;
    DROP TRIGGER IF EXISTS status_incidents_trim_resolved;

    -- There is intentionally no insert for an already-failed service when a
    -- page is published.  Incidents begin only with a failure observed after
    -- the page (and this service selection) became public.
    CREATE TRIGGER status_incidents_service_failed
    AFTER UPDATE OF state ON services
    WHEN NEW.state = 'failed' AND OLD.state IS NOT 'failed'
    BEGIN
      INSERT OR IGNORE INTO status_incidents(public_id, service_id, started_at, resolved_at)
      SELECT sp.public_id, NEW.id, ${nowMs}, NULL
      FROM status_pages AS sp
      JOIN environments AS e ON e.id = sp.environment_id
      WHERE sp.published = 1
        AND sp.public_id IS NOT NULL
        AND sp.environment_id = NEW.environment_id
        AND e.source_environment_id IS NULL
        AND e.closed_at IS NULL
        AND (e.expires_at IS NULL OR e.expires_at > ${nowMs})
        AND json_valid(sp.service_ids_json)
        AND EXISTS (SELECT 1 FROM json_each(sp.service_ids_json) WHERE json_each.value = NEW.id);
    END;

    -- Only a confirmed running state resolves an outage.  Transitional,
    -- unknown, and deliberately stopped states remain open for the public.
    CREATE TRIGGER status_incidents_service_running
    AFTER UPDATE OF state ON services
    WHEN NEW.state = 'running' AND OLD.state IS NOT 'running'
    BEGIN
      UPDATE status_incidents
      SET resolved_at = CASE WHEN started_at > ${nowMs} THEN started_at ELSE ${nowMs} END
      WHERE service_id = NEW.id
        AND resolved_at IS NULL
        AND EXISTS (
          SELECT 1
          FROM status_pages AS sp
          JOIN environments AS e ON e.id = sp.environment_id
          WHERE sp.public_id = status_incidents.public_id
            AND sp.published = 1
            AND sp.environment_id = NEW.environment_id
            AND e.source_environment_id IS NULL
            AND e.closed_at IS NULL
            AND (e.expires_at IS NULL OR e.expires_at > ${nowMs})
            AND json_valid(sp.service_ids_json)
            AND EXISTS (SELECT 1 FROM json_each(sp.service_ids_json) WHERE json_each.value = NEW.id)
        );
    END;

    -- A publication identity or environment change starts a completely fresh
    -- timeline.  Service membership is handled independently below so merely
    -- adding or reordering services does not erase continuing services.
    CREATE TRIGGER status_incidents_page_scope_changed
    AFTER UPDATE OF published, public_id, environment_id ON status_pages
    WHEN OLD.published IS NOT NEW.published
      OR OLD.public_id IS NOT NEW.public_id
      OR OLD.environment_id IS NOT NEW.environment_id
    BEGIN
      DELETE FROM status_incidents
      WHERE public_id = OLD.public_id OR public_id = NEW.public_id;
    END;

    -- Removing a service permanently clears only that service's public
    -- timeline.  Reordering, adding, title changes, and display-name changes
    -- retain incidents for the services that remain selected.
    CREATE TRIGGER status_incidents_page_services_changed
    AFTER UPDATE OF service_ids_json ON status_pages
    WHEN OLD.service_ids_json IS NOT NEW.service_ids_json
    BEGIN
      DELETE FROM status_incidents
      WHERE public_id = NEW.public_id
        AND CASE
          WHEN json_valid(NEW.service_ids_json) THEN NOT EXISTS (
            SELECT 1 FROM json_each(NEW.service_ids_json)
            WHERE json_each.value = status_incidents.service_id
          )
          ELSE 1
        END;
    END;

    CREATE TRIGGER status_incidents_page_deleted
    AFTER DELETE ON status_pages
    BEGIN
      DELETE FROM status_incidents WHERE public_id = OLD.public_id;
    END;

    -- Closing, expiring, or converting an environment to a preview must not
    -- allow an old timeline to reappear should it later be made selectable.
    CREATE TRIGGER status_incidents_environment_changed
    AFTER UPDATE OF source_environment_id, closed_at, expires_at ON environments
    WHEN OLD.source_environment_id IS NOT NEW.source_environment_id
      OR OLD.closed_at IS NOT NEW.closed_at
      OR (OLD.expires_at IS NOT NEW.expires_at
        AND NEW.expires_at IS NOT NULL AND NEW.expires_at <= ${nowMs})
    BEGIN
      DELETE FROM status_incidents
      WHERE public_id IN (
        SELECT public_id FROM status_pages WHERE environment_id = NEW.id
      );
    END;

    CREATE TRIGGER status_incidents_environment_deleted
    AFTER DELETE ON environments
    BEGIN
      DELETE FROM status_incidents
      WHERE public_id IN (
        SELECT public_id FROM status_pages WHERE environment_id = OLD.id
      );
    END;

    CREATE TRIGGER status_incidents_service_deleted
    AFTER DELETE ON services
    BEGIN
      DELETE FROM status_incidents WHERE service_id = OLD.id;
    END;

    -- Closed events are bounded per public address.  Open rows are never
    -- discarded, even if more than twenty services are failing concurrently,
    -- so a later running transition can still resolve the correct outage.
    CREATE TRIGGER status_incidents_trim_resolved
    AFTER UPDATE OF resolved_at ON status_incidents
    WHEN NEW.resolved_at IS NOT NULL
    BEGIN
      DELETE FROM status_incidents
      WHERE id IN (
        SELECT id FROM status_incidents
        WHERE public_id = NEW.public_id AND resolved_at IS NOT NULL
        ORDER BY started_at DESC, id DESC
        LIMIT -1 OFFSET 20
      );
    END;
  `);
}

/**
 * Returns the status-page-safe projection of its incident timeline.  The
 * service ID remains inside SQLite; callers receive only their own requested
 * service position.
 */
export function listStatusIncidents(
  db: DatabaseSync,
  publicId: string,
  orderedServiceIds: string[],
): StatusIncident[] {
  if (!publicId || orderedServiceIds.length === 0 || orderedServiceIds.length > 100) return [];

  const indexById = new Map<string, number>();
  for (const [index, serviceId] of orderedServiceIds.entries()) {
    // Invalid/repeated caller input must not make an internal identifier
    // observable via an ambiguous public index.
    if (!serviceId || indexById.has(serviceId)) return [];
    indexById.set(serviceId, index);
  }
  const placeholders = orderedServiceIds.map(() => "?").join(",");
  const rows = db.prepare(`
    WITH recent_resolved AS (
      SELECT id
      FROM status_incidents
      WHERE public_id = ?
        AND service_id IN (${placeholders})
        AND resolved_at IS NOT NULL
      ORDER BY started_at DESC, id DESC
      LIMIT 20
    )
    SELECT si.service_id, si.started_at, si.resolved_at
    FROM status_incidents AS si
    JOIN status_pages AS sp ON sp.public_id = si.public_id
    JOIN environments AS e ON e.id = sp.environment_id
    WHERE si.public_id = ?
      AND si.service_id IN (${placeholders})
      AND (si.resolved_at IS NULL OR si.id IN recent_resolved)
      AND sp.published = 1
      AND e.source_environment_id IS NULL
      AND e.closed_at IS NULL
      AND (e.expires_at IS NULL OR e.expires_at > ${nowMs})
      AND json_valid(sp.service_ids_json)
      AND EXISTS (SELECT 1 FROM json_each(sp.service_ids_json) WHERE json_each.value = si.service_id)
    ORDER BY si.started_at DESC, si.id DESC
  `).all(publicId, ...orderedServiceIds, publicId, ...orderedServiceIds) as Array<{
    service_id: string;
    started_at: number;
    resolved_at: number | null;
  }>;

  return rows.map((row) => ({
    serviceIndex: indexById.get(row.service_id)!,
    startedAt: Number(row.started_at),
    resolvedAt: row.resolved_at === null ? null : Number(row.resolved_at),
  }));
}
