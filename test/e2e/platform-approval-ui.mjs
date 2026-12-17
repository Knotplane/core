#!/usr/bin/env node
/**
 * Opt-in browser proof that protected Platform forms defer side effects until
 * the owner confirms the pending approval. It starts a fresh loopback Control
 * plane only; Docker, Agent sockets, and external accounts are never used.
 *
 * KNOTPLANE_E2E=1 KNOTPLANE_E2E_HELPER_DIR=/absolute/playwright-helper \
 *   node test/e2e/platform-approval-ui.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const helperDirectory = process.env.KNOTPLANE_E2E_HELPER_DIR;
if (process.env.KNOTPLANE_E2E !== "1") {
  throw new Error("Refusing to run. Set KNOTPLANE_E2E=1.");
}
if (
  !helperDirectory || !isAbsolute(helperDirectory) ||
  !relative(coreDirectory, helperDirectory).startsWith("..")
) {
  throw new Error(
    "KNOTPLANE_E2E_HELPER_DIR must be an absolute Playwright helper directory outside this repository.",
  );
}

let chromium;
try {
  ({ chromium } = createRequire(resolve(helperDirectory, "package.json"))(
    "playwright",
  ));
} catch {
  throw new Error(
    "playwright must be installed in KNOTPLANE_E2E_HELPER_DIR only.",
  );
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) =>
        error ? reject(error) : resolvePort(address?.port)
      );
    });
  });
}

async function waitFor(label, task, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let failure = "not ready";
  while (Date.now() < deadline) {
    try {
      return await task();
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`${label}: ${failure}`);
}

async function waitForSignal(label, signal, timeoutMs = 5_000) {
  let timer;
  try {
    await Promise.race([
      signal,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function cookieValue(response) {
  const match = response.headers.get("set-cookie")?.match(
    /(?:^|,\s*)kp_session=([^;]+)/,
  );
  assert.ok(match?.[1], "owner authentication must return a session cookie");
  return match[1];
}

async function json(origin, path, options = {}) {
  const response = await fetch(
    new URL(`/api/v1/${path.replace(/^\/+/, "")}`, origin),
    {
      method: options.method ?? "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        origin,
        ...(options.cookie ? { cookie: `kp_session=${options.cookie}` } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    },
  );
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      `${path} returned ${response.status}: ${body?.error ?? "unknown error"}`,
    );
  }
  return { body, response };
}

async function approvedPlatform(origin, session, path, body) {
  const planned = await json(origin, path, { cookie: session, body });
  assert.equal(
    planned.response.status,
    202,
    `${path} must request approval in a protected environment`,
  );
  assert.equal(planned.body.approvalRequired, true);
  return await json(origin, path, {
    cookie: session,
    body: {
      ...body,
      approval: {
        id: planned.body.approval.id,
        specHash: planned.body.approval.specHash,
      },
    },
  });
}

function stop(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((done) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    child.kill("SIGTERM");
  });
}

const dataDirectory = await mkdtemp(
  resolve(tmpdir(), "knotplane-platform-approval-ui-"),
);
const port = await freePort();
const sitesPort = await freePort();
const origin = `http://127.0.0.1:${port}`;
const password = `approval-ui-${randomBytes(24).toString("base64url")}`;
const control = spawn(process.execPath, ["src/control/main.ts"], {
  cwd: coreDirectory,
  env: {
    ...process.env,
    DATA_DIR: dataDirectory,
    PORT: String(port),
    KNOTPLANE_SITES_PORT: String(sitesPort),
    KNOTPLANE_SITES_URL: `http://sites.localhost:${sitesPort}`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let browser;
let releaseDelayedApproval = null;
try {
  await waitFor("Control did not start", async () => {
    const response = await fetch(new URL("/api/v1/session", origin));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  });
  const token = (await readFile(resolve(dataDirectory, "setup-token"), "utf8"))
    .trim();
  const setup = await json(origin, "setup", { body: { token, password } });
  const session = cookieValue(setup.response);
  const project = (await json(origin, "projects", {
    cookie: session,
    body: { name: "Platform approval UI" },
  })).body;
  const environment = (await json(origin, "environments", {
    cookie: session,
    body: { projectId: project.id, name: "production" },
  })).body;
  assert.equal(environment.protected, true, "production must be protected");
  const group = (await approvedPlatform(
    origin,
    session,
    "platform/groups/create",
    { environmentId: environment.id, name: "approval-ui" },
  )).body;
  const storage = (await approvedPlatform(
    origin,
    session,
    "platform/s3/create",
    {
      environmentId: environment.id,
      groupId: group.id,
      name: "approval-assets",
      quotaBytes: 1024,
    },
  )).body;

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await context.addCookies([{
    name: "kp_session",
    value: session,
    url: origin,
  }]);
  const page = await context.newPage();

  await page.goto(`${origin}/platform/events`, { waitUntil: "networkidle" });
  await page.locator("#platform-drawer").waitFor({ state: "visible" });
  await page.locator(".platform-group select").selectOption(group.id);
  const streamsCard = page.locator('[data-platform-card="イベントストリーム"]');
  // The submit label becomes "処理中…" while a protected write is pending,
  // so bind this live locator to the create form's stable retention field.
  const streamForm = streamsCard.locator('form:has(input[name="retention"])');
  const streamName = "approval-stream";
  await streamForm.locator('input[name="name"]').fill(streamName);
  await streamForm.getByRole("button", { name: "ストリームを作成" }).click();

  const approvalBackdrop = page.locator(".platform-modal-backdrop");
  const approvalModal = approvalBackdrop.locator(".platform-modal");
  await approvalBackdrop.waitFor({ state: "visible", timeout: 5_000 });
  assert.equal(
    await streamForm.locator('input[name="name"]').inputValue({ timeout: 5_000 }),
    streamName,
    "planning must not reset an ordinary write form",
  );
  assert.equal(
    await page.locator(".toast").filter({ hasText: "ストリームを作成しました" })
      .count(),
    0,
    "planning must not show a success toast",
  );
  await approvalModal.getByRole("button", { name: "戻る" }).click();
  await approvalBackdrop.waitFor({ state: "hidden", timeout: 2_000 });
  assert.equal(
    await streamForm.locator('input[name="name"]').inputValue({ timeout: 5_000 }),
    streamName,
    "cancelling must preserve the ordinary form for correction or resubmission",
  );
  const cancelledStreams = (await json(origin, "platform/streams/list", {
    cookie: session,
    body: { environmentId: environment.id, groupId: group.id },
  })).body.streams;
  assert.equal(cancelledStreams.length, 0, "cancelled stream planning must not create a stream");

  let approvalResponseReady;
  const approvalResponsePending = new Promise((resolveReady) => {
    approvalResponseReady = resolveReady;
  });
  const delayedApproval = async (route) => {
    let body = {};
    try {
      body = route.request().postDataJSON();
    } catch {
      // Let the real Control endpoint decide malformed test traffic.
    }
    if (!body.approval) return route.continue();
    const response = await route.fetch();
    approvalResponseReady();
    try {
      await new Promise((resolveRelease, rejectRelease) => {
        const timer = setTimeout(
          () => rejectRelease(new Error("approval response release timed out")),
          5_000,
        );
        releaseDelayedApproval = () => {
          clearTimeout(timer);
          resolveRelease();
        };
      });
      await route.fulfill({ response });
    } finally {
      releaseDelayedApproval = null;
    }
  };
  await page.route("**/api/v1/platform/streams/create", delayedApproval);
  await streamForm.getByRole("button", { name: "ストリームを作成" }).click();
  await approvalBackdrop.waitFor({ state: "visible", timeout: 5_000 });
  await approvalModal.getByRole("button", { name: "承認して実行" }).click();
  const approving = approvalModal.getByRole("button", { name: "承認中…" });
  await approving.waitFor({ state: "visible", timeout: 2_000 });
  assert.equal(await approving.isDisabled(), true);
  await waitForSignal("approval response did not reach the route gate", approvalResponsePending);
  const backdropPoint = await approvalBackdrop.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const x = Math.min(bounds.width - 1, 4);
    const y = Math.min(bounds.height - 1, 4);
    return {
      x,
      y,
      isBackdrop: document.elementFromPoint(bounds.left + x, bounds.top + y) === element,
    };
  });
  assert.equal(backdropPoint.isBackdrop, true, "the click must target the modal backdrop");
  await approvalBackdrop.click({
    position: { x: backdropPoint.x, y: backdropPoint.y },
  });
  assert.equal(
    await approvalBackdrop.isVisible(),
    true,
    "backdrop clicks must not cancel an in-flight approval",
  );
  assert.ok(releaseDelayedApproval, "the in-flight approval must remain held until the assertion completes");
  releaseDelayedApproval();
  await approvalBackdrop.waitFor({ state: "hidden", timeout: 5_000 });
  await page.unroute("**/api/v1/platform/streams/create", delayedApproval);
  await streamsCard.locator(".extension-details", { hasText: streamName }).waitFor({
    state: "visible",
    timeout: 5_000,
  });
  const approvedStreams = (await json(origin, "platform/streams/list", {
    cookie: session,
    body: { environmentId: environment.id, groupId: group.id },
  })).body.streams;
  assert.equal(
    approvedStreams.filter((item) => item.name === streamName).length,
    1,
    "approving once must create exactly one stream",
  );
  assert.equal(
    await streamForm.locator('input[name="name"]').inputValue({ timeout: 5_000 }),
    "",
    "the approved form may reset only after its write completes",
  );

  const signedUploads = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      request.method() === "PUT" &&
      url.pathname.startsWith(`/api/v1/s3/${storage.id}/`)
    ) {
      signedUploads.push(url.pathname);
    }
  });
  await page.goto(`${origin}/platform/data`, { waitUntil: "networkidle" });
  await page.locator(".platform-group select").selectOption(group.id);
  const objectStorageCard = page.locator(".platform-card", {
    hasText: "S3 Object Storage",
  });
  await objectStorageCard.getByText("approval-assets", { exact: true }).waitFor({
    state: "visible",
  });
  const uploadForm = objectStorageCard.locator("form").first();
  await uploadForm.locator('input[name="key"]').fill("uploads/cancel.txt");
  await uploadForm.locator('input[name="file"]').setInputFiles({
    name: "cancel.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("must not be stored"),
  });
  await uploadForm.getByRole("button", { name: "アップロード" }).click();
  await approvalBackdrop.waitFor({ state: "visible", timeout: 5_000 });
  assert.equal(signedUploads.length, 0, "a pending presign must not upload bytes");
  await approvalModal.getByRole("button", { name: "戻る" }).click();
  await approvalBackdrop.waitFor({ state: "hidden", timeout: 2_000 });
  assert.equal(
    await uploadForm.locator('input[name="file"]').evaluate((input) => input.files?.length),
    1,
    "cancelling must not reset the selected upload file",
  );
  const afterCancelledUpload = (await json(origin, "platform/s3/listObjects", {
    cookie: session,
    body: { environmentId: environment.id, groupId: group.id, storeId: storage.id },
  })).body.objects;
  assert.equal(afterCancelledUpload.length, 0, "cancelled upload must store no objects");

  await uploadForm.locator('input[name="key"]').fill("uploads/approved.txt");
  await uploadForm.locator('input[name="file"]').setInputFiles({
    name: "approved.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("stored exactly once"),
  });
  await uploadForm.getByRole("button", { name: "アップロード" }).click();
  await approvalBackdrop.waitFor({ state: "visible", timeout: 5_000 });
  await approvalModal.getByRole("button", { name: "承認して実行" }).click();
  await approvalBackdrop.waitFor({ state: "hidden", timeout: 5_000 });
  await objectStorageCard.getByText("uploads/approved.txt", { exact: true })
    .waitFor({ state: "visible", timeout: 5_000 });
  assert.equal(signedUploads.length, 1, "approving one upload must issue one signed PUT");
  const storedObjects = (await json(origin, "platform/s3/listObjects", {
    cookie: session,
    body: { environmentId: environment.id, groupId: group.id, storeId: storage.id },
  })).body.objects;
  assert.deepEqual(
    storedObjects.map((item) => item.key),
    ["uploads/approved.txt"],
    "only the approved upload may be stored",
  );
  const documentHtml = await page.locator("html").innerHTML();
  assert.doesNotMatch(documentHtml, /(?:signature=|\/api\/v1\/s3\/)/);

  await context.close();
  console.log("Protected Platform approval browser check passed.");
} finally {
  releaseDelayedApproval?.();
  await browser?.close().catch(() => {});
  await stop(control);
  await rm(dataDirectory, { recursive: true, force: true });
}
