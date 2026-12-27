import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  isPlatformApprovalRequired,
  platformOperationList,
  platformOperationOutput,
  type PlatformAction,
  type PlatformDomain,
  type PlatformOperationInput,
  type PlatformOperationResult,
} from "../web/platform-operations.ts";

type OperationPair = {
  [Domain in PlatformDomain]: {
    [Action in PlatformAction<Domain>]: readonly [Domain, Action];
  }[PlatformAction<Domain>];
}[PlatformDomain];

const literalDashboardOperations = [
  ["s3", "listObjects"], ["s3", "presign"], ["s3", "create"],
  ["groups", "create"], ["snapshots", "create"], ["grants", "revoke"],
  ["grants", "issue"], ["sites", "publish"], ["databases", "insert"],
  ["buckets", "put"], ["documents", "put"], ["snapshots", "restore"],
  ["scale", "configure"], ["sessions", "preview"],
  ["sessions", "publishDynamic"], ["sessions", "files"],
  ["sessions", "sandbox"], ["pitr", "create-baseline"], ["pitr", "restore"],
  ["queues", "create"], ["queues", "send"], ["queues", "receive"],
  ["queues", "ack"], ["queues", "nack"], ["queues", "configureConsumer"],
  ["queues", "consumerStatus"], ["queues", "removeConsumer"], ["cron", "create"],
  ["mail", "create"], ["actors", "call"], ["workflows", "start"],
  ["templates", "create"], ["mcp", "ai_propose"], ["workers", "run"],
  ["policies", "upsert"], ["access", "update"], ["access", "delete"],
  ["access", "create"], ["rate-limits", "create"], ["http-cache", "purge"],
  ["http-cache", "create"], ["secrets", "revoke"], ["secrets", "create"],
  ["secrets", "rotate"], ["flags", "create"], ["flags", "update"],
  ["flags", "history"], ["flags", "remove"], ["images", "transform"],
  ["streams", "create"], ["pipelines", "run"], ["pipelines", "create"],
  ["analytics", "query"], ["streams", "publish"], ["streams", "subscribe"],
  ["streams", "consume"], ["streams", "replay"], ["streams", "ack"],
  ["ai-gateway", "setModel"], ["ai-gateway", "usage"],
  ["ai-gateway", "configure"], ["vectors", "create"], ["vectors", "upsert"],
  ["vectors", "query"],
] as const satisfies readonly OperationPair[];

const dynamicDashboardOperations = [
  ["browser", "capture"], ["browser", "pdf"],
  ["grants", "list"], ["pitr", "list"], ["usage", "list"],
  ["workers", "create"], ["workers", "stop"],
  ["sessions", "create"], ["sessions", "start"], ["sessions", "pause"],
  ["sessions", "resume"], ["sessions", "close"],
  ["bindings", "create"], ["bindings", "revoke"],
  ["app-tools", "create"], ["app-tools", "revoke"],
] as const satisfies readonly OperationPair[];

test("Platform operation contracts preserve an approval response", () => {
  const approval: PlatformOperationResult<"queues", "send"> = {
    approvalRequired: true,
    approval: { id: "approval-1", specHash: "hash", expiresAt: 1 },
  };
  assert.equal(isPlatformApprovalRequired(approval), true);
  assert.equal(approval.approval?.id, "approval-1");
});

test("Platform operation contracts bind an action to its input", () => {
  const input: PlatformOperationInput<"queues", "send"> = {
    queueId: "queue-1",
    body: { type: "email", attempt: 1 },
  };
  const action: PlatformAction<"queues"> = "send";
  assert.equal(action, "send");
  assert.equal(input.queueId, "queue-1");
});

test("Queue Consumer operations keep their bounded delivery contract", () => {
  const configuration: PlatformOperationInput<"queues", "configureConsumer"> = {
    queueId: "queue-1", minConcurrency: 1, maxConcurrency: 8,
    targetBacklogPerConsumer: 10, maxOldestAgeSeconds: 60, cooldownSeconds: 30,
  };
  const status = platformOperationOutput("queues", "consumerStatus", {
    queueId: "queue-1", enabled: true, ready: 12, leased: 3,
    currentConcurrency: 4, availableDeliverySlots: 1,
  });
  const configured = platformOperationOutput("queues", "configureConsumer", {
    queueId: "queue-1", enabled: true, ready: 0, leased: 0,
    currentConcurrency: 1, availableDeliverySlots: 1,
  });
  const removed = platformOperationOutput("queues", "removeConsumer", {
    queueId: "queue-1", removed: true,
  });
  assert.equal(configuration.maxConcurrency, 8);
  assert.equal(status.availableDeliverySlots, 1);
  assert.equal(configured.enabled, true);
  assert.equal(removed.removed, true);
});

test("Platform list contracts preserve bare and enveloped server responses", () => {
  const sessions: PlatformOperationResult<"sessions", "list"> = [
    { id: "session-1", name: "preview", status: "ready", expiresAt: 1 },
  ];
  const legacyQueues: PlatformOperationResult<"queues", "list"> = {
    queues: [{ id: "queue-1", name: "jobs" }],
  };
  const legacyCron: PlatformOperationResult<"cron", "list"> = {
    cron: [{ id: "cron-1", name: "cleanup" }],
  };
  const stores: PlatformOperationResult<"s3", "list"> = {
    stores: [{ id: "store-1", name: "assets", backend: "local", quotaBytes: 10, usedBytes: 0 }],
  };
  assert.equal(Array.isArray(sessions), true);
  assert.equal(legacyQueues.queues[0]?.name, "jobs");
  assert.equal(legacyCron.cron[0]?.name, "cleanup");
  assert.equal(stores.stores[0]?.id, "store-1");
});

