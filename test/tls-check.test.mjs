import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { certificateFingerprint, compareObservation, main, parseArguments, readState, writeState } from "../scripts/tls-check.mjs";

const now = Date.parse("2026-12-17T00:00:00.000Z");

function observation(overrides = {}) {
  return { hostname: "control.example.com", port: 443, fingerprintSha256: "a".repeat(64), notBefore: "2026-12-16T00:00:00.000Z", notAfter: "2027-03-17T00:00:00.000Z", observedAt: "2026-12-17T00:00:00.000Z", ...overrides };
}

test("TLS check accepts one explicit DNS hostname and safe bounds", () => {
  assert.equal(parseArguments(["control.example.com", "--port", "8443", "--min-valid-days", "21"]).hostname, "control.example.com");
  for (const values of [["https://control.example.com"], ["127.0.0.1"], ["control.example.com", "--record"], ["control.example.com", "--port", "0"]]) {
    assert.throws(() => parseArguments(values), /hostname|state|port/);
  }
});

test("TLS observation distinguishes renewal from an unexpected replacement", () => {
  const previous = observation();
  assert.equal(compareObservation(previous, observation(), 14, now).status, "unchanged");
  assert.equal(compareObservation(previous, observation({ fingerprintSha256: "b".repeat(64), notAfter: "2027-06-17T00:00:00.000Z" }), 14, now).status, "renewed");
  assert.equal(compareObservation(previous, observation({ fingerprintSha256: "c".repeat(64), notAfter: previous.notAfter }), 14, now).status, "changed");
  assert.throws(() => compareObservation(previous, observation({ notAfter: "2026-12-18T00:00:00.000Z" }), 14, now), /expires/);
});

test("TLS fingerprints accept only canonical SHA-256 forms or derive from certificate bytes", () => {
  const compact = "Ab".repeat(32);
  const colonSeparated = compact.match(/.{2}/g).join(":");
  assert.equal(certificateFingerprint({ fingerprint256: compact }), compact.toLowerCase());
  assert.equal(certificateFingerprint({ fingerprint256: colonSeparated }), compact.toLowerCase());
  assert.equal(certificateFingerprint({ fingerprint256: "aa:".repeat(32), raw: Buffer.from("certificate-bytes") }), "efa1655555276292e3c43b3d340c9d79be9db2738ac37ef9dcd6fc5f3554f251");
  assert.throws(() => certificateFingerprint({ fingerprint256: "aa:bb" }), /certificate/);
});

test("TLS state is owner-only and a record is compared before replacement", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-tls-check-"));
  const statePath = join(directory, "certificates.json");
  try {
    await writeState(statePath, { version: 1, certificates: { "control.example.com:443": observation() } });
    assert.equal((await readState(statePath)).certificates["control.example.com:443"].fingerprintSha256, "a".repeat(64));
    const result = await main(["control.example.com", "--state", statePath, "--record"], {
      now,
      observeCertificate: async () => observation({ fingerprintSha256: "b".repeat(64), notAfter: "2027-06-17T00:00:00.000Z" }),
    });
    assert.equal(result.status, "renewed");
    assert.equal(JSON.parse(readFileSync(statePath, "utf8")).certificates["control.example.com:443"].fingerprintSha256, "b".repeat(64));
    chmodSync(statePath, 0o644);
    await assert.rejects(() => readState(statePath), /owner-only/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("TLS check requires a renewal when requested", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-tls-check-"));
  const statePath = join(directory, "certificates.json");
  try {
    await writeState(statePath, { version: 1, certificates: { "control.example.com:443": observation() } });
    await assert.rejects(() => main(["control.example.com", "--state", statePath, "--require-renewal"], { now, observeCertificate: async () => observation() }), /not renewed/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("TLS observer rejects an unauthorized peer without writing a state record", async () => {
  class Socket extends EventEmitter {
    authorized = false;
    authorizationError = "UNABLE_TO_VERIFY_LEAF_SIGNATURE";
    setTimeout() {}
    destroy() {}
    end() {}
    getPeerCertificate() { return {}; }
  }
  const socket = new Socket();
  const pending = main(["control.example.com"], { now, connectTls: () => socket });
  queueMicrotask(() => socket.emit("secureConnect"));
  await assert.rejects(() => pending, /not authorized/);
});
