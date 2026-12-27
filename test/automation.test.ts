import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Changes } from "../src/control/changes.ts";
import { execute, receiveInboundWebhook, receiveProviderWebhook, tick } from "../src/control/automation.ts";
import { Groups } from "../src/control/groups.ts";
import type { PlatformContext } from "../src/control/platform-contract.ts";
import { Store } from "../src/control/store.ts";

function fixture(): {
  directory: string;
  store: Store;
  context: PlatformContext;
} {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-automation-"));
  const store = new Store(directory);
  const project = store.createProject("Automation");
  const environment = store.createEnvironment(project.id, "Development");
  const changes = new Changes(store);
  return {
    directory,
    store,
    context: {
      store,
      agent: {} as PlatformContext["agent"],
      backups: {} as PlatformContext["backups"],
      changes,
      environmentId: environment.id,
      projectId: project.id,
      groupId: environment.id,
      owner: true,
    },
  };
}
async function run(
  context: PlatformContext,
  domain: string,
  action: string,
  input: Record<string, unknown> = {},
): Promise<Record<string, unknown> | Array<Record<string, unknown>>> {
  return (await execute(context, domain, action, input)) as
    | Record<string, unknown>
    | Array<Record<string, unknown>>;
}
function close(f: ReturnType<typeof fixture>): void {
  f.store.close();
  rmSync(f.directory, { recursive: true, force: true });
}

test("queue scopes delivery, leases messages, retries into a DLQ, and replays", async () => {
  const f = fixture();
  try {
    const queue = (await run(f.context, "queues", "create", {
      name: "jobs",
    })) as Record<string, unknown>;
    const sent = (await run(f.context, "queues", "send", {
      queueId: queue.id,
      body: { job: "sync" },
      idempotencyKey: "job-1",
    })) as Record<string, unknown>;
    assert.equal(
      (
        (await run(f.context, "queues", "send", {
          queueId: queue.id,
          body: { ignored: true },
          idempotencyKey: "job-1",
        })) as Record<string, unknown>
      ).replayed,
      true,
    );
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const delivered = (await run(f.context, "queues", "receive", {
        queueId: queue.id,
      })) as Array<Record<string, unknown>>;
      assert.equal(delivered.length, 1);
      const result = (await run(f.context, "queues", "nack", {
        queueId: queue.id,
        messageId: delivered[0]!.id,
        leaseToken: delivered[0]!.leaseToken,
        error: "retry",
      })) as Record<string, unknown>;
      if (attempt < 5)
        f.store.db
          .prepare(
            "UPDATE automation_messages SET available_at = ? WHERE id = ?",
          )
          .run(0, String(sent.id));
      else assert.equal(result.status, "dead");
    }
    assert.deepEqual(
      await run(f.context, "queues", "replay", { queueId: queue.id }),
      { replayed: 1 },
    );
    const delivered = (await run(f.context, "queues", "receive", {
      queueId: queue.id,
    })) as Array<Record<string, unknown>>;
    assert.equal(delivered[0]!.attempt, 1);
    await assert.rejects(
      () =>
        run(f.context, "queues", "ack", {
          queueId: queue.id,
          messageId: delivered[0]!.id,
          leaseToken: "late-consumer-token",
        }),
      /not leased/,
    );
    assert.equal(
      (
        (await run(f.context, "queues", "ack", {
          queueId: queue.id,
          messageId: delivered[0]!.id,
          leaseToken: delivered[0]!.leaseToken,
        })) as Record<string, unknown>
      ).status,
      "acked",
    );
  } finally {
    close(f);
  }
});

