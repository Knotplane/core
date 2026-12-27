import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  TunnelOriginTls,
  tunnelOriginServerName,
} from "../src/agent/tunnel-origin-tls.ts";

const execFile = promisify(execFileCallback);

test("creates a private CA-backed Tunnel origin certificate and Traefik configuration", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-tunnel-tls-"));
  const originDirectory = join(directory, "origin");
  const caDirectory = join(directory, "ca");
  const caKeyDirectory = join(directory, "ca-key");
  try {
    const tls = new TunnelOriginTls({
      routeDirectory: join(directory, "routes"),
      originDirectory,
      caDirectory,
      caKeyDirectory,
    });
    await tls.ensure();
    await tls.ensure();
    const state = JSON.parse(readFileSync(join(originDirectory, "current.json"), "utf8")) as { certificate: string; key: string };
    const originCertificate = join(originDirectory, state.certificate);
    await execFile("openssl", ["verify", "-CAfile", join(caDirectory, "ca.pem"), originCertificate]);
    const subject = await execFile("openssl", ["x509", "-in", originCertificate, "-noout", "-ext", "subjectAltName"]);
    assert.match(subject.stdout, new RegExp(`DNS:${tunnelOriginServerName}`));
    const route = readFileSync(join(directory, "routes", "knotplane-tunnel-origin.yml"), "utf8");
    assert.match(route, new RegExp(`certFile: /etc/traefik/tunnel-origin/${state.certificate}`));
    assert.match(route, new RegExp(`keyFile: /etc/traefik/tunnel-origin/${state.key}`));

    const untrustedCa = join(directory, "untrusted-ca.pem");
    const untrustedKey = join(directory, "untrusted-ca-key.pem");
    await execFile("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", untrustedKey, "-out", untrustedCa, "-subj", "/CN=Untrusted"]);
    await assert.rejects(execFile("openssl", ["verify", "-CAfile", untrustedCa, originCertificate]));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("renews a nearing-expiry leaf and retries after a failed renewal", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-tunnel-renewal-"));
  const originDirectory = join(directory, "origin");
  const options = {
    routeDirectory: join(directory, "routes"),
    originDirectory,
    caDirectory: join(directory, "ca"),
    caKeyDirectory: join(directory, "ca-key"),
  };
  try {
    await new TunnelOriginTls(options).ensure();
    const original = JSON.parse(readFileSync(join(originDirectory, "current.json"), "utf8")) as { certificate: string };
    let failRenewal = true;
    const renewing = new TunnelOriginTls({
      ...options,
      certificateIsValid: async (path) => !path.endsWith(original.certificate),
      command: async (file, args) => {
        if (failRenewal && args[0] === "req") throw new Error("simulated OpenSSL failure");
        await execFile(file, args);
      },
    });
    await assert.rejects(renewing.ensure(), /simulated OpenSSL failure/);
    failRenewal = false;
    await renewing.ensure();
    const renewed = JSON.parse(readFileSync(join(originDirectory, "current.json"), "utf8")) as { certificate: string };
    assert.notEqual(renewed.certificate, original.certificate);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("recovers a CA rotation interrupted before the connector can switch origins", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-tunnel-ca-rotation-"));
  const originDirectory = join(directory, "origin");
  const caDirectory = join(directory, "ca");
  const caKeyDirectory = join(directory, "ca-key");
  const options = { routeDirectory: join(directory, "routes"), originDirectory, caDirectory, caKeyDirectory };
  try {
    await new TunnelOriginTls(options).ensure();
    const originalOrigin = JSON.parse(readFileSync(join(originDirectory, "current.json"), "utf8")) as { certificate: string; caGeneration: string };
    const originalAuthority = JSON.parse(readFileSync(join(caKeyDirectory, "current.json"), "utf8")) as { certificate: string };
    let generatedAuthority = false;
    const interrupted = new TunnelOriginTls({
      ...options,
      certificateIsValid: async (path) => !path.endsWith(originalAuthority.certificate),
      command: async (file, args) => {
        if (args[0] === "req" && args.includes("-x509")) generatedAuthority = true;
        else if (generatedAuthority && args[0] === "req") throw new Error("interrupted after CA rotation");
        await execFile(file, args);
      },
    });
    await assert.rejects(interrupted.ensure(), /interrupted after CA rotation/);
    assert.deepEqual(JSON.parse(readFileSync(join(originDirectory, "current.json"), "utf8")), originalOrigin, "the active Traefik origin stays unchanged before the connector reload");

    const recovered = new TunnelOriginTls(options);
    const state = await recovered.ensure();
    const replacementAuthority = JSON.parse(readFileSync(join(caKeyDirectory, "current.json"), "utf8")) as { generation: string };
    assert.deepEqual(state, { connectorVersion: "transition:" + replacementAuthority.generation, activationRequired: true });
    assert.equal(await recovered.activate(), true);
    const current = JSON.parse(readFileSync(join(originDirectory, "current.json"), "utf8")) as { caGeneration: string };
    assert.notEqual(current.caGeneration, originalOrigin.caGeneration);
    const bundle = readFileSync(join(caDirectory, "ca.pem"), "utf8");
    assert.equal((bundle.match(/BEGIN CERTIFICATE/g) ?? []).length, 1, "the bundle retires the former CA after the handover");
    await assert.rejects(execFile("openssl", ["verify", "-CAfile", join(caDirectory, "ca.pem"), join(originDirectory, originalOrigin.certificate)]));
    await recovered.cleanup();
    assert.equal(existsSync(join(caDirectory, originalAuthority.certificate)), false, "the former CA certificate is reclaimed after the active connector reload");
    assert.equal(existsSync(join(originDirectory, originalOrigin.certificate)), false, "the former leaf certificate is reclaimed after the active connector reload");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
