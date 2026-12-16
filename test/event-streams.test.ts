import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Groups } from "../src/control/groups.ts";
import {
  execute,
  install,
  removeGroup,
  tick,
} from "../src/control/event-streams.ts";
import {
  execute as dataExecute,
  install as installData,
} from "../src/control/data-plane.ts";
import { Store } from "../src/control/store.ts";
import type {
  PlatformContext,
  PlatformDeps,
} from "../src/control/platform-contract.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-event-streams-"));
  const store = new Store(directory);
  const project = store.createProject("Events");
  const environment = store.createEnvironment(project.id, "development");
  const groups = new Groups(store);
  const group = groups.create(environment.id, { name: "events" });
  const other = groups.create(environment.id, { name: "other" });
  install(store);
  installData(store);
  const context = {
    store,
    agent: {},
    backups: {},
    changes: {},
    environmentId: environment.id,
    projectId: project.id,
    groupId: group.id,
    owner: true,
  } as unknown as PlatformContext;
  return { directory, store, context, other };
}
async function call(
  ctx: PlatformContext,
  domain: "streams" | "pipelines" | "analytics",
  action: string,
  input: Record<string, unknown>,
) {
  return execute(ctx, domain, action, input);
}

test("streams retain independent subscriber offsets, replay, schema dead letters, and expiry", async () => {
  const { directory, store, context, other } = fixture();
  try {
    const stream = await call(context, "streams", "create", {
      name: "orders",
      retentionMs: 60_000,
      schema: {
        id: { type: "string", required: true },
        total: { type: "number", required: true },
      },
    }) as { id: string };
    const first = await call(context, "streams", "publish", {
      streamId: stream.id,
      sourceId: "order-1",
      body: { id: "1", total: 20 },
    }) as { sequence: number };
    const replay = await call(context, "streams", "publish", {
      streamId: stream.id,
      sourceId: "order-1",
      body: { id: "1", total: 20 },
    }) as { idempotencyReplay: boolean };
    assert.equal(replay.idempotencyReplay, true);
    const invalid = await call(context, "streams", "publish", {
      streamId: stream.id,
      body: { id: "bad" },
    }) as { accepted: boolean; deadLetterId: string };
    assert.equal(invalid.accepted, false);
    assert.ok(invalid.deadLetterId);
    const a = await call(context, "streams", "subscribe", {
      streamId: stream.id,
      name: "worker-a",
    }) as { id: string };
    const b = await call(context, "streams", "subscribe", {
      streamId: stream.id,
      name: "worker-b",
    }) as { id: string };
    assert.equal(
      (await call(context, "streams", "consume", {
        streamId: stream.id,
        subscriberId: a.id,
      }) as { events: unknown[] }).events.length,
      1,
    );
    await call(context, "streams", "ack", {
      streamId: stream.id,
      subscriberId: a.id,
      sequence: first.sequence,
    });
    assert.equal(
      (await call(context, "streams", "consume", {
        streamId: stream.id,
        subscriberId: a.id,
      }) as { events: unknown[] }).events.length,
      0,
    );
    assert.equal(
      (await call(context, "streams", "consume", {
        streamId: stream.id,
        subscriberId: b.id,
      }) as { events: unknown[] }).events.length,
      1,
    );
    await call(context, "streams", "replay", {
      streamId: stream.id,
      subscriberId: a.id,
      fromSequence: first.sequence,
    });
    assert.equal(
      (await call(context, "streams", "consume", {
        streamId: stream.id,
        subscriberId: a.id,
      }) as { events: unknown[] }).events.length,
      1,
    );
    assert.equal(
      (await call(context, "streams", "deadLetters", {
        streamId: stream.id,
      }) as { deadLetters: unknown[] }).deadLetters.length,
      1,
    );
    await assert.rejects(
      () =>
        call({ ...context, groupId: other.id }, "streams", "get", {
          streamId: stream.id,
        }),
      /unavailable/,
    );
    store.db.prepare(
      "UPDATE platform_event_events SET expires_at=? WHERE stream_id=?",
    ).run(Date.now() - 1, stream.id);
    await tick({ store } as PlatformDeps);
    assert.equal(
      store.db.prepare("SELECT 1 FROM platform_event_events WHERE stream_id=?")
        .get(stream.id),
      undefined,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("pipelines validate and transform events into scoped data resources without duplicate analytics", async () => {
  const { directory, store, context } = fixture();
  try {
    const document = await dataExecute(context, "documents", "create", {
      name: "event-output",
    }) as { id: string };
    const bucket = await dataExecute(context, "buckets", "create", {
      name: "event-files",
    }) as { id: string };
    const stream = await call(context, "streams", "create", {
      name: "metrics",
      schema: {
        id: { type: "string", required: true },
        amount: { type: "number", required: true },
      },
    }) as { id: string };
    const documentPipeline = await call(context, "pipelines", "create", {
      name: "to-documents",
      streamId: stream.id,
      transform: { rename: { amount: "total" }, select: ["id", "amount"] },
      sink: { domain: "documents", resourceId: document.id },
    }) as { id: string };
    const bucketPipeline = await call(context, "pipelines", "create", {
      name: "to-bucket",
      streamId: stream.id,
      sink: { domain: "buckets", resourceId: bucket.id },
    }) as { id: string };
    await call(context, "streams", "publish", {
      streamId: stream.id,
      sourceId: "evt-1",
      body: { id: "evt-1", amount: 7 },
    });
    const documentRun = await call(context, "pipelines", "run", {
      pipelineId: documentPipeline.id,
    }) as { delivered: number };
    assert.equal(
      documentRun.delivered,
      1,
      JSON.stringify(
        await call(context, "streams", "deadLetters", { streamId: stream.id }),
      ),
    );
    const bucketRun = await call(context, "pipelines", "run", {
      pipelineId: bucketPipeline.id,
    }) as { delivered: number };
    assert.equal(
      bucketRun.delivered,
      1,
      JSON.stringify(
        await call(context, "streams", "deadLetters", { streamId: stream.id }),
      ),
    );
    assert.deepEqual(
      (await dataExecute(context, "documents", "get", {
        resourceId: document.id,
        key: `${documentPipeline.id}:${
          (await call(context, "streams", "consume", {
            streamId: stream.id,
            subscriberId: (await call(context, "streams", "subscribe", {
              streamId: stream.id,
              name: "verify",
            }) as { id: string }).id,
          }) as { events: Array<{ id: string }> }).events[0]!.id
        }`,
      }) as { value: unknown }).value,
      { id: "evt-1", total: 7 },
    );
    assert.equal(
      (await call(context, "pipelines", "run", {
        pipelineId: documentPipeline.id,
      }) as { delivered: number }).delivered,
      0,
    );
    const points = (await call(context, "analytics", "query", {
      pipelineId: documentPipeline.id,
      from: Date.now() - 60_000,
      to: Date.now(),
      limit: 10,
    }) as { points: Array<{ count: number }> }).points;
    assert.equal(points.reduce((sum, point) => sum + point.count, 0), 1);
    removeGroup(store, context.groupId);
    assert.equal(
      store.db.prepare("SELECT 1 FROM platform_event_streams WHERE id=?").get(
        stream.id,
      ),
      undefined,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
