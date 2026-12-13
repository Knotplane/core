import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { SecretVault } from "./resources.ts";

export type SharedVariableScope = "project" | "environment";
export type SharedVariableMetadata = { names: string[]; version: string };

const keyPattern = /^[A-Z][A-Z0-9_]{0,62}$/;
const reserved = new Set(["KNOTPLANE_BINDINGS", "KNOTPLANE_RPC"]);
const identifier = /^[0-9a-f-]{36}$/i;
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function variables(value: unknown, label: string): Record<string, string> {
  if (!record(value)) throw new Error(`${label} must be an object`);
  const entries = Object.entries(value);
  if (entries.length > 100) throw new Error(`${label} has too many entries`);
  const output: Record<string, string> = {};
  for (const [key, item] of entries) {
    if (!keyPattern.test(key) || reserved.has(key) || typeof item !== "string" || item.length > 8_192 || item.includes("\0"))
      throw new Error(`${label} contains an invalid entry`);
    output[key] = item;
  }
  return output;
}

/** Encrypted project and environment defaults. API callers receive metadata only. */
export class SharedVariables {
  private readonly db: DatabaseSync;
  private readonly vault: SecretVault;

  constructor(db: DatabaseSync, vault: SecretVault) {
    this.db = db;
    this.vault = vault;
    this.db.exec(`CREATE TABLE IF NOT EXISTS shared_runtime_variables (
      scope TEXT NOT NULL CHECK(scope IN ('project', 'environment')),
      scope_id TEXT NOT NULL,
      encrypted_variables TEXT NOT NULL,
      version TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(scope, scope_id)
    );`);
  }

  metadata(scope: SharedVariableScope, id: string): SharedVariableMetadata {
    this.assertScope(scope, id);
    const row = this.row(scope, id);
    const values = row ? this.decrypt(row.encrypted_variables) : {};
    return { names: Object.keys(values).sort(), version: row?.version ?? this.emptyVersion(scope, id) };
  }

  update(scope: SharedVariableScope, id: string, input: unknown): SharedVariableMetadata {
    this.assertScope(scope, id);
    if (!record(input) || Object.keys(input).some((key) => key !== "version" && key !== "set" && key !== "unset") ||
      typeof input.version !== "string" || input.version.length < 1 || input.version.length > 128 ||
      !Object.hasOwn(input, "set") || !Object.hasOwn(input, "unset") || !Array.isArray(input.unset))
      throw new Error("Shared variable update is invalid");
    const set = variables(input.set, "set");
    const unset = input.unset as unknown[];
    if (unset.length > 100 || unset.some((key) => typeof key !== "string" || !keyPattern.test(key) || reserved.has(key)) || new Set(unset).size !== unset.length)
      throw new Error("unset contains an invalid entry");
    if (Object.keys(set).some((key) => unset.includes(key))) throw new Error("A variable cannot be set and unset together");
    const previous = this.row(scope, id);
    const expected = previous?.version ?? this.emptyVersion(scope, id);
    if (input.version !== expected) throw new Error("Shared variables have changed. Refresh and try again.");
    const next = previous ? this.decrypt(previous.encrypted_variables) : {};
    for (const key of unset) delete next[key as string];
    Object.assign(next, set);
    // Validate the final value as well. A sequence of individually valid
    // writes must not create an unreadable record beyond the shared limit.
    variables(next, "variables");
    const version = randomUUID();
    const encrypted = this.vault.encrypt(next);
    const now = Date.now();
    this.db.exec("SAVEPOINT shared_variable_update");
    try {
      const result = previous
        ? this.db.prepare(`UPDATE shared_runtime_variables SET encrypted_variables = ?, version = ?, updated_at = ?
            WHERE scope = ? AND scope_id = ? AND version = ?`).run(encrypted, version, now, scope, id, expected)
        : this.db.prepare(`INSERT INTO shared_runtime_variables(scope, scope_id, encrypted_variables, version, updated_at)
            VALUES (?, ?, ?, ?, ?) ON CONFLICT(scope, scope_id) DO NOTHING`).run(scope, id, encrypted, version, now);
      if (Number(result.changes) !== 1) throw new Error("Shared variables have changed. Refresh and try again.");
      this.db.exec("RELEASE SAVEPOINT shared_variable_update");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT shared_variable_update; RELEASE SAVEPOINT shared_variable_update");
      throw error;
    }
    return { names: Object.keys(next).sort(), version };
  }

  /** Preview environments skip project/source values and use only their own scope. */
  resolve(environmentId: string, declared: Record<string, string>): Record<string, string> {
    const environment = this.environment(environmentId);
    const project = environment.source_environment_id === null ? this.values("project", environment.project_id) : {};
    return { ...project, ...this.values("environment", environmentId), ...declared };
  }

  /**
   * Returns null when this environment has no configured shared scope.  Keeping
   * that case out of the change hash preserves approvals created before this
   * feature was introduced.
   */
  versionForEnvironment(environmentId: string): string | null {
    const environment = this.environment(environmentId);
    const environmentRow = this.row("environment", environmentId);
    if (environment.source_environment_id !== null)
      return environmentRow ? `preview:${environmentRow.version}` : null;
    const projectRow = this.row("project", environment.project_id);
    if (!projectRow && !environmentRow) return null;
    return `${projectRow?.version ?? this.emptyVersion("project", environment.project_id)}:${environmentRow?.version ?? this.emptyVersion("environment", environmentId)}`;
  }

  private environment(id: string): { project_id: string; source_environment_id: string | null } {
    const row = this.db.prepare("SELECT project_id, source_environment_id FROM environments WHERE id = ?").get(id) as { project_id: string; source_environment_id: string | null } | undefined;
    if (!row) throw new Error("Environment not found");
    return row;
  }
  private values(scope: SharedVariableScope, id: string): Record<string, string> { const row = this.row(scope, id); return row ? this.decrypt(row.encrypted_variables) : {}; }
  private row(scope: SharedVariableScope, id: string): { encrypted_variables: string; version: string } | undefined { return this.db.prepare("SELECT encrypted_variables, version FROM shared_runtime_variables WHERE scope = ? AND scope_id = ?").get(scope, id) as { encrypted_variables: string; version: string } | undefined; }
  private decrypt(value: string): Record<string, string> { return variables(this.vault.decrypt<unknown>(value), "stored variables"); }
  private emptyVersion(scope: SharedVariableScope, id: string): string { return `empty:${scope}:${id}`; }
  private assertScope(scope: SharedVariableScope, id: string): void {
    if ((scope !== "project" && scope !== "environment") || !identifier.test(id)) throw new Error("Shared variable scope was not found");
    const table = scope === "project" ? "projects" : "environments";
    if (!this.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id)) throw new Error("Shared variable scope was not found");
  }
}