test("every literal dashboard operation is represented in the contract", () => {
  const sources = readdirSync(join(import.meta.dirname, "..", "web"))
    .filter((file) => /^Platform.*\.tsx$/.test(file))
    .map((file) => readFileSync(join(import.meta.dirname, "..", "web", file), "utf8"));
  const literalCalls = new Set(
    sources.flatMap((source) => [
      ...source.matchAll(/invoke\(\s*"([a-z0-9-]+)",\s*"([A-Za-z0-9_-]+)"/g),
    ]).map((match) => `${match[1]}.${match[2]}`),
  );
  const typedCalls = new Set([
    ...literalDashboardOperations,
    ...dynamicDashboardOperations,
  ].map(([domain, action]) => `${domain}.${action}`));
  assert.deepEqual(
    [...literalCalls].filter((operation) => !typedCalls.has(operation)),
    [],
    "every literal UI call must be added to the typed operation contract test",
  );
  assert.ok(dynamicDashboardOperations.length > 0);
});

test("operation response parser accepts valid envelopes and itemless analytics", () => {
  const streams = platformOperationOutput("streams", "list", {
    streams: [{ id: "stream-1", name: "events" }],
  });
  const analytics = platformOperationOutput("analytics", "query", {
    points: [{ pipelineId: "pipeline-1", bucketAt: 1, count: 2 }],
  });
  const signed = platformOperationOutput("s3", "presign", {
    method: "PUT", urlPath: "/objects/store/key", expiresAt: 1,
  });
  assert.equal(streams.streams[0]?.id, "stream-1");
  assert.equal(analytics.points[0]?.count, 2);
  assert.equal(signed.method, "PUT");
  assert.deepEqual(
    platformOperationList("s3", {
      stores: [{ id: "store-1", name: "assets", backend: "local", quotaBytes: 10, usedBytes: 0 }],
    }),
    [{ id: "store-1", name: "assets", backend: "local", quotaBytes: 10, usedBytes: 0 }],
  );
  const currentQueues = platformOperationOutput("queues", "list", [
    { id: "queue-1", name: "jobs", createdAt: 1 },
  ]);
  const legacyQueues = platformOperationOutput("queues", "list", {
    queues: [{ id: "queue-legacy", name: "jobs" }],
  });
  const legacyCron = platformOperationOutput("cron", "list", {
    cron: [{ id: "cron-legacy", name: "cleanup" }],
  });
  const legacyDocuments = platformOperationOutput("documents", "list", {
    documents: [{ id: "document-legacy", name: "notes" }],
  });
  const legacySessions = platformOperationOutput("sessions", "list", {
    sessions: [{ id: "session-legacy", name: "preview", status: "expired", expiresAt: 1 }],
  });
  assert.equal(platformOperationList("queues", currentQueues)[0]?.createdAt, 1);
  assert.equal(platformOperationList("queues", legacyQueues)[0]?.name, "jobs");
  assert.equal(platformOperationList("cron", legacyCron)[0]?.name, "cleanup");
  assert.equal(platformOperationList("documents", legacyDocuments)[0]?.name, "notes");
  assert.equal(platformOperationList("sessions", legacySessions)[0]?.status, "expired");
  assert.deepEqual(
    platformOperationList("grants", {
      capabilities: [{ id: "grant-1", expiresAt: 1 }],
    }),
    [{ capabilities: [{ id: "grant-1", expiresAt: 1 }] }],
  );
  assert.deepEqual(
    platformOperationList("pitr", {
      baselines: [{ id: "baseline-1" }], restores: [{ id: "restore-1" }],
    }),
    [{ baselines: [{ id: "baseline-1" }], restores: [{ id: "restore-1" }] }],
  );
});

test("operation response parser rejects malformed approvals and responses", () => {
  assert.equal(isPlatformApprovalRequired({ approvalRequired: true, approval: { id: "a" } }), false);
  assert.throws(
    () => platformOperationOutput("queues", "send", { approvalRequired: true, approval: { id: "a" } }),
    /invalid approval response/,
  );
  assert.throws(
    () => platformOperationOutput("streams", "list", { streams: [{ name: "missing id" }] }),
    /invalid streams\.streams list/,
  );
  assert.throws(() => platformOperationOutput("queues", "list", [{ id: "queue-1" }]), /invalid queue list/);
  assert.throws(
    () => platformOperationOutput("queues", "create", { id: "queue-1", name: "jobs" }),
    /invalid queue/,
  );
  assert.throws(
    () => platformOperationOutput("cron", "create", {
      id: "cron-1", name: "cleanup", expression: "*/5 * * * *", timezone: "UTC",
    }),
    /invalid cron/,
  );
  assert.throws(
    () => platformOperationOutput("s3", "list", {
      stores: [{ id: "store-1", name: "assets", backend: "local" }],
    }),
    /invalid S3 store list/,
  );
  assert.throws(
    () => platformOperationOutput("analytics", "query", { points: [{ count: 1 }] }),
    /invalid analytics points/,
  );
  assert.throws(
    () => platformOperationOutput("s3", "presign", { method: "PUT", expiresAt: 1 }),
    /invalid presigned URL/,
  );
});
