import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DockerApiError, dockerRequest, type DockerTransport } from "./docker.ts";
import type { ManagedResourceRequest } from "./resources.ts";

type DockerContainer = { Id?: unknown; Labels?: unknown };
type Inspection = { Id?: unknown; Config?: { Labels?: unknown }; State?: { Running?: unknown } };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const labelPrefix = "io.knotplane.";

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function labels(value: unknown): Record<string, string> | null {
  const item = record(value);
  if (!item || Object.values(item).some((entry) => typeof entry !== "string")) return null;
  return item as Record<string, string>;
}
function segment(value: string): string { return encodeURIComponent(value).replace(/%2F/g, "%2F"); }
function volumeName(resourceId: string): string { return `knotplane-resource-${resourceId}`; }

/**
 * Core-owned cleanup for Preview branches. It independently re-checks every
 * ownership label before removal and cannot affect a source or template whose
 * resource ID differs from the closed preview branch target.
 */
export class PreviewResourceCleanup {
  private readonly docker: DockerTransport;
  private readonly backupDirectory: string;
  constructor(docker: DockerTransport, backupDirectory: string) {
    this.docker = docker;
    this.backupDirectory = backupDirectory;
  }

  async destroyResource(request: ManagedResourceRequest): Promise<void> {
    const expected = this.expectedLabels(request);
    const raw = await dockerRequest(this.docker, "GET", `/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify({ label: [
      `${labelPrefix}managed=true`, `${labelPrefix}resource-id=${request.resourceId}`, `${labelPrefix}instance-id=${request.instanceId}`,
    ] }))}`);
    if (!Array.isArray(raw)) throw new Error("Docker returned an invalid container list");
    for (const value of raw) {
      const container = value as DockerContainer;
      if (typeof container.Id !== "string") throw new Error("Docker returned an invalid container ID");
      const inspection = await dockerRequest(this.docker, "GET", `/containers/${segment(container.Id)}/json`) as Inspection;
      if (typeof inspection.Id !== "string" || !this.owned(labels(inspection.Config?.Labels), expected))
        throw new Error("Refusing to remove a container whose Knotplane ownership labels do not match");
      if (inspection.State?.Running === true) await dockerRequest(this.docker, "POST", `/containers/${segment(inspection.Id)}/stop?t=10`);
      await dockerRequest(this.docker, "DELETE", `/containers/${segment(inspection.Id)}?force=true&v=false`);
    }
    const name = volumeName(request.resourceId);
    try {
      const volume = await dockerRequest(this.docker, "GET", `/volumes/${segment(name)}`) as { Labels?: unknown };
      if (!this.owned(labels(volume.Labels), expected)) throw new Error("Refusing to remove a volume whose Knotplane ownership labels do not match");
      await dockerRequest(this.docker, "DELETE", `/volumes/${segment(name)}`);
    } catch (error) {
      if (!(error instanceof DockerApiError) || error.status !== 404) throw error;
    }
  }

  async deletePostgresBackup(backupId: string): Promise<void> {
    if (!uuid.test(backupId)) throw new Error("PostgreSQL backup ID is invalid");
    await rm(join(this.backupDirectory, `${backupId}.kpgb`), { force: true });
  }

  private expectedLabels(request: ManagedResourceRequest): Record<string, string> {
    return {
      [`${labelPrefix}managed`]: "true", [`${labelPrefix}kind`]: "resource",
      [`${labelPrefix}resource-type`]: request.type, [`${labelPrefix}instance-id`]: request.instanceId,
      [`${labelPrefix}project-id`]: request.projectId, [`${labelPrefix}environment-id`]: request.environmentId,
      [`${labelPrefix}resource-id`]: request.resourceId,
    };
  }

  private owned(actual: Record<string, string> | null, expected: Record<string, string>): boolean {
    return Boolean(actual && Object.entries(expected).every(([key, value]) => actual[key] === value) &&
      (actual![`${labelPrefix}resource-role`] === undefined || actual![`${labelPrefix}resource-role`] === "database" || actual![`${labelPrefix}resource-role`] === "pool"));
  }
}