test("queue consumer policy limits concurrent leases and grows from backlog or oldest age", async () => {
  const f = fixture();
  try {
    const queue = (await run(f.context, "queues", "create", { name: "consumer-jobs" })) as Record<string, unknown>;
    assert.equal(typeof queue.id, "string");
    const queueId = queue.id as string;
    for (let index = 0; index < 5; index += 1) {
      await run(f.context, "queues", "send", { queueId, body: { index } });
    }
    const configured = (await run(f.context, "queues", "configureConsumer", {
      queueId, minConcurrency: 1, maxConcurrency: 4,
      targetBacklogPerConsumer: 2, maxOldestAgeSeconds: 60, cooldownSeconds: 5,
    })) as Record<string, unknown>;
    assert.equal(configured.enabled, true);
    f.store.db.prepare("UPDATE automation_queue_consumer_policies SET last_adjusted_at = 0 WHERE queue_id = ?").run(queueId);
    const backlog = (await run(f.context, "queues", "consumerStatus", { queueId })) as Record<string, unknown>;
    assert.equal(backlog.ready, 5);
    assert.equal(backlog.currentConcurrency, 2);
    const delivered = (await run(f.context, "queues", "receive", { queueId, limit: 10 })) as Array<Record<string, unknown>>;
    assert.equal(delivered.length, 2);
    f.store.db.prepare("UPDATE automation_messages SET created_at = ? WHERE queue_id = ? AND state = 'ready'").run(Date.now() - 61_000, queueId);
    f.store.db.prepare("UPDATE automation_queue_consumer_policies SET last_adjusted_at = 0 WHERE queue_id = ?").run(queueId);
    const aged = (await run(f.context, "queues", "consumerStatus", { queueId })) as Record<string, unknown>;
    assert.equal(aged.currentConcurrency, 3);
    await assert.rejects(
      () => run({ ...f.context, owner: false }, "queues", "configureConsumer", { queueId, minConcurrency: 1, maxConcurrency: 2, targetBacklogPerConsumer: 1, maxOldestAgeSeconds: 60 }),
      /owner session/,
    );
  } finally { close(f); }
});

test("explicit Groups count automation ownership atomically against maxResources", async () => {
  const f = fixture();
  try {
    const groups = new Groups(f.store);
    const group = groups.create(f.context.environmentId, {
      name: "limited",
      maxResources: 2,
    });
    const context = { ...f.context, groupId: group.id };
    const queue = (await run(context, "queues", "create", {
      name: "owned-queue",
    })) as Record<string, unknown>;
    await run(context, "cron", "create", {
      name: "owned-cron",
      queueId: queue.id,
      expression: "*/5 * * * *",
    });
    await assert.rejects(
      () =>
        run(context, "templates", "create", {
          name: "over-limit",
          payload: { resources: [], services: [], actions: [] },
        }),
      /quota/,
    );
    const members = f.store.db
      .prepare(
        "SELECT resource_kind FROM platform_group_members WHERE group_id = ? AND ownership = 'owned' ORDER BY resource_kind",
      )
      .all(group.id) as Array<{ resource_kind: string }>;
    assert.deepEqual(
      members.map((member) => member.resource_kind),
      ["cron", "queue"],
    );
    assert.equal(
      (
        (await run(context, "templates", "list")) as Array<
          Record<string, unknown>
        >
      ).length,
      0,
    );
  } finally {
    close(f);
  }
});

