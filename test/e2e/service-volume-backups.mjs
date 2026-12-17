import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

if (process.env.KNOTPLANE_E2E !== "1") throw new Error("Set KNOTPLANE_E2E=1 before creating Docker test resources");
const { UnixDockerTransport } = await import("../../src/agent/docker.ts");
const { ServiceVolumeBackups } = await import("../../src/agent/service-volume-backups.ts");
const run = (args) => {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`docker ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
};
const id = randomUUID(); const sourceServiceId = randomUUID(); const targetServiceId = randomUUID();
const projectId = randomUUID(); const sourceEnvironmentId = randomUUID(); const targetEnvironmentId = randomUUID(); const instanceId = randomUUID();
const sourceVolume = `knotplane-volume-${sourceServiceId.replaceAll("-", "")}-state`; const targetVolume = `knotplane-volume-${targetServiceId.replaceAll("-", "")}-state`;
const sourceContainer = `knotplane-e2e-volume-source-${id}`; const targetContainer = `knotplane-e2e-volume-target-${id}`;
const labels = (serviceId, environmentId) => ["io.knotplane.managed=true", `io.knotplane.instance-id=${instanceId}`, `io.knotplane.project-id=${projectId}`, `io.knotplane.environment-id=${environmentId}`, `io.knotplane.service-id=${serviceId}`];
const sourceLabels = labels(sourceServiceId, sourceEnvironmentId); const targetLabels = labels(targetServiceId, targetEnvironmentId);
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "knotplane-volume-e2e-"));
try {
  run(["info"]);
  run(["volume", "create", ...sourceLabels.map((x) => `--label=${x}`), "--label=io.knotplane.volume-name=state", sourceVolume]);
  run(["volume", "create", ...targetLabels.map((x) => `--label=${x}`), "--label=io.knotplane.volume-name=state", targetVolume]);
  run(["run", "--rm", "-v", `${sourceVolume}:/state`, "postgres:16-alpine", "sh", "-c", "printf e2e >/state/payload"]);
  const sourceContainerId = run(["create", "--name", sourceContainer, ...sourceLabels.flatMap((x) => ["--label", x]), "-v", `${sourceVolume}:/state`, "postgres:16-alpine", "sh", "-c", "sleep 30"]);
  const targetContainerId = run(["create", "--name", targetContainer, ...targetLabels.flatMap((x) => ["--label", x]), "-v", `${targetVolume}:/state`, "postgres:16-alpine", "sh", "-c", "sleep 30"]);
  const backups = new ServiceVolumeBackups(new UnixDockerTransport(process.env.DOCKER_SOCKET ?? "/var/run/docker.sock"), { dataDirectory: temp, backupDirectory: path.join(temp, "backups") });
  const backupId = randomUUID();
  const source = { instanceId, projectId, environmentId: sourceEnvironmentId, serviceId: sourceServiceId, volumeName: "state", mountPath: "/state", containerId: sourceContainerId };
  const target = { instanceId, projectId, environmentId: targetEnvironmentId, serviceId: targetServiceId, volumeName: "state", mountPath: "/state", containerId: targetContainerId };
  const backup = await backups.backup({ backupId, source }); await backups.verify({ backupId, checksum: backup.checksum, source }); await backups.restore({ backupId, checksum: backup.checksum, source, target });
  run(["start", targetContainer]); if (run(["exec", targetContainer, "cat", "/state/payload"]) !== "e2e") throw new Error("restored Volume content did not match source");
  process.stdout.write("Service Volume backup E2E passed\n");
} finally {
  for (const item of [sourceContainer, targetContainer]) try { run(["rm", "-f", item]); } catch {}
  for (const item of [sourceVolume, targetVolume]) try { run(["volume", "rm", item]); } catch {}
  await fs.rm(temp, { recursive: true, force: true });
}
