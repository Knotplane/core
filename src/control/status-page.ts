import { randomBytes } from "node:crypto";
import type { ServiceState } from "./types.ts";
import type { Store } from "./store.ts";
import { parsePublicStatus, type PublicStatus } from "../status/public.ts";
import { listStatusIncidents } from "./status-incidents.ts";

const titleLimit = 100;
const publicIdPattern = /^[a-f0-9]{32}$/;
const serviceIdPattern = /^[0-9a-f-]{36}$/i;

export type StatusPageService = {
  id: string;
  name: string;
  state: ServiceState;
};

export type StatusPageEnvironment = {
  id: string;
  name: string;
  services: StatusPageService[];
};

export type StatusPageSettings = {
  title: string;
  environmentId: string | null;
  serviceIds: string[];
  displayNames: Record<string, string>;
  published: boolean;
  publicPath: string | null;
  environments: StatusPageEnvironment[];
};

export type StatusPageInput = {
  title: string;
  environmentId?: string | null;
  serviceIds: string[];
  /** Omitted by older clients. In that case saved names are retained. */
  displayNames?: Record<string, string>;
  published: boolean;
};

type Row = {
  title: string;
  environment_id: string | null;
  service_ids_json: string;
  display_names_json: string;
  published: number;
  public_id: string | null;
};

type ProjectRow = { name: string };

function validTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const title = value.trim();
  return title.length > 0 && title.length <= titleLimit ? title : null;
}

function selectedIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 100) return null;
  if (!value.every((item) => typeof item === "string" && serviceIdPattern.test(item))) return null;
  const ids = value as string[];
  return new Set(ids).size === ids.length ? ids : null;
}

function storedIds(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return selectedIds(parsed) ?? [];
  } catch {
    return [];
  }
}

function validDisplayNames(value: unknown, serviceIds: readonly string[]): Record<string, string> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const selected = new Set(serviceIds);
  const names: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [id, value] of Object.entries(source)) {
    if (!serviceIdPattern.test(id) || !selected.has(id) || typeof value !== "string") return null;
    const name = value.trim();
    if (name.length > titleLimit) return null;
    // A blank control is intentionally equivalent to leaving the default
    // service name visible, rather than creating an empty public label.
    if (name.length > 0) names[id] = name;
  }
  return names;
}

function storedDisplayNames(value: string, serviceIds: readonly string[]): Record<string, string> | null {
  try {
    return validDisplayNames(JSON.parse(value), serviceIds);
  } catch {
    return null;
  }
}

function retainedDisplayNames(names: Record<string, string>, serviceIds: readonly string[]): Record<string, string> {
  const retained: Record<string, string> = {};
  for (const id of serviceIds) {
    const name = names[id];
    if (name) retained[id] = name;
  }
  return retained;
}

function publicPath(id: string | null, published: boolean): string | null {
  return published && id ? `/status/${id}` : null;
}

export class StatusPages {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  settings(projectId: string): StatusPageSettings | null {
    const project = this.project(projectId);
    if (!project) return null;
    const row = this.store.db.prepare(
      "SELECT title, environment_id, service_ids_json, display_names_json, published, public_id FROM status_pages WHERE project_id = ?",
    ).get(projectId) as Row | undefined;
    const environmentId = row?.environment_id ?? null;
    const serviceIds = row ? storedIds(row.service_ids_json) : [];
    const displayNames = row ? storedDisplayNames(row.display_names_json, serviceIds) ?? {} : {};
    return {
      title: row?.title ?? project.name,
      environmentId,
      serviceIds,
      displayNames,
      published: row?.published === 1,
      publicPath: publicPath(row?.public_id ?? null, row?.published === 1),
      environments: this.environments(projectId),
    };
  }

