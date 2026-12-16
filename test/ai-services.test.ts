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
  setAiTransportForTests,
} from "../src/control/ai-services.ts";
import { Store } from "../src/control/store.ts";
import type { PlatformContext } from "../src/control/platform-contract.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-ai-services-"));
  const store = new Store(directory);
  const project = store.createProject("AI test");
  const environment = store.createEnvironment(project.id, "development");
  const groups = new Groups(store);
  const group = groups.create(environment.id, { name: "ai" });
  const other = groups.create(environment.id, { name: "other" });
  install(store);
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

async function ai(
  context: PlatformContext,
  action: string,
  input: Record<string, unknown>,
) {
  return execute(context, "ai-gateway", action, input);
}
async function vectors(
  context: PlatformContext,
  action: string,
  input: Record<string, unknown>,
) {
  return execute(context, "vectors", action, input);
}

test("AI gateway encrypts credentials, reserves budget atomically, retries safely, and can switch models", async () => {
  const { directory, store, context } = fixture();
  let calls = 0;
  setAiTransportForTests(async ({ model }) => {
    calls++;
    if (calls === 1) throw new Error("temporary outage");
    return {
      output: { model, message: "ok" },
      inputTokens: 3,
      outputTokens: 4,
      costMicroUsd: 500,
    };
  });
  try {
    const binding = await ai(context, "configure", {
      name: "assistant",
      provider: "openai-compatible",
      endpoint: "https://api.openai.com/v1",
      credential: "test-credential-secret",
      model: "gpt-test",
      region: "us-east-1",
      maxRetries: 1,
      maxRequestsPerMinute: 10,
      budgetMicroUsd: 2_000,
      inputMicroUsdPerToken: 1,
      outputMicroUsdPerToken: 1,
    }) as { id: string; model: string };
    const stored = store.db.prepare(
      "SELECT credential_secret FROM platform_ai_bindings WHERE id=?",
    ).get(binding.id) as { credential_secret: string };
    assert.equal(
      stored.credential_secret.includes("test-credential-secret"),
      false,
    );
    const first = await ai(context, "invoke", {
      bindingId: binding.id,
      input: { prompt: "hello" },
      maxOutputTokens: 5,
      idempotencyKey: "once",
    }) as { output: { model: string }; idempotencyReplay: boolean };
    assert.equal(first.output.model, "gpt-test");
    assert.equal(first.idempotencyReplay, false);
    assert.equal(calls, 2);
    await assert.rejects(
      () =>
        ai(context, "invoke", {
          bindingId: binding.id,
          input: { prompt: "different" },
          maxOutputTokens: 5,
          idempotencyKey: "once",
        }),
      /different input/,
    );
    await assert.rejects(
      () =>
        ai(context, "invoke", {
          bindingId: binding.id,
          input: { prompt: "hello" },
          maxOutputTokens: 5,
          idempotencyKey: "once",
        }),
      /storeResponses/,
    );
    assert.equal(calls, 2);
    await ai(context, "setModel", { bindingId: binding.id, model: "gpt-next" });
    const usage = await ai(context, "usage", { bindingId: binding.id }) as {
      actualMicroUsd: number;
      attempts: number;
      chargedMicroUsd: number;
    };
    assert.equal(usage.actualMicroUsd, 500);
    assert.equal(usage.attempts, 2);
    assert.ok(
      usage.chargedMicroUsd > 500,
      "the failed provider attempt remains charged",
    );
    await assert.rejects(
      () =>
        ai(context, "invoke", {
          bindingId: binding.id,
          input: "beyond budget",
          maxOutputTokens: 1_600,
        }),
      /budget/,
    );
    await assert.rejects(
      () =>
        ai(context, "configure", {
          name: "bad",
          provider: "openai-compatible",
          endpoint: "https://evil.example.test",
          credential: "test-credential-secret",
          model: "gpt-test",
          region: "us-east-1",
        }),
      /allowlisted/,
    );
  } finally {
    setAiTransportForTests(null);
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("AI idempotency replays encrypted responses and blocks concurrent duplicate provider calls", async () => {
  const { directory, store, context } = fixture();
  let calls = 0;
  let release: (() => void) | undefined;
  setAiTransportForTests(async () => {
    calls++;
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { output: { safe: true }, costMicroUsd: 100 };
  });
  try {
    const binding = await ai(context, "configure", {
      name: "replay",
      provider: "openai-compatible",
      endpoint: "https://api.openai.com/v1",
      credential: "test-credential-secret",
      model: "gpt-test",
      region: "us-east-1",
      storeResponses: true,
      inputMicroUsdPerToken: 1,
      outputMicroUsdPerToken: 1,
    }) as { id: string };
    const first = ai(context, "invoke", {
      bindingId: binding.id,
      input: "hello",
      idempotencyKey: "stable",
    });
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(
      () =>
        ai(context, "invoke", {
          bindingId: binding.id,
          input: "hello",
          idempotencyKey: "stable",
        }),
      /in progress/,
    );
    release!();
    assert.equal(
      (await first as { idempotencyReplay: boolean }).idempotencyReplay,
      false,
    );
    const replay = await ai(context, "invoke", {
      bindingId: binding.id,
      input: "hello",
      idempotencyKey: "stable",
    }) as { idempotencyReplay: boolean; output: { safe: boolean } };
    assert.equal(replay.idempotencyReplay, true);
    assert.equal(replay.output.safe, true);
    assert.equal(calls, 1);
  } finally {
    setAiTransportForTests(null);
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("AI timeout and retry attempts are durable, charged, and share one provider idempotency key", async () => {
  const { directory, store, context } = fixture();
  const keys: string[] = [];
  setAiTransportForTests(async ({ idempotencyKey, signal }) => {
    keys.push(idempotencyKey);
    if (keys.length === 1) {
      return await new Promise((_, reject) =>
        signal.addEventListener(
          "abort",
          () =>
            reject(Object.assign(new Error("timeout"), { name: "AbortError" })),
        )
      );
    }
    return { output: { ok: true }, costMicroUsd: 25 };
  });
  try {
    const binding = await ai(context, "configure", {
      name: "timeouts",
      provider: "openai-compatible",
      endpoint: "https://api.openai.com/v1",
      credential: "test-credential-secret",
      model: "gpt-test",
      region: "us-east-1",
      timeoutMs: 100,
      maxRetries: 1,
      budgetMicroUsd: 500,
      inputMicroUsdPerToken: 1,
      outputMicroUsdPerToken: 1,
    }) as { id: string };
    await ai(context, "invoke", {
      bindingId: binding.id,
      input: "wait",
      maxOutputTokens: 10,
    });
    assert.equal(keys.length, 2);
    assert.equal(keys[0], keys[1], "provider sees one stable key across retry");
    const attempts = store.db.prepare(
      "SELECT state,reserved_micro_usd,actual_micro_usd FROM platform_ai_attempts ORDER BY attempt_number",
    ).all() as Array<
      {
        state: string;
        reserved_micro_usd: number;
        actual_micro_usd: number | null;
      }
    >;
    assert.deepEqual(attempts.map((entry) => entry.state), [
      "unknown",
      "settled",
    ]);
    assert.equal(attempts[0]!.actual_micro_usd, null);
    const usage = await ai(context, "usage", { bindingId: binding.id }) as {
      chargedMicroUsd: number;
      actualMicroUsd: number;
    };
    assert.ok(
      usage.chargedMicroUsd >=
        attempts[0]!.reserved_micro_usd + attempts[1]!.reserved_micro_usd,
    );
    assert.equal(
      usage.actualMicroUsd,
      25,
      "reported provider cost is not clipped",
    );
  } finally {
    setAiTransportForTests(null);
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("AI rate reservation rejects a second concurrent provider call before it starts", async () => {
  const { directory, store, context } = fixture();
  let release: (() => void) | undefined;
  let calls = 0;
  setAiTransportForTests(async () => {
    calls++;
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { output: { ok: true }, costMicroUsd: 1 };
  });
  try {
    const binding = await ai(context, "configure", {
      name: "rate",
      provider: "openai-compatible",
      endpoint: "https://api.openai.com/v1",
      credential: "test-credential-secret",
      model: "gpt-test",
      region: "us-east-1",
      maxRequestsPerMinute: 1,
      inputMicroUsdPerToken: 1,
      outputMicroUsdPerToken: 1,
    }) as { id: string };
    const first = ai(context, "invoke", {
      bindingId: binding.id,
      input: "first",
      maxOutputTokens: 1,
    });
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(
      () =>
        ai(context, "invoke", {
          bindingId: binding.id,
          input: "second",
          maxOutputTokens: 1,
        }),
      /rate limit/,
    );
    assert.equal(calls, 1);
    release!();
    await first;
  } finally {
    setAiTransportForTests(null);
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Vector indexes isolate groups and environments and apply namespace metadata filters", async () => {
  const { directory, store, context, other } = fixture();
  try {
    const index = await vectors(context, "create", {
      name: "knowledge",
      dimension: 3,
      maxVectors: 3,
      maxBytes: 1_024,
    }) as { id: string };
    await vectors(context, "upsert", {
      indexId: index.id,
      namespace: "docs",
      vectors: [
        {
          key: "one",
          values: [1, 0, 0],
          metadata: { kind: "guide", published: true },
        },
        {
          key: "two",
          values: [0.8, 0.2, 0],
          metadata: { kind: "note", published: true },
        },
        {
          key: "three",
          values: [0, 1, 0],
          metadata: { kind: "guide", published: false },
        },
      ],
    });
    const result = await vectors(context, "query", {
      indexId: index.id,
      namespace: "docs",
      values: [1, 0, 0],
      filter: { kind: "guide", published: true },
    }) as { matches: Array<{ key: string; score: number }> };
    assert.deepEqual(result.matches.map((item) => item.key), ["one"]);
    assert.ok(result.matches[0]!.score > 0.99);
    await assert.rejects(
      () =>
        vectors({ ...context, groupId: other.id }, "query", {
          indexId: index.id,
          namespace: "docs",
          values: [1, 0, 0],
        }),
      /unavailable/,
    );
    await assert.rejects(
      () =>
        vectors(context, "upsert", {
          indexId: index.id,
          vectors: [{ key: "wrong", values: [1, 2] }],
        }),
      /dimension/,
    );
    assert.equal(
      (await vectors(context, "delete", {
        indexId: index.id,
        namespace: "docs",
        keys: ["one", "absent"],
      }) as { removed: number }).removed,
      1,
    );
    removeGroup(store, context.groupId);
    assert.equal(
      store.db.prepare("SELECT 1 FROM platform_vector_indexes WHERE id=?").get(
        index.id,
      ),
      undefined,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
