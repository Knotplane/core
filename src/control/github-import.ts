import { serviceSpec } from "./service-spec.ts";
import type { ServiceSpec } from "./types.ts";
import { createHash } from "node:crypto";

const serviceName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface GitHubAppImportRequest {
  environmentId: string;
  installationId: number;
  repositoryId: number;
  name: string;
  kind: "web" | "bot";
  branch?: string;
  autoDeploy: boolean;
  previews: boolean;
  spec: ServiceSpec;
}

export function gitHubAppImportFingerprint(input: GitHubAppImportRequest): string {
  return createHash("sha256").update(JSON.stringify({
    environmentId: input.environmentId, installationId: input.installationId,
    repositoryId: input.repositoryId, name: input.name, kind: input.kind,
    branch: input.branch ?? null, autoDeploy: input.autoDeploy, previews: input.previews,
    source: input.spec.source, port: input.spec.port ?? null, domains: input.spec.domains,
  })).digest("hex");
}

/**
 * Accept only the small, public import declaration. The repository URL, token,
 * revision and credentials all come from the configured GitHub App instead of
 * the caller's JSON.
 */
export function gitHubAppImportRequest(value: Record<string, unknown>): GitHubAppImportRequest | null {
  const allowed = new Set(["environmentId", "installationId", "repositoryId", "name", "kind", "branch", "port", "domains", "subdirectory", "autoDeploy", "previews"]);
  if (Object.keys(value).some((key) => !allowed.has(key))) return null;
  const environmentId = typeof value.environmentId === "string" && /^[0-9a-f-]{36}$/.test(value.environmentId) ? value.environmentId : null;
  const installationId = typeof value.installationId === "number" && Number.isSafeInteger(value.installationId) && value.installationId > 0 ? value.installationId : null;
  const repositoryId = typeof value.repositoryId === "number" && Number.isSafeInteger(value.repositoryId) && value.repositoryId > 0 ? value.repositoryId : null;
  const name = typeof value.name === "string" && serviceName.test(value.name) ? value.name : null;
  const kind = value.kind === "web" || value.kind === "bot" ? value.kind : null;
  const branch = value.branch === undefined ? undefined : typeof value.branch === "string" && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(value.branch) && !value.branch.includes("..") && !value.branch.includes("//") ? value.branch : null;
  if (!environmentId || !installationId || !repositoryId || !name || !kind || branch === null || typeof value.autoDeploy !== "boolean" || typeof value.previews !== "boolean") return null;
  const spec = serviceSpec({
    kind,
    git: { url: "https://github.com/placeholder/placeholder.git", ref: "0".repeat(40), ...(value.subdirectory === undefined ? {} : { subdirectory: value.subdirectory }) },
    ...(kind === "web" ? { port: value.port === undefined ? 3000 : value.port, domains: value.domains === undefined ? [] : value.domains } : {}),
    variables: {}, bindings: {}, limits: {},
  });
  if (!spec) return null;
  return { environmentId, installationId, repositoryId, name, kind, ...(branch === undefined ? {} : { branch }), autoDeploy: value.autoDeploy, previews: value.previews, spec };
}
