import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execute } from "../src/agent/recovery.ts";

const docker = { request: async () => ({ status: 500, body: {} }) };

test("offsite copy moves only authenticated encrypted archive bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "knotplane-recovery-"));
  const source = join(root, "source");
  const destination = join(root, "destination");
  const id = randomUUID();
  const body = Buffer.from("encrypted archive bytes");
  const originalSource = process.env.KNOTPLANE_BACKUP_DIRECTORY;
  const originalDestination = process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY;
  try {
    await mkdir(source, { mode: 0o700 });
    await chmod(source, 0o700);
    await writeFile(join(source, `${id}.kpgb`), body, { mode: 0o600 });
    process.env.KNOTPLANE_BACKUP_DIRECTORY = source;
    process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY = destination;
    const checksum = createHash("sha256").update(body).digest("hex");
    assert.deepEqual(await execute(docker, "offsite-copy", { backupId: id, checksum }), { copied: true, bytes: body.length, checksum });
    assert.deepEqual(await readFile(join(destination, `${id}.kpgb`)), body);
    assert.deepEqual(await execute(docker, "offsite-verify", { backupId: id }), { present: true, bytes: body.length, checksum });
    await assert.rejects(() => execute(docker, "offsite-copy", { backupId: id, checksum: "0".repeat(64) }), /checksum/);
  } finally {
    if (originalSource === undefined) delete process.env.KNOTPLANE_BACKUP_DIRECTORY; else process.env.KNOTPLANE_BACKUP_DIRECTORY = originalSource;
    if (originalDestination === undefined) delete process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY; else process.env.KNOTPLANE_RECOVERY_OFFSITE_DIRECTORY = originalDestination;
    await rm(root, { recursive: true, force: true });
  }
});
