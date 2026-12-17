import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { archivePayloadLimit, assertEnvelopeLimit, openArchive, packArchive, restoreName, sealArchive, unpackArchive, validateTar } from "../scripts/host-recovery.mjs";

function tar(name, body = Buffer.from("fixture")) {
  const header = Buffer.alloc(512); Buffer.from(name).copy(header, 0); Buffer.from("0000644\0").copy(header, 100); Buffer.from(body.length.toString(8).padStart(11, "0") + "\0").copy(header, 124); header[156] = "0".charCodeAt(0); Buffer.from("ustar\0").copy(header, 257);
  return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512), Buffer.alloc(1024)]);
}
test("host recovery encrypts authenticated volume records and maps only system volume names", () => {
  const roles = ["knotplane-data", "knotplane-agent", "knotplane-routes", "knotplane-certificates", "knotplane-backups"];
  const records = roles.map((role) => tar(`./${role}`)); const manifest = { version: 1, sourceProject: "source", instanceId: "a0000000-0000-4000-8000-000000000001", volumes: roles.map((role, index) => ({ kind: "system", role, name: `source_${role}`, bytes: records[index].length, sha256: createHash("sha256").update(records[index]).digest("hex") })) };
  const key = Buffer.alloc(32, 7); const plain = packArchive(manifest, records); assert.deepEqual(unpackArchive(openArchive(sealArchive(plain, key), key)).manifest, manifest);
  assert.equal(restoreName(manifest.volumes[0], "recovery"), "recovery_knotplane-data");
  assert.equal(restoreName({ kind: "managed", name: "knotplane-volume-x-data" }, "recovery"), "knotplane-volume-x-data");
  assert.throws(() => openArchive(sealArchive(plain, key), Buffer.alloc(32, 8)), /authentication/);
  const tampered = sealArchive(plain, key); tampered[tampered.length - 1] ^= 1; assert.throws(() => openArchive(tampered, key), /authentication/);
});
test("host recovery rejects traversal and link archive entries", () => {
  assert.throws(() => validateTar(tar("../escape")), /unsafe/);
  const link = tar("safe"); link[156] = "2".charCodeAt(0); assert.throws(() => validateTar(link), /unsafe/);
});
test("host recovery keeps a bounded envelope re-importable and rejects one byte over it", () => {
  const maximum = 8 * 1024 * 1024;
  assert.equal(archivePayloadLimit(maximum), maximum - 2 * 1024 * 1024);
  assert.strictEqual(assertEnvelopeLimit(Buffer.alloc(maximum), maximum).length, maximum);
  assert.throws(() => assertEnvelopeLimit(Buffer.alloc(maximum + 1), maximum), /envelope/);
});
test("host recovery accepts a manifest with many bounded managed-volume entries", () => {
  const base = tar("./state"); const digest = createHash("sha256").update(base).digest("hex"); const instanceId = "a0000000-0000-4000-8000-000000000001";
  const system = ["knotplane-data", "knotplane-agent", "knotplane-routes", "knotplane-certificates", "knotplane-backups"].map((role) => ({ kind: "system", role, name: `source_${role}`, bytes: base.length, sha256: digest }));
  const managed = Array.from({ length: 128 }, (_, index) => ({ kind: "managed", name: `knotplane-volume-${index}`, labels: { "io.knotplane.managed": "true", "io.knotplane.instance-id": instanceId, "io.knotplane.service-id": "a0000000-0000-4000-8000-000000000002" }, bytes: base.length, sha256: digest }));
  assert.equal(unpackArchive(packArchive({ version: 1, sourceProject: "source", instanceId, volumes: [...system, ...managed] }, Array.from({ length: system.length + managed.length }, () => base))).manifest.volumes.length, 133);
});
