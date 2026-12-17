import assert from "node:assert/strict";
import test from "node:test";
import type { DockerResponse, DockerTransport } from "../src/agent/docker.ts";
import { aggregateIngressTraffic } from "../src/agent/ingress-traffic.ts";
import { Reconciler } from "../src/agent/reconciler.ts";

const service = "2badd766-fef1-4ce6-b15b-d90afe6a37ab";
const router = `service-${service.replaceAll("-", "")}@file`;
const start = Date.parse("2026-12-17T00:00:00.000Z");

function line(timestamp: string, values: Record<string, unknown>): string {
  return `${timestamp} ${JSON.stringify({ RouterName: router, ...values })}`;
}

function frame(text: string): Buffer {
  const body = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

test("reduces only managed service access records using Docker log timestamps", () => {
  const result = aggregateIngressTraffic([
    line("2026-12-17T00:00:10.000Z", { DownstreamStatus: 200, DownstreamContentSize: 40, Duration: 1_500_000 }),
    line("2026-12-17T00:00:30.000Z", { DownstreamStatus: 429, DownstreamContentSize: 2, Duration: 2_000_000 }),
    line("2026-12-17T00:01:00.000Z", { DownstreamStatus: 403, DownstreamContentSize: 3, Duration: 500_000 }),
    `2026-12-17T00:00:15.000Z ${JSON.stringify({ RouterName: "admin@file", DownstreamStatus: 200, DownstreamContentSize: 999, Duration: 1 })}`,
    line("2026-12-16T23:59:59.999Z", { DownstreamStatus: 500, DownstreamContentSize: 9, Duration: 1 }),
    line("2026-12-17T00:02:00.000Z", { DownstreamStatus: 500, DownstreamContentSize: 9, Duration: 1 }),
  ].join("\n"), start, start + 120_000, 2_001);

  assert.equal(result.truncated, false);
  assert.deepEqual(result.rows, [
    { serviceId: service, minute: start, requests: 2, status2xx: 1, status3xx: 0, status4xx: 1, status5xx: 0, responses403: 0, responses429: 1, bytes: 42, durationMs: 3.5 },
    { serviceId: service, minute: start + 60_000, requests: 1, status2xx: 0, status3xx: 0, status4xx: 1, status5xx: 0, responses403: 1, responses429: 0, bytes: 3, durationMs: 0.5 },
  ]);
});

test("marks a bounded Docker log query as truncated at its line limit", () => {
  const record = line("2026-12-17T00:00:10.000Z", { DownstreamStatus: 204, DownstreamContentSize: 0, Duration: 0 });
  const result = aggregateIngressTraffic(`${record}\n${record}`, start, start + 60_000, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.rows[0]?.requests, 2);
});

test("drops an overflowing row before changing any of its aggregate counters", () => {
  const result = aggregateIngressTraffic([
    line("2026-12-17T00:00:10.000Z", { DownstreamStatus: 200, DownstreamContentSize: Number.MAX_SAFE_INTEGER, Duration: 1_000_000 }),
    line("2026-12-17T00:00:20.000Z", { DownstreamStatus: 429, DownstreamContentSize: 1, Duration: 1_000_000 }),
  ].join("\n"), start, start + 60_000, 2_001);
  assert.deepEqual(result.rows, [{
    serviceId: service,
    minute: start,
    requests: 1,
    status2xx: 1,
    status3xx: 0,
    status4xx: 0,
    status5xx: 0,
    responses403: 0,
    responses429: 0,
    bytes: Number.MAX_SAFE_INTEGER,
    durationMs: 1,
  }]);
});

test("uses an exclusive whole-second Docker boundary without dropping its final second", async () => {
  const now = Date.parse("2026-12-17T00:02:10.987Z");
  const until = Date.parse("2026-12-17T00:02:08.000Z");
  const calls: string[] = [];
  const flags = [
    "--accesslog.format=json",
    "--accesslog.fields.defaultmode=drop",
    "--accesslog.fields.headers.defaultmode=drop",
    "--accesslog.fields.names.RouterName=keep",
    "--accesslog.fields.names.DownstreamStatus=keep",
    "--accesslog.fields.names.DownstreamContentSize=keep",
    "--accesslog.fields.names.Duration=keep",
  ];
  const docker: DockerTransport = {
    async request(_method: string, requestPath: string): Promise<DockerResponse> {
      calls.push(requestPath);
      if (requestPath === "/containers/ingress/json") {
        return { status: 200, body: { Config: { Cmd: flags }, State: { Running: true } } };
      }
      return { status: 200, body: [{ Id: "ingress" }] };
    },
    async requestBuffer(_method: string, requestPath: string): Promise<{ status: number; body: Buffer }> {
      calls.push(requestPath);
      return { status: 200, body: frame(line("2026-12-17T00:02:07.999Z", { DownstreamStatus: 200, DownstreamContentSize: 1, Duration: 1_000_000 })) };
    },
  };
  const priorNow = Date.now;
  const priorProject = process.env.KNOTPLANE_COMPOSE_PROJECT;
  Date.now = () => now;
  process.env.KNOTPLANE_COMPOSE_PROJECT = "knotplane";
  try {
    const result = await new Reconciler(docker).ingressTraffic(until - 60_000);
    assert.equal(result.until, until);
    assert.equal(result.rows[0]?.requests, 1);
  } finally {
    Date.now = priorNow;
    if (priorProject === undefined) delete process.env.KNOTPLANE_COMPOSE_PROJECT;
    else process.env.KNOTPLANE_COMPOSE_PROJECT = priorProject;
  }
  assert.match(calls.at(-1) ?? "", new RegExp(`until=${until / 1_000}`));
});