test("cron, actor and workflow states survive a fresh control store", async () => {
  const f = fixture();
  try {
    const queue = (await run(f.context, "queues", "create", {
      name: "clock",
    })) as Record<string, unknown>;
    const cron = (await run(f.context, "cron", "create", {
      name: "minute",
      queueId: queue.id,
      expression: "*/1 * * * *",
      body: { tick: true },
    })) as Record<string, unknown>;
    assert.equal(
      (
        (await run(f.context, "cron", "run", { cronId: cron.id })) as Record<
          string,
          unknown
        >
      ).status,
      "queued",
    );
    const actor = (await run(f.context, "actors", "call", {
      name: "counter",
      key: "a",
      state: { count: 1 },
    })) as Record<string, unknown>;
    await assert.rejects(
      () =>
        run(f.context, "actors", "call", {
          name: "counter",
          key: "a",
          revision: 0,
          state: {},
        }),
      /conflict/,
    );
    assert.equal(
      (
        (await run(f.context, "actors", "call", {
          name: "counter",
          key: "a",
          revision: actor.revision,
          state: { count: 2 },
        })) as Record<string, unknown>
      ).revision,
      2,
    );
    const workflow = (await run(f.context, "workflows", "start", {
      name: "import",
      input: { path: "a" },
      steps: [
        { kind: "queue", queueId: queue.id, body: { task: "import" } },
        { kind: "sleep", seconds: 1 },
        { kind: "complete" },
      ],
    })) as Record<string, unknown>;
    await tick(f.context);
    assert.equal(
      (
        (await run(f.context, "queues", "receive", {
          queueId: queue.id,
          limit: 10,
        })) as Array<Record<string, unknown>>
      ).some(
        (message) =>
          (message.body as Record<string, unknown>).task === "import",
      ),
      true,
    );
    await tick(f.context);
    f.store.db
      .prepare("UPDATE automation_workflows SET wake_at = 0 WHERE id = ?")
      .run(String(workflow.id));
    await tick(f.context);
    assert.equal(
      (
        (await run(f.context, "workflows", "list")) as Array<
          Record<string, unknown>
        >
      )[0]!.status,
      "completed",
    );
  } finally {
    close(f);
  }
});

test("templates use the regular change planner and mail remains disabled without operator configuration", async () => {
  const f = fixture();
  try {
    const template = (await run(f.context, "templates", "create", {
      name: "empty",
      payload: { resources: [], services: [], actions: [] },
    })) as Record<string, unknown>;
    const plan = (await run(f.context, "templates", "plan", {
      templateId: template.id,
    })) as Record<string, unknown>;
    assert.equal(plan.status, "validated");
    const queue = (await run(f.context, "queues", "create", {
      name: "inbox",
    })) as Record<string, unknown>;
    const mailbox = (await run(f.context, "mail", "create", {
      name: "product",
      allowedFrom: ["noreply@example.test"],
      inboundToken: "inbound-token-which-is-not-stored",
    })) as Record<string, unknown>;
    const first = (await run(f.context, "mail", "send", {
      mailboxId: mailbox.id,
      from: "noreply@example.test",
      to: "user@example.test",
      body: { message: "hello" },
      idempotencyKey: "message-1",
    })) as Record<string, unknown>;
    assert.equal(first.state, "disabled");
    assert.equal(
      (
        (await run(f.context, "mail", "send", {
          mailboxId: mailbox.id,
          from: "noreply@example.test",
          to: "user@example.test",
          body: {},
          idempotencyKey: "message-1",
        })) as Record<string, unknown>
      ).id,
      first.id,
    );
    await run(f.context, "mail", "inbound", {
      mailboxId: mailbox.id,
      token: "inbound-token-which-is-not-stored",
      queueId: queue.id,
      from: "user@example.test",
      body: { message: "reply" },
    });
    await assert.rejects(
      () =>
        run(f.context, "mail", "inbound", {
          mailboxId: mailbox.id,
          token: "wrong-token",
          body: {},
        }),
      /invalid/,
    );
    assert.equal(
      (
        (await run(f.context, "queues", "receive", {
          queueId: queue.id,
        })) as Array<Record<string, unknown>>
      ).length,
      1,
    );
  } finally {
    close(f);
  }
});

test("a template keeps protected Environment approval in the normal change flow", async () => {
  const f = fixture();
  try {
    const production = f.store.createEnvironment(
      f.context.projectId,
      "Production",
    );
    const protectedContext = {
      ...f.context,
      environmentId: production.id,
      groupId: production.id,
    };
    const template = (await run(protectedContext, "templates", "create", {
      name: "protected-empty",
      payload: { resources: [], services: [], actions: [] },
    })) as Record<string, unknown>;
    const plan = (await run(protectedContext, "templates", "plan", {
      templateId: template.id,
    })) as Record<string, unknown>;
    assert.equal(plan.status, "awaiting_approval");
  } finally {
    close(f);
  }
});

