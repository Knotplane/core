import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Groups } from "../src/control/groups.ts";
import { createApp } from "../src/control/app.ts";
import {
  cleanupGroup,
  execute,
  handleSignedRequest,
  install,
  tick,
  writeLocalObject,
} from "../src/control/s3-storage.ts";
import { Store } from "../src/control/store.ts";
import type { PlatformContext } from "../src/control/platform-contract.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-s3-storage-"));
  const store = new Store(directory);
  const project = store.createProject("Object storage test");
  const environment = store.createEnvironment(project.id, "development");
  const groups = new Groups(store);
  const group = groups.create(environment.id, { name: "uploads" });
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
  return { directory, store, context, other, groups };
}

async function invoke(
  context: PlatformContext,
  action: string,
  input: Record<string, unknown>,
) {
  return execute(context, "s3", action, input);
}

function signedRequest(
  urlPath: string,
  method: string,
  body?: BodyInit,
  headers?: HeadersInit,
): Request {
  return new Request(`http://control.test${urlPath}`, {
    method,
    body,
    headers,
  });
}

test("local S3-compatible signed URLs transfer bytes, list objects, and retain object versions", async () => {
  const { directory, store, context } = fixture();
  try {
    const bucket = await invoke(context, "create", {
      name: "assets",
      quotaBytes: 1024,
      versioning: true,
    }) as { id: string; versioning: boolean };
    assert.equal(bucket.versioning, true);
    const put = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "put",
      key: "releases/v1.txt",
    }) as { urlPath: string; method: string };
    const uploaded = await handleSignedRequest(
      store,
      signedRequest(put.urlPath, put.method, "first", {
        "content-type": "text/plain",
      }),
      bucket.id,
      "releases/v1.txt",
    );
    assert.equal(uploaded.status, 201);
    const first = await uploaded.json() as { versionId: string; etag: string };

    const putNext = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "put",
      key: "releases/v1.txt",
    }) as { urlPath: string; method: string };
    assert.equal(
      (await handleSignedRequest(
        store,
        signedRequest(putNext.urlPath, putNext.method, "second", {
          "content-type": "text/plain",
        }),
        bucket.id,
        "releases/v1.txt",
      )).status,
      201,
    );
    const get = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "get",
      key: "releases/v1.txt",
    }) as { urlPath: string; method: string };
    const latest = await handleSignedRequest(
      store,
      signedRequest(get.urlPath, get.method),
      bucket.id,
      "releases/v1.txt",
    );
    assert.equal(latest.status, 200);
    assert.equal(await latest.text(), "second");
    assert.equal(latest.headers.get("content-type"), "text/plain");

    const historicalUrl = new URL(get.urlPath, "http://control.test");
    historicalUrl.searchParams.set("versionId", first.versionId);
    assert.equal(
      (await handleSignedRequest(
        store,
        signedRequest(historicalUrl.pathname + historicalUrl.search, "GET"),
        bucket.id,
        "releases/v1.txt",
      )).status,
      403,
      "a latest-object URL cannot be widened to a historical version",
    );
    const historicalSigned = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "get",
      key: "releases/v1.txt",
      versionId: first.versionId,
    }) as { urlPath: string; method: string };
    const historical = await handleSignedRequest(
      store,
      signedRequest(historicalSigned.urlPath, historicalSigned.method),
      bucket.id,
      "releases/v1.txt",
    );
    assert.equal(historical.status, 200);
    assert.equal(await historical.text(), "first");

    const list = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "list",
      prefix: "releases/",
    }) as { urlPath: string; method: string };
    const widenedList = new URL(list.urlPath, "http://control.test");
    widenedList.searchParams.set("prefix", "");
    assert.equal(
      (await handleSignedRequest(
        store,
        signedRequest(widenedList.pathname + widenedList.search, "GET"),
        bucket.id,
      )).status,
      403,
      "a list URL cannot expand its object prefix",
    );
    const listed = await handleSignedRequest(
      store,
      signedRequest(list.urlPath, list.method),
      bucket.id,
    );
    assert.equal(listed.status, 200);
    assert.deepEqual(
      (await listed.json() as { objects: Array<{ key: string }> }).objects.map((
        entry,
      ) => entry.key),
      ["releases/v1.txt"],
    );
    assert.equal(
      (await invoke(context, "versions", {
        storeId: bucket.id,
        key: "releases/v1.txt",
      }) as { versions: unknown[] }).versions.length,
      2,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("multipart uploads are signed per part and complete into one object", async () => {
  const { directory, store, context } = fixture();
  try {
    const bucket = await invoke(context, "create", {
      name: "multipart",
      quotaBytes: 1024,
    }) as { id: string };
    const begin = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "multipart-create",
      key: "exports/full.txt",
    }) as { urlPath: string; method: string };
    const started = await handleSignedRequest(
      store,
      signedRequest(begin.urlPath, begin.method, undefined, {
        "content-type": "text/plain",
      }),
      bucket.id,
      "exports/full.txt",
    );
    assert.equal(started.status, 201);
    const { uploadId } = await started.json() as { uploadId: string };
    for (const [partNumber, value] of [[1, "hello "], [2, "world"]] as const) {
      const signed = await invoke(context, "presign", {
        storeId: bucket.id,
        operation: "multipart-upload",
        key: "exports/full.txt",
        uploadId,
        partNumber,
      }) as { urlPath: string; method: string };
      assert.equal(
        (await handleSignedRequest(
          store,
          signedRequest(signed.urlPath, signed.method, value),
          bucket.id,
          "exports/full.txt",
        )).status,
        201,
      );
    }
    const complete = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "multipart-complete",
      key: "exports/full.txt",
      uploadId,
    }) as { urlPath: string; method: string };
    assert.equal(
      (await handleSignedRequest(
        store,
        signedRequest(complete.urlPath, complete.method),
        bucket.id,
        "exports/full.txt",
      )).status,
      201,
    );
    const get = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "get",
      key: "exports/full.txt",
    }) as { urlPath: string; method: string };
    const downloaded = await handleSignedRequest(
      store,
      signedRequest(get.urlPath, get.method),
      bucket.id,
      "exports/full.txt",
    );
    assert.equal(await downloaded.text(), "hello world");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the control app serves signed S3 uploads without a browser session", async () => {
  const { directory, store, context } = fixture();
  try {
    const bucket = await invoke(context, "create", { name: "http-assets" }) as {
      id: string;
    };
    const app = createApp({
      store,
      agent: { healthy: async () => true } as never,
      reconciler: { reconcileOne: async () => undefined } as never,
      resources: store.resources,
      resourceReconciler: { reconcileOne: async () => undefined } as never,
      publicDir: directory,
      sessionTtlMs: 60_000,
    });
    const put = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "put",
      key: "public/demo.txt",
    }) as { urlPath: string; method: string };
    const uploaded = await app.request(
      signedRequest(put.urlPath, put.method, "actual HTTP path"),
    );
    assert.equal(uploaded.status, 201, await uploaded.text());
    const get = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "get",
      key: "public/demo.txt",
    }) as { urlPath: string; method: string };
    const downloaded = await app.request(
      signedRequest(get.urlPath, get.method),
    );
    assert.equal(downloaded.status, 200);
    assert.equal(await downloaded.text(), "actual HTTP path");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("provider credentials remain encrypted and stores cannot cross Group scope", async () => {
  const { directory, store, context, other, groups } = fixture();
  try {
    const external = await invoke(context, "create", {
      name: "external",
      provider: {
        endpoint: "https://objects.example.test",
        bucket: "media-assets",
        prefix: "tenant/",
        region: "ap-northeast-1",
        accessKeyId: "TESTACCESSKEY",
        secretAccessKey: "test-secret-value",
      },
    }) as { id: string; provider?: { prefix: string; endpoint: string } };
    assert.equal(
      external.provider?.prefix.endsWith(`${context.groupId}/`),
      true,
    );
    assert.equal(external.provider?.endpoint, "https://objects.example.test");
    const signedList = await invoke(context, "presign", {
      storeId: external.id,
      operation: "list",
      prefix: "published/",
    }) as { url: string; method: string };
    const externalUrl = new URL(signedList.url);
    assert.equal(signedList.method, "GET");
    assert.equal(externalUrl.pathname, "/media-assets");
    assert.equal(
      externalUrl.searchParams.get("prefix"),
      `tenant/${context.groupId}/published/`,
    );
    assert.ok(externalUrl.searchParams.get("X-Amz-Signature"));
    const row = store.db.prepare(
      "SELECT provider_secret FROM platform_s3_stores WHERE id=?",
    ).get(external.id) as { provider_secret: string };
    assert.equal(row.provider_secret.includes("test-secret-value"), false);
    assert.equal(row.provider_secret.includes("objects.example.test"), false);
    const local = await invoke(context, "create", { name: "helper-local" }) as {
      id: string;
    };
    assert.throws(
      () =>
        writeLocalObject(store, {
          storeId: local.id,
          environmentId: context.environmentId,
          groupId: other.id,
          key: "private.txt",
          body: Buffer.from("nope"),
        }),
      /unavailable/,
      "an internal producer cannot select another Group's local store",
    );
    const foreign = { ...context, groupId: other.id };
    await assert.rejects(
      () => invoke(foreign, "listObjects", { storeId: external.id }),
      /unavailable/,
    );
    groups.issueShare(context.groupId, {
      targetGroupId: other.id,
      resourceKind: "s3-storage",
      resourceId: external.id,
      operations: ["s3.listObjects"],
      expiresAt: Date.now() + 60_000,
    });
    assert.deepEqual(
      (await invoke(foreign, "listObjects", { storeId: external.id }) as {
        objects: unknown[];
      }).objects,
      [],
    );
    cleanupGroup(store, context.groupId);
    assert.equal(
      store.db.prepare("SELECT 1 FROM platform_s3_stores WHERE id=?").get(
        external.id,
      ),
      undefined,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("external presigns use SigV4 byte ordering and preserve opaque provider IDs", async () => {
  const { directory, store, context } = fixture();
  try {
    const external = await invoke(context, "create", {
      name: "sigv4",
      provider: {
        endpoint: "https://objects.example.test",
        bucket: "media-assets",
        prefix: "tenant/",
        region: "us-east-1",
        accessKeyId: "TESTACCESSKEY",
        secretAccessKey: "test-secret-value",
      },
    }) as { id: string };
    const upload = await invoke(context, "presign", {
      storeId: external.id,
      operation: "multipart-upload",
      key: "releases/v1.txt",
      uploadId: "opaque/part+id==",
      partNumber: 1,
    }) as { url: string; method: string };
    const uploadUrl = new URL(upload.url);
    assert.equal(upload.method, "PUT");
    assert.equal(
      uploadUrl.pathname,
      `/media-assets/tenant/${context.groupId}/releases/v1.txt`,
    );
    assert.match(uploadUrl.search, /uploadId=opaque%2Fpart%2Bid%3D%3D/);
    assert.match(uploadUrl.search, /X-Amz-Credential=TESTACCESSKEY%2F/);
    const canonical = uploadUrl.search.slice(1).split("&").filter((part) =>
      !part.startsWith("X-Amz-Signature=")
    );
    assert.deepEqual(canonical, [...canonical].sort(), "query parameters must already be bytewise canonical");

    const historical = await invoke(context, "presign", {
      storeId: external.id,
      operation: "get",
      key: "releases/v1.txt",
      versionId: "provider/version+id==",
    }) as { url: string };
    assert.equal(
      new URL(historical.url).searchParams.get("versionId"),
      "provider/version+id==",
    );
    await assert.rejects(
      () => invoke(context, "presign", {
        storeId: external.id,
        operation: "multipart-complete",
        key: "releases/v1.txt",
        uploadId: "line\nbreak",
      }),
      /uploadId is invalid/,
    );
    await assert.rejects(
      () => invoke(context, "presign", {
        storeId: external.id,
        operation: "get",
        key: "releases/v1.txt",
        versionId: "line\nbreak",
      }),
      /versionId is invalid/,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("retained versions and staged multipart bytes are quota-accounted atomically", async () => {
  const { directory, store, context } = fixture();
  try {
    const bucket = await invoke(context, "create", {
      name: "quota",
      quotaBytes: 24,
      versioning: true,
    }) as { id: string; revision: number };
    const put = async (key: string, value: string) => {
      const signed = await invoke(context, "presign", {
        storeId: bucket.id,
        operation: "put",
        key,
      }) as { urlPath: string; method: string };
      return handleSignedRequest(
        store,
        signedRequest(signed.urlPath, signed.method, value),
        bucket.id,
        key,
      );
    };
    const first = await put("keep.txt", "1234");
    const firstVersion =
      (await first.json() as { versionId: string }).versionId;
    assert.equal((await put("keep.txt", "5678")).status, 201);
    assert.equal(
      (store.db.prepare("SELECT used_bytes FROM platform_s3_stores WHERE id=?")
        .get(bucket.id) as { used_bytes: number }).used_bytes,
      8,
    );
    await assert.rejects(
      () =>
        invoke(context, "update", {
          storeId: bucket.id,
          expectedRevision: bucket.revision,
          quotaBytes: 7,
        }),
      /quota cannot/,
    );
    assert.equal((await put("marker.txt", "mark")).status, 201);
    const markerDelete = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "delete",
      key: "marker.txt",
    }) as { urlPath: string; method: string };
    assert.equal(
      (await handleSignedRequest(
        store,
        signedRequest(markerDelete.urlPath, markerDelete.method),
        bucket.id,
        "marker.txt",
      )).status,
      204,
    );
    assert.equal(
      (store.db.prepare("SELECT used_bytes FROM platform_s3_stores WHERE id=?")
        .get(bucket.id) as { used_bytes: number }).used_bytes,
      12,
      "a delete marker is zero bytes and retains the prior version",
    );
    const markerGet = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "get",
      key: "marker.txt",
    }) as { urlPath: string; method: string };
    assert.equal(
      (await handleSignedRequest(
        store,
        signedRequest(markerGet.urlPath, markerGet.method),
        bucket.id,
        "marker.txt",
      )).status,
      404,
    );
    const fresh = await invoke(context, "get", { storeId: bucket.id }) as {
      revision: number;
    };
    await invoke(context, "update", {
      storeId: bucket.id,
      expectedRevision: fresh.revision,
      versioning: false,
    });
    assert.equal((await put("keep.txt", "abcd")).status, 201);
    assert.equal(
      (store.db.prepare("SELECT used_bytes FROM platform_s3_stores WHERE id=?")
        .get(bucket.id) as { used_bytes: number }).used_bytes,
      12,
      "disabling versioning does not erase retained versions",
    );
    const historical = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "get",
      key: "keep.txt",
      versionId: firstVersion,
    }) as { urlPath: string; method: string };
    assert.equal(
      await (await handleSignedRequest(
        store,
        signedRequest(historical.urlPath, historical.method),
        bucket.id,
        "keep.txt",
      )).text(),
      "1234",
    );

    const multipart = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "multipart-create",
      key: "parts.txt",
    }) as { urlPath: string; method: string };
    const started = await handleSignedRequest(
      store,
      signedRequest(multipart.urlPath, multipart.method),
      bucket.id,
      "parts.txt",
    );
    const { uploadId } = await started.json() as { uploadId: string };
    const uploadPart = async (value: string) => {
      const signed = await invoke(context, "presign", {
        storeId: bucket.id,
        operation: "multipart-upload",
        key: "parts.txt",
        uploadId,
        partNumber: 1,
      }) as { urlPath: string; method: string };
      return handleSignedRequest(
        store,
        signedRequest(signed.urlPath, signed.method, value),
        bucket.id,
        "parts.txt",
      );
    };
    assert.equal((await uploadPart("123456")).status, 201);
    assert.equal(
      (store.db.prepare("SELECT used_bytes FROM platform_s3_stores WHERE id=?")
        .get(bucket.id) as { used_bytes: number }).used_bytes,
      18,
    );
    assert.equal(
      (await uploadPart("12")).status,
      201,
      "part replacement releases the prior part atomically",
    );
    assert.equal(
      (store.db.prepare("SELECT used_bytes FROM platform_s3_stores WHERE id=?")
        .get(bucket.id) as { used_bytes: number }).used_bytes,
      14,
    );
    const complete = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "multipart-complete",
      key: "parts.txt",
      uploadId,
    }) as { urlPath: string; method: string };
    assert.equal(
      (await handleSignedRequest(
        store,
        signedRequest(complete.urlPath, complete.method),
        bucket.id,
        "parts.txt",
      )).status,
      201,
    );
    assert.equal(
      (store.db.prepare("SELECT used_bytes FROM platform_s3_stores WHERE id=?")
        .get(bucket.id) as { used_bytes: number }).used_bytes,
      14,
      "completion swaps staging bytes for the completed object",
    );
    store.db.prepare("UPDATE platform_s3_stores SET used_bytes=0 WHERE id=?")
      .run(bucket.id);
    install(store);
    assert.equal(
      (store.db.prepare("SELECT used_bytes FROM platform_s3_stores WHERE id=?")
        .get(bucket.id) as { used_bytes: number }).used_bytes,
      14,
      "startup reconciles older denormalized usage",
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("streamed signed writes reject undeclared or oversized bodies without persisting partial bytes", async () => {
  const { directory, store, context } = fixture();
  try {
    const bucket = await invoke(context, "create", {
      name: "stream-limit",
      quotaBytes: 4,
    }) as { id: string };
    const signed = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "put",
      key: "large.bin",
    }) as { urlPath: string; method: string };
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from("123"));
        controller.enqueue(Buffer.from("45"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request(`http://control.test${signed.urlPath}`, {
      method: signed.method,
      headers: { "content-length": "1" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const response = await handleSignedRequest(
      store,
      request,
      bucket.id,
      "large.bin",
    );
    assert.equal(response.status, 413);
    assert.equal(cancelled, true, "a body over the actual limit is cancelled");
    const noLengthResponse = await handleSignedRequest(
      store,
      new Request(`http://control.test${signed.urlPath}`, {
        method: signed.method,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Buffer.from("12345"));
            controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit),
      bucket.id,
      "large.bin",
    );
    assert.equal(noLengthResponse.status, 413);
    assert.equal(
      (store.db.prepare(
        "SELECT count(*) AS count FROM platform_s3_objects WHERE store_id=?",
      )
        .get(bucket.id) as { count: number }).count,
      0,
    );

    const begin = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "multipart-create",
      key: "expired.bin",
    }) as { urlPath: string; method: string };
    const { uploadId } = await (await handleSignedRequest(
      store,
      signedRequest(begin.urlPath, begin.method),
      bucket.id,
      "expired.bin",
    )).json() as { uploadId: string };
    const part = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "multipart-upload",
      key: "expired.bin",
      uploadId,
      partNumber: 1,
    }) as { urlPath: string; method: string };
    assert.equal(
      (await handleSignedRequest(
        store,
        signedRequest(part.urlPath, part.method, "1234"),
        bucket.id,
        "expired.bin",
      )).status,
      201,
    );
    const oversizedPart = await invoke(context, "presign", {
      storeId: bucket.id,
      operation: "multipart-upload",
      key: "expired.bin",
      uploadId,
      partNumber: 2,
    }) as { urlPath: string; method: string };
    const rejectedPart = await handleSignedRequest(
      store,
      new Request(`http://control.test${oversizedPart.urlPath}`, {
        method: oversizedPart.method,
        headers: { "content-length": "1" },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Buffer.from("123"));
            controller.enqueue(Buffer.from("45"));
            controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit),
      bucket.id,
      "expired.bin",
    );
    assert.equal(rejectedPart.status, 413);
    assert.equal(
      (store.db.prepare(
        "SELECT count(*) AS count FROM platform_s3_multipart_parts WHERE upload_id=?",
      )
        .get(uploadId) as { count: number }).count,
      1,
    );
    store.db.prepare(
      "UPDATE platform_s3_multipart_uploads SET expires_at=? WHERE id=?",
    ).run(Date.now() - 1, uploadId);
    await tick({ store } as never);
    assert.equal(
      (store.db.prepare("SELECT used_bytes FROM platform_s3_stores WHERE id=?")
        .get(bucket.id) as { used_bytes: number }).used_bytes,
      0,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
