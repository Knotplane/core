import assert from "node:assert/strict";
import test from "node:test";
import { parsePublicStatus, statusHeaders, statusHtml, type PublicStatus } from "../src/status/public.ts";

const snapshot: PublicStatus = {
  version: 1,
  title: "Example <Status>",
  generatedAt: Date.UTC(2026, 11, 17, 12, 30),
  services: [
    { name: "Web <main>", state: "running" },
    { name: "API", state: "pending" },
  ],
};

test("public status accepts only the versioned public contract", () => {
  assert.deepEqual(parsePublicStatus(snapshot), { ...snapshot, incidents: [] });
  assert.equal(parsePublicStatus({ ...snapshot, privateError: "do not publish" }), null);
  assert.equal(parsePublicStatus({ ...snapshot, title: " Example" }), null);
  assert.equal(parsePublicStatus({ ...snapshot, generatedAt: Number.POSITIVE_INFINITY }), null);
  assert.equal(parsePublicStatus({ ...snapshot, services: [] }), null);
  assert.equal(parsePublicStatus({ ...snapshot, services: [{ name: "API", state: "leaking" }] }), null);
  assert.equal(parsePublicStatus({ ...snapshot, services: [{ name: "API", state: "running", domain: "private.example" }] }), null);
  const withIncidents = parsePublicStatus({
    ...snapshot,
    incidents: [
      { serviceIndex: 1, startedAt: Date.UTC(2026, 11, 17, 12, 10), resolvedAt: null },
      { serviceIndex: 0, startedAt: Date.UTC(2026, 11, 17, 11, 10), resolvedAt: Date.UTC(2026, 11, 17, 11, 15) },
    ],
  });
  assert.deepEqual(withIncidents?.incidents, [
    { serviceIndex: 1, startedAt: Date.UTC(2026, 11, 17, 12, 10), resolvedAt: null },
    { serviceIndex: 0, startedAt: Date.UTC(2026, 11, 17, 11, 10), resolvedAt: Date.UTC(2026, 11, 17, 11, 15) },
  ]);
  assert.equal(parsePublicStatus({ ...snapshot, incidents: [{ serviceIndex: 2, startedAt: 1, resolvedAt: null }] }), null);
  assert.equal(parsePublicStatus({ ...snapshot, incidents: [{ serviceIndex: 0, startedAt: 3, resolvedAt: 2 }] }), null);
  assert.equal(parsePublicStatus({ ...snapshot, incidents: [{ serviceIndex: 0, startedAt: 1, resolvedAt: null, private: true }] }), null);
  assert.equal(parsePublicStatus({ ...snapshot, incidents: [{ serviceIndex: 0, startedAt: 1, resolvedAt: null }, { serviceIndex: 1, startedAt: 2, resolvedAt: null }] }), null);
});

test("public status renders escaped standalone runtime information", () => {
  const document = statusHtml(snapshot);
  assert.match(document, /<!doctype html>/);
  assert.match(document, /Example &lt;Status&gt;/);
  assert.match(document, /Web &lt;main&gt;/);
  assert.equal(document.includes("Example <Status>"), false);
  assert.match(document, /Service changes in progress/);
  assert.match(document, /HTTP availability is not measured/);
  assert.equal(document.includes("<script"), false);
  assert.match(document, /Status generated at:/);
  assert.match(document, /2026-12-17 12:30:00 UTC/);
  assert.match(document, /http-equiv="refresh" content="60"/);
  assert.match(document, /--kp-base:#0d0e11; --kp-canvas:#101114; --kp-panel:#141518/);
  assert.match(document, /background:var\(--kp-base\); min-height/);
  assert.match(document, /brand-mark/);
  assert.match(document, /\.service \+ \.service \{ border-top: 1px solid var\(--kp-line\); \}/);
  assert.match(document, /service-state-icon/);
  assert.equal(document.includes("service-marker"), false);
  assert.equal(document.includes("Powered by Knotplane"), false);
  assert.match(document, /grid-template-columns:minmax\(0,1fr\); justify-content:stretch/);
  assert.equal(document.includes("radial-gradient(circle at 50% -10%"), false);
  assert.match(document, /No published incident history yet/);
});

test("public incident history uses published names and does not assert ongoing status when stale", () => {
  const withHistory: PublicStatus = {
    ...snapshot,
    incidents: [
      { serviceIndex: 1, startedAt: Date.UTC(2026, 11, 17, 12, 10), resolvedAt: null },
      { serviceIndex: 0, startedAt: Date.UTC(2026, 11, 17, 11, 10), resolvedAt: Date.UTC(2026, 11, 17, 11, 15) },
    ],
  };
  const document = statusHtml(withHistory);
  assert.match(document, /Incident history/);
  assert.match(document, /API/);
  assert.match(document, /Started 2026-12-17 12:10:00 UTC/);
  assert.match(document, /Resolved 2026-12-17 11:15:00 UTC/);
  assert.match(document, /class="incident-times"/);
  assert.match(document, />Ongoing</);
  const staleDocument = statusHtml(withHistory, true);
  assert.match(staleDocument, /Last recorded ongoing/);
  assert.match(staleDocument, /Source updates are unavailable/);
  assert.equal(staleDocument.includes(">Ongoing<"), false);
});

test("stale data makes every service unknown and avoids an operational summary", () => {
  const document = statusHtml(snapshot, true);
  assert.match(document, /Status unavailable/);
  assert.match(document, /stopped receiving status updates/);
  assert.equal(document.includes("All services running"), false);
  assert.equal(document.includes('class="badge badge-running"'), false);
  assert.equal((document.match(/class="badge badge-unknown"/g) ?? []).length, 2);
});

test("public page headers prevent caching, framing, and content sniffing", () => {
  assert.deepEqual(statusHeaders(), {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  });
});