test("a configured provider records provider acceptance and a backup regenerates ingress access", async () => {
  const priorUrl = process.env.KNOTPLANE_MAIL_PROVIDER_URL;
  const priorToken = process.env.KNOTPLANE_MAIL_PROVIDER_TOKEN;
  const priorFetch = globalThis.fetch;
  process.env.KNOTPLANE_MAIL_PROVIDER_URL = "https://mail.example.test/send";
  process.env.KNOTPLANE_MAIL_PROVIDER_TOKEN = "operator-token";
  let calls = 0;
  globalThis.fetch = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    calls += 1;
    assert.equal(String(url), "https://mail.example.test/send");
    assert.equal(init?.redirect, "error");
    assert.equal(
      (init?.headers as Record<string, string>).authorization,
      "Bearer operator-token",
    );
    return new Response("{}", { status: 202 });
  }) as typeof fetch;
  const f = fixture();
  try {
    const mailbox = (await run(f.context, "mail", "create", {
      name: "notify",
      allowedFrom: ["noreply@example.test"],
      inboundToken: "old-inbound-token",
    })) as Record<string, unknown>;
    const accepted = (await run(f.context, "mail", "send", {
      mailboxId: mailbox.id,
      from: "noreply@example.test",
      to: "user@example.test",
      body: { message: "send" },
    })) as Record<string, unknown>;
    assert.equal(accepted.state, "accepted");
    await tick(f.context);
    assert.equal(calls, 1);
    assert.equal(
      (
        (await run(f.context, "mail", "list")) as Array<Record<string, unknown>>
      )[0]!.state,
      "accepted_by_provider",
    );
    const backup = (await run(f.context, "mail", "backup", {
      mailboxId: mailbox.id,
    })) as Record<string, unknown>;
    const restoredGroup = new Groups(f.store).create(f.context.environmentId, {
      name: "restored",
    });
    const restoredContext = { ...f.context, groupId: restoredGroup.id };
    const restored = (await run(restoredContext, "mail", "restore", {
      backup,
      inboundToken: "fresh-inbound-token",
    })) as Record<string, unknown>;
    await assert.rejects(
      () =>
        run(restoredContext, "mail", "inbound", {
          mailboxId: restored.id,
          token: "old-inbound-token",
        }),
      /invalid/,
    );
    assert.equal(
      (
        (await run(restoredContext, "mail", "inbound", {
          mailboxId: restored.id,
          token: "fresh-inbound-token",
        })) as Record<string, unknown>
      ).state,
      "received",
    );
  } finally {
    close(f);
    globalThis.fetch = priorFetch;
    if (priorUrl === undefined) delete process.env.KNOTPLANE_MAIL_PROVIDER_URL;
    else process.env.KNOTPLANE_MAIL_PROVIDER_URL = priorUrl;
    if (priorToken === undefined)
      delete process.env.KNOTPLANE_MAIL_PROVIDER_TOKEN;
    else process.env.KNOTPLANE_MAIL_PROVIDER_TOKEN = priorToken;
  }
});