  update(projectId: string, input: StatusPageInput): StatusPageSettings {
    const project = this.project(projectId);
    if (!project) throw new Error("Project not found");
    const title = validTitle(input.title);
    const serviceIds = selectedIds(input.serviceIds);
    const environmentId = input.environmentId ?? null;
    if (!title || !serviceIds || typeof input.published !== "boolean" ||
      (environmentId !== null && !serviceIdPattern.test(environmentId))) {
      throw new Error("Status page settings are invalid");
    }
    if (input.published && (!environmentId || serviceIds.length === 0)) {
      throw new Error("A public status page needs an environment and at least one service");
    }
    const previous = this.store.db.prepare(
      "SELECT public_id, display_names_json, service_ids_json FROM status_pages WHERE project_id = ?",
    ).get(projectId) as { public_id: string | null; display_names_json: string; service_ids_json: string } | undefined;
    let effectiveEnvironmentId = environmentId;
    let effectiveServiceIds = serviceIds;
    const configurationIsValid = Boolean(
      environmentId && this.isSelectableEnvironment(projectId, environmentId) &&
      this.servicesBelongTo(environmentId, serviceIds),
    );
    if (input.published && !configurationIsValid) {
      throw new Error("Status pages can only use services in an active non-preview environment");
    }
    // Disabling must still succeed when a preview was closed or a selected
    // service was deleted. Removing the stale configuration also prevents it
    // becoming publishable again by accident.
    const discardInvalidConfiguration = !input.published && !configurationIsValid;
    if (discardInvalidConfiguration) {
      effectiveEnvironmentId = null;
      effectiveServiceIds = [];
    }
    const previousNames = previous
      ? storedDisplayNames(previous.display_names_json, storedIds(previous.service_ids_json)) ?? {}
      : {};
    const requestedNames = discardInvalidConfiguration
      ? {}
      : input.displayNames === undefined
      ? retainedDisplayNames(previousNames, effectiveServiceIds)
      : validDisplayNames(input.displayNames, effectiveServiceIds);
    if (!requestedNames) throw new Error("Public service display names are invalid");
    // A disabled page deliberately loses its address. Re-enabling generates a
    // fresh opaque ID instead of resurrecting a link that may have circulated.
    const id = input.published ? (previous?.public_id ?? this.newPublicId()) : null;
    this.store.db.prepare(`
      INSERT INTO status_pages(project_id, title, environment_id, service_ids_json, display_names_json, published, public_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        title = excluded.title,
        environment_id = excluded.environment_id,
        service_ids_json = excluded.service_ids_json,
        display_names_json = excluded.display_names_json,
        published = excluded.published,
        public_id = excluded.public_id,
        updated_at = excluded.updated_at
    `).run(projectId, title, effectiveEnvironmentId, JSON.stringify(effectiveServiceIds), JSON.stringify(requestedNames), input.published ? 1 : 0, id, Date.now());
    this.store.auditEvent("owner", input.published ? "status_page.published" : "status_page.saved", projectId,
      JSON.stringify({ wasPublic: Boolean(previous?.public_id), serviceCount: effectiveServiceIds.length }));
    return this.settings(projectId)!;
  }

  snapshot(id: string): PublicStatus | null {
    if (!publicIdPattern.test(id)) return null;
    const page = this.store.db.prepare(`
      SELECT sp.title, sp.environment_id, sp.service_ids_json, sp.display_names_json
      FROM status_pages sp
      JOIN projects p ON p.id = sp.project_id
      JOIN environments e ON e.id = sp.environment_id AND e.project_id = p.id
      WHERE sp.public_id = ? AND sp.published = 1
        AND e.source_environment_id IS NULL AND e.closed_at IS NULL
        AND (e.expires_at IS NULL OR e.expires_at > ?)
    `).get(id, Date.now()) as { title: string; environment_id: string; service_ids_json: string; display_names_json: string } | undefined;
    if (!page) return null;
    const ids = storedIds(page.service_ids_json);
    const displayNames = storedDisplayNames(page.display_names_json, ids);
    if (!displayNames) return null;
    if (ids.length === 0) return null;
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.store.db.prepare(`
      SELECT id, name, state FROM services
      WHERE environment_id = ? AND id IN (${placeholders})
      ORDER BY name COLLATE NOCASE, id
    `).all(page.environment_id, ...ids) as Array<{ id: string; name: string; state: ServiceState }>;
    // Do not silently turn a deleted service into an apparently healthy page.
    if (rows.length !== ids.length || new Set(rows.map((row) => row.id)).size !== ids.length) return null;
    const incidents = listStatusIncidents(this.store.db, id, rows.map((row) => row.id));
    return parsePublicStatus({
      version: 1,
      title: page.title,
      generatedAt: Date.now(),
      services: rows.map(({ id, name, state }) => ({ name: displayNames[id] ?? name, state })),
      incidents,
    });
  }

  private project(id: string): ProjectRow | null {
    const row = this.store.db.prepare("SELECT name FROM projects WHERE id = ?").get(id) as ProjectRow | undefined;
    return row ?? null;
  }

  private environments(projectId: string): StatusPageEnvironment[] {
    const state = this.store.state();
    return state.environments
      .filter((environment) => environment.projectId === projectId && !environment.preview && !environment.closedAt &&
        (environment.expiresAt === null || environment.expiresAt > Date.now()))
      .map((environment) => ({
        id: environment.id,
        name: environment.name,
        services: state.services
          .filter((service) => service.environmentId === environment.id)
          .map(({ id, name, state: serviceState }) => ({ id, name, state: serviceState }))
          .sort((first, second) => first.name.localeCompare(second.name)),
      }))
      .sort((first, second) => first.name.localeCompare(second.name));
  }

  private isSelectableEnvironment(projectId: string, environmentId: string): boolean {
    return this.environments(projectId).some((environment) => environment.id === environmentId);
  }

  private servicesBelongTo(environmentId: string, ids: string[]): boolean {
    const placeholders = ids.map(() => "?").join(",");
    const row = this.store.db.prepare(
      `SELECT COUNT(*) AS count FROM services WHERE environment_id = ? AND id IN (${placeholders})`,
    ).get(environmentId, ...ids) as { count: number };
    return row.count === ids.length;
  }

  private newPublicId(): string {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const id = randomBytes(16).toString("hex");
      const inUse = this.store.db.prepare("SELECT 1 FROM status_pages WHERE public_id = ?").get(id);
      if (!inUse) return id;
    }
    throw new Error("Could not create a public status page address");
  }
}