test("mail claims one provider request, retries explicitly, and cancels an inactive Group", async () => {
  const priorUrl = process.env.KNOTPLANE_MAIL_PROVIDER_URL;
  const priorFetch = globalThis.fetch;
  process.env.KNOTPLANE_MAIL_PROVIDER_URL = "https://mail.example.test/send";
  let calls = 0;
  let releaseFirst: (() => void) | undefined;
  const firstResponse = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let failNext = false;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls += 1;
    assert.equal((init?.headers as Record<string, string>)["idempotency-key"]?.length, 36);
    if (calls === 1) await firstResponse;
    return new Response("{}", { status: failNext ? 503 : 202 });
  }) as typeof fetch;
  const f = fixture();
  try {
    const mailbox = (await run(f.context, "mail", "create", {
      name: "outbound",
      allowedFrom: ["noreply@example.test"],
      inboundToken: "inbound-token-for-outbound-test",
    })) as Record<string, unknown>;
    const first = (await run(f.context, "mail", "send", {
      mailboxId: mailbox.id,
      from: "noreply@example.test",
      to: "receiver@example.test",
      body: { message: "once" },
    })) as Record<string, unknown>;
    const firstTick = tick(f.context);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const overlappingTick = tick(f.context);
    assert.equal(calls, 1, "an overlapping tick cannot send the same mail twice");
    releaseFirst?.();
    await Promise.all([firstTick, overlappingTick]);
    assert.equal(
      ((await run(f.context, "mail", "list")) as Array<Record<string, unknown>>)
        .find((item) => item.id === first.id)?.state,
      "accepted_by_provider",
    );

    failNext = true;
    const retryable = (await run(f.context, "mail", "send", {
      mailboxId: mailbox.id,
      from: "noreply@example.test",
      to: "receiver@example.test",
      body: { message: "retry" },
    })) as Record<string, unknown>;
    await tick(f.context);
    assert.equal(
      ((await run(f.context, "mail", "list")) as Array<Record<string, unknown>>)
        .find((item) => item.id === retryable.id)?.state,
      "failed",
    );
    failNext = false;
    await run(f.context, "mail", "retry", { mailId: retryable.id });
    await tick(f.context);
    assert.equal(calls, 3, "retry creates one additional provider request");

    const group = new Groups(f.store).create(f.context.environmentId, {
      name: "short-lived",
    });
    const groupContext = { ...f.context, groupId: group.id };
    const groupedMailbox = (await run(groupContext, "mail", "create", {
      name: "grouped",
      allowedFrom: ["noreply@example.test"],
      inboundToken: "inbound-token-for-group-test",
    })) as Record<string, unknown>;
    const groupedMail = (await run(groupContext, "mail", "send", {
      mailboxId: groupedMailbox.id,
      from: "noreply@example.test",
      to: "receiver@example.test",
      body: { message: "cancel" },
    })) as Record<string, unknown>;
    new Groups(f.store).delete(group.id);
    await tick(f.context);
    assert.equal(calls, 3, "an inactive Group cannot start a provider request");
    const state = f.store.db
      .prepare("SELECT state, error FROM automation_mail WHERE id = ?")
      .get(String(groupedMail.id)) as { state: string; error: string };
    assert.equal(state.state, "cancelled");
    assert.equal(state.error, "Mailbox Group is unavailable");
  } finally {
    close(f);
    globalThis.fetch = priorFetch;
    if (priorUrl === undefined) delete process.env.KNOTPLANE_MAIL_PROVIDER_URL;
    else process.env.KNOTPLANE_MAIL_PROVIDER_URL = priorUrl;
  }
});

test("cron supports a timezone-aware five-field schedule and emits one durable slot", async () => {
  const f = fixture();
  try {
    const queue = (await run(f.context, "queues", "create", { name: "calendar" })) as Record<string, unknown>;
    const cron = (await run(f.context, "cron", "create", {
      name: "every-minute",
      queueId: queue.id,
      expression: "* * * * *",
      timezone: "Asia/Tokyo",
      body: { source: "calendar" },
    })) as Record<string, unknown>;
    assert.equal(cron.timezone, "Asia/Tokyo");
    await tick(f.context);
    await tick(f.context);
    const received = (await run(f.context, "queues", "receive", { queueId: queue.id, limit: 10 })) as Array<Record<string, unknown>>;
    assert.equal(received.filter((message) => (message.body as Record<string, unknown>).source === "calendar").length, 1);
    await assert.rejects(
      () => run(f.context, "cron", "create", { name: "invalid-zone", queueId: queue.id, expression: "* * * * *", timezone: "Mars/Olympus" }),
      /timezone/,
    );
  } finally {
    close(f);
  }
});

test("actor alarms lease due work and workflow events survive durable state changes", async () => {
  const f = fixture();
  try {
    const actor = (await run(f.context, "actors", "call", {
      name: "reminder", key: "guild-1", state: { reminders: 1 },
    })) as Record<string, unknown>;
    const alarm = (await run(f.context, "actors", "scheduleAlarm", {
      actorId: actor.id, delaySeconds: 1, payload: { kind: "reminder" }, idempotencyKey: "reminder-1",
    })) as Record<string, unknown>;
    assert.equal(
      ((await run(f.context, "actors", "scheduleAlarm", {
        actorId: actor.id, delaySeconds: 1, payload: {}, idempotencyKey: "reminder-1",
      })) as Record<string, unknown>).id,
      alarm.id,
    );
    f.store.db.prepare("UPDATE automation_actor_alarms SET due_at = 0 WHERE id = ?").run(String(alarm.id));
    const due = (await run(f.context, "actors", "receiveAlarms", { actorId: actor.id })) as Array<Record<string, unknown>>;
    assert.equal(due.length, 1);
    assert.deepEqual(due[0]!.payload, { kind: "reminder" });
    assert.equal(
      ((await run(f.context, "actors", "ackAlarm", {
        actorId: actor.id, alarmId: due[0]!.id, leaseToken: due[0]!.leaseToken,
      })) as Record<string, unknown>).state,
      "acked",
    );

    const workflow = (await run(f.context, "workflows", "start", {
      name: "events", steps: [{ kind: "complete" }],
    })) as Record<string, unknown>;
    await tick(f.context);
    const events = (await run(f.context, "workflows", "events", { workflowId: workflow.id })) as Array<Record<string, unknown>>;
    assert.deepEqual(events.map((event) => event.kind), ["started", "completed"]);
  } finally {
    close(f);
  }
});

test("signed provider delivery events suppress bounced recipients without exposing their address", async () => {
  const previous = process.env.KNOTPLANE_MAIL_EVENT_SIGNING_KEY;
  const previousProvider = process.env.KNOTPLANE_MAIL_PROVIDER_URL;
  process.env.KNOTPLANE_MAIL_EVENT_SIGNING_KEY = "event-signing-key-that-is-longer-than-thirty-two-characters";
  process.env.KNOTPLANE_MAIL_PROVIDER_URL = "https://mail.example.test/send";
  const f = fixture();
  try {
    const mailbox = (await run(f.context, "mail", "create", {
      name: "events", allowedFrom: ["noreply@example.test"], inboundToken: "inbound-events-token",
    })) as Record<string, unknown>;
    const mail = (await run(f.context, "mail", "send", {
      mailboxId: mailbox.id, from: "noreply@example.test", to: "recipient@example.test", body: {},
    })) as Record<string, unknown>;
    const eventId = "provider-event-1";
    const kind = "bounced";
    const signature = createHmac("sha256", process.env.KNOTPLANE_MAIL_EVENT_SIGNING_KEY)
      .update(`${eventId}.${mail.id}.${kind}`).digest("hex");
    const event = (await run(f.context, "mail", "providerEvent", {
      mailId: mail.id, eventId, kind, signature,
    })) as Record<string, unknown>;
    assert.deepEqual(event, { id: mail.id, state: "bounced", event: "bounced", suppressed: true });
    assert.equal(
      ((await run(f.context, "mail", "providerEvent", { mailId: mail.id, eventId, kind, signature })) as Record<string, unknown>).replayed,
      true,
    );
    await assert.rejects(
      () => run(f.context, "mail", "send", {
        mailboxId: mailbox.id, from: "noreply@example.test", to: "recipient@example.test", body: {},
      }),
      /suppressed/,
    );
    assert.equal(
      ((await run(f.context, "mail", "unsuppress", { recipient: "recipient@example.test" })) as Record<string, unknown>).removed,
      true,
    );
  } finally {
    close(f);
    if (previous === undefined) delete process.env.KNOTPLANE_MAIL_EVENT_SIGNING_KEY;
    else process.env.KNOTPLANE_MAIL_EVENT_SIGNING_KEY = previous;
    if (previousProvider === undefined) delete process.env.KNOTPLANE_MAIL_PROVIDER_URL;
    else process.env.KNOTPLANE_MAIL_PROVIDER_URL = previousProvider;
  }
});

test("public signed mail webhooks resolve their own scope and never trust unsigned payloads", async () => {
  const previousEvent = process.env.KNOTPLANE_MAIL_EVENT_SIGNING_KEY;
  const previousProvider = process.env.KNOTPLANE_MAIL_PROVIDER_URL;
  const previousDelivery = process.env.KNOTPLANE_MAIL_PROVIDER_WEBHOOK_SIGNING_KEY;
  const previousInbound = process.env.KNOTPLANE_MAIL_INBOUND_SIGNING_KEY;
  process.env.KNOTPLANE_MAIL_EVENT_SIGNING_KEY = "event-signing-key-that-is-longer-than-thirty-two-characters";
  process.env.KNOTPLANE_MAIL_PROVIDER_URL = "https://mail.example.test/send";
  process.env.KNOTPLANE_MAIL_PROVIDER_WEBHOOK_SIGNING_KEY = "provider-webhook-key-that-is-longer-than-thirty-two";
  process.env.KNOTPLANE_MAIL_INBOUND_SIGNING_KEY = "inbound-webhook-key-that-is-longer-than-thirty-two-";
  const f = fixture();
  try {
    const queue = (await run(f.context, "queues", "create", { name: "incoming" })) as Record<string, unknown>;
    const mailbox = (await run(f.context, "mail", "create", {
      name: "public-events", allowedFrom: ["noreply@example.test"], inboundToken: "inbound-public-events-token",
    })) as Record<string, unknown>;
    const mail = (await run(f.context, "mail", "send", {
      mailboxId: mailbox.id, from: "noreply@example.test", to: "recipient@example.test", body: {},
    })) as Record<string, unknown>;
    const deliveryBody = JSON.stringify({ mailId: mail.id, eventId: "public-event-1", kind: "delivered" });
    const deliverySignature = createHmac("sha256", process.env.KNOTPLANE_MAIL_PROVIDER_WEBHOOK_SIGNING_KEY)
      .update(deliveryBody).digest("hex");
    assert.deepEqual(receiveProviderWebhook(f.store, deliveryBody, deliverySignature), {
      id: mail.id, state: "delivered", event: "delivered", suppressed: false,
    });
    assert.throws(
      () => receiveProviderWebhook(f.store, deliveryBody, "0".repeat(64)),
      /signature/,
    );
    const inboundBody = JSON.stringify({
      mailboxId: mailbox.id, eventId: "inbound-event-1", from: "sender@example.test", to: "noreply@example.test", subject: "hello", body: { text: "safe" }, queueId: queue.id,
    });
    const inboundSignature = createHmac("sha256", process.env.KNOTPLANE_MAIL_INBOUND_SIGNING_KEY)
      .update(inboundBody).digest("hex");
    const inbound = receiveInboundWebhook(f.store, inboundBody, inboundSignature);
    assert.equal(inbound.state, "received");
    assert.equal(receiveInboundWebhook(f.store, inboundBody, inboundSignature).replayed, true);
    const received = (await run(f.context, "queues", "receive", { queueId: queue.id })) as Array<Record<string, unknown>>;
    assert.equal((received[0]!.body as Record<string, unknown>).mailId, inbound.id);
  } finally {
    close(f);
    const restore: Array<[string, string | undefined]> = [
      ["KNOTPLANE_MAIL_EVENT_SIGNING_KEY", previousEvent],
      ["KNOTPLANE_MAIL_PROVIDER_URL", previousProvider],
      ["KNOTPLANE_MAIL_PROVIDER_WEBHOOK_SIGNING_KEY", previousDelivery],
      ["KNOTPLANE_MAIL_INBOUND_SIGNING_KEY", previousInbound],
    ];
    for (const [key, value] of restore) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
