#!/usr/bin/env node
/**
 * Manual, opt-in registration drill for a real GitHub App.
 *
 * This process deliberately has two listeners.  Its owner-only portal is
 * loopback-only and is used for the GitHub App manifest return.  A separately
 * tunnelled relay exposes exactly one random POST path and forwards raw GitHub
 * deliveries to the disposable Control plane.  The Control plane verifies the
 * GitHub signature, so the relay never learns or prints the App secret.
 *
 * The script does not submit the GitHub form, install an App, create refs or
 * pull requests, or change an existing App.  Those are explicit human steps.
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const coreDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const execFileAsync = promisify(execFile);
const enabled = process.env.KNOTPLANE_E2E === "1" && process.env.KNOTPLANE_GITHUB_APP_DRILL === "1";
const controlUrl = process.env.KNOTPLANE_GITHUB_APP_DRILL_URL ? new URL(process.env.KNOTPLANE_GITHUB_APP_DRILL_URL) : null;
const passwordFile = process.env.KNOTPLANE_E2E_PASSWORD_FILE;
const composeProject = process.env.KNOTPLANE_E2E_COMPOSE_PROJECT;
const portalPort = Number.parseInt(process.env.KNOTPLANE_GITHUB_APP_DRILL_PORT ?? "4319", 10);
const maximumBodyBytes = 1_048_576;
const appName = process.env.KNOTPLANE_GITHUB_APP_DRILL_NAME ?? "Knotplane verification";
const organization = process.env.KNOTPLANE_GITHUB_APP_DRILL_ORGANIZATION ?? "Knotplane";
const relayPath = `/github-webhook/${randomBytes(24).toString("hex")}`;
let sessionCookie = "";
let portal;
let relay;
let tunnel;
let tunnelUrl;
const portalNonce = randomBytes(32).toString("base64url");
let manifestStarted = false;
let pendingCallbackState = null;
let callbackPageIssued = false;

function required(value, label) {
  if (!value) throw new Error(`${label} is required`);
  return value;
}

function loopback(url, label) {
  if (!/^(127[.]0[.]0[.]1|localhost|::1)$/.test(url.hostname)) throw new Error(`${label} must use a loopback host`);
  if (url.protocol !== "http:") throw new Error(`${label} must use HTTP on loopback`);
}

function dedicatedRegistrationProject(value) {
  return typeof value === "string" && /^knotplane-(?:e2e|check)-[a-z0-9_-]+$/.test(value);
}

function registrationTargetMatches(mapping, target) {
  const match = String(mapping ?? "").trim().match(/^127[.]0[.]0[.]1:(\d+)$/);
  const expectedPort = target?.port ? Number(target.port) : 80;
  return Boolean(match && target?.protocol === "http:" && target.hostname === "127.0.0.1" && Number(match[1]) === expectedPort);
}

function validName(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,33}$/.test(value);
}

function validOrganization(value) {
  return value === "" || (typeof value === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37})$/.test(value));
}

function parseJson(buffer) {
  try { return JSON.parse(buffer.toString("utf8")); } catch { throw new Error("A JSON request body is required"); }
}

async function readBody(request) {
  const parts = [];
  let total = 0;
  for await (const value of request) {
    const part = Buffer.from(value);
    total += part.length;
    if (total > maximumBodyBytes) throw new Error("Request body is too large");
    parts.push(part);
  }
  return Buffer.concat(parts);
}

async function password() {
  const configured = required(passwordFile, "KNOTPLANE_E2E_PASSWORD_FILE");
  const location = isAbsolute(configured) ? configured : resolve(coreDirectory, configured);
  if (relative(coreDirectory, location) === "" || !relative(coreDirectory, location).startsWith(".."))
    throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be outside this repository");
  const details = await fs.lstat(location);
  if (!details.isFile() || details.isSymbolicLink() || (details.mode & 0o077) !== 0)
    throw new Error("KNOTPLANE_E2E_PASSWORD_FILE must be a regular mode-0600 file");
  const value = await fs.readFile(location, "utf8");
  if (value.length < 12 || value.length > 1024 || /[\r\n]/.test(value)) throw new Error("KNOTPLANE_E2E_PASSWORD_FILE is invalid");
  return value;
}

async function control(path, { method = "GET", body, origin } = {}) {
  if (!controlUrl) throw new Error("KNOTPLANE_GITHUB_APP_DRILL_URL is required");
  const headers = { accept: "application/json", ...(sessionCookie ? { cookie: sessionCookie } : {}), ...(origin ? { origin } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) };
  const response = await fetch(new URL(path.replace(/^\//, ""), controlUrl), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const found = response.headers.get("set-cookie")?.match(/kp_session=([^;]+)/);
  if (found) sessionCookie = `kp_session=${found[1]}`;
  const type = response.headers.get("content-type") ?? "";
  const result = type.includes("application/json") ? await response.json().catch(() => null) : await response.text();
  if (!response.ok) {
    const message = result && typeof result === "object" && "error" in result ? String(result.error) : `HTTP ${response.status}`;
    throw new Error(`${method} /${path} failed: ${message.slice(0, 240)}`);
  }
  return result;
}

async function command(file, args) {
  const result = await execFileAsync(file, args, { cwd: coreDirectory, timeout: 30_000, maxBuffer: 1024 * 1024 });
  return result.stdout;
}

function noStore(response, status, body, contentType = "text/html; charset=utf-8") {
  response.writeHead(status, { "cache-control": "no-store", "content-type": contentType, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; form-action https://github.com; base-uri 'none'; frame-ancestors 'none'" });
  response.end(body);
}

function portalHtml(origin, nonce) {
  const text = JSON.stringify({ name: appName, organization, nonce, endpoint: `/portal/${nonce}/api/v1/github-app/manifest` });
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Knotplane GitHub App drill</title><style>body{background:#101513;color:#edf3ef;font:16px system-ui;margin:0}main{max-width:640px;margin:8vh auto;padding:32px}input,button{font:inherit;padding:10px;margin:6px 0;width:100%;box-sizing:border-box}button{background:#7ed0b8;color:#101513;border:0;font-weight:700}p,small{color:#aebbb3;line-height:1.6}output{display:block;white-space:pre-wrap;color:#ffd099}</style><main><h1>GitHub App 登録ドリル</h1><p>この画面はこの端末のループバックでだけ開いています。送信するとGitHubの作成フォームへ移動します。Appを作成・インストールする操作はGitHub上で確認して実行してください。</p><form id=f><label>App名<input name=name required maxlength=34></label><label>組織<input name=organization maxlength=38></label><button>GitHubの確認画面へ進む</button><output></output></form><p><small>Webhook URLはすでに登録内容へ含まれます。このページやControlのURL、秘密鍵を公開トンネルに載せません。</small></p></main><script>const d=${text};const f=document.querySelector('#f'),o=document.querySelector('output');f.name.value=d.name;f.organization.value=d.organization;f.onsubmit=async e=>{e.preventDefault();o.textContent='準備中…';const r=await fetch(d.endpoint,{method:'POST',headers:{'content-type':'application/json','x-knotplane-portal-nonce':d.nonce},body:JSON.stringify({name:f.name.value,organization:f.organization.value})});const v=await r.json().catch(()=>({}));if(!r.ok){o.textContent=v.error||'開始できませんでした';return}const a=v.action,m=v.manifest;if(!a||!m){o.textContent='安全な登録情報を受け取れませんでした';return}const form=document.createElement('form');form.method='post';form.action=a;const input=document.createElement('input');input.type='hidden';input.name='manifest';input.value=JSON.stringify(m);form.append(input);document.body.append(form);form.submit()};</script>`;
}

function callbackHtml(nonce) {
  return `<!doctype html><meta charset="utf-8"><title>Knotplane GitHub App</title><body><p id=n>GitHub Appの登録情報を安全に確認しています。</p><script>(async()=>{const q=new URLSearchParams(location.search),n=document.querySelector('#n');const r=await fetch('/portal/${nonce}/api/v1/github-app/callback',{method:'POST',headers:{'content-type':'application/json','x-knotplane-portal-nonce':'${nonce}'},body:JSON.stringify({state:q.get('state')||'',code:q.get('code')||''})});const v=await r.json().catch(()=>({}));n.textContent=r.ok?'接続しました。このタブを閉じてKnotplaneへ戻れます。':(v.error||'接続できませんでした。最初からやり直してください。')})()</script>`;
}

function createPortal(origin, webhookUrl) {
  return http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", origin);
    try {
      if (request.headers.host !== `127.0.0.1:${portalPort}`) return noStore(response, 421, "Unexpected Host", "text/plain");
      if (request.method === "GET" && url.pathname === `/${portalNonce}`) return noStore(response, 200, portalHtml(origin, portalNonce));
      if (request.method === "GET" && url.pathname === "/github-app/callback") {
        if (!pendingCallbackState || callbackPageIssued || url.searchParams.get("state") !== pendingCallbackState || !url.searchParams.get("code")) return noStore(response, 404, "Not found", "text/plain");
        callbackPageIssued = true;
        return noStore(response, 200, callbackHtml(portalNonce));
      }
      if (request.method === "GET" && url.pathname === "/github-app/installed") return noStore(response, 200, "<!doctype html><meta charset=\"utf-8\"><title>Knotplane GitHub App</title><p>GitHub Appのインストールを確認しました。このタブを閉じて、登録を完了したローカルのKnotplane画面へ戻ってください。</p>");
      const guarded = `/portal/${portalNonce}/api/v1/github-app/`;
      if (request.method === "POST" && url.pathname.startsWith(guarded)) {
        if (request.headers.origin !== origin || request.headers["x-knotplane-portal-nonce"] !== portalNonce)
          return noStore(response, 403, JSON.stringify({ error: "Local portal origin rejected" }), "application/json");
      }
      if (request.method === "POST" && url.pathname === `${guarded}manifest`) {
        if (manifestStarted) return noStore(response, 409, JSON.stringify({ error: "登録フローはすでに開始されています" }), "application/json");
        const input = parseJson(await readBody(request));
        const name = String(input?.name ?? "").trim();
        const org = String(input?.organization ?? "").trim();
        if (!validName(name) || !validOrganization(org)) return noStore(response, 400, JSON.stringify({ error: "App名または組織名が不正です" }), "application/json");
        const value = await control("github-app/manifest", { method: "POST", origin, body: { name, organization: org, publicUrl: origin } });
        if (value?.manifest?.default_permissions?.checks !== "write") throw new Error("KNOTPLANE_GITHUB_CHECKS=1 のControlが必要です");
        if (!value?.manifest?.hook_attributes || typeof value.manifest.hook_attributes !== "object") throw new Error("GitHub App manifest webhook is missing");
        value.manifest.hook_attributes.url = webhookUrl;
        const state = new URL(String(value.action)).searchParams.get("state");
        if (!state || state.length > 256) throw new Error("GitHub App registration state is missing");
        pendingCallbackState = state;
        manifestStarted = true;
        return noStore(response, 200, JSON.stringify(value), "application/json");
      }
      if (request.method === "POST" && url.pathname === `${guarded}callback`) {
        const input = parseJson(await readBody(request));
        if (!callbackPageIssued || input?.state !== pendingCallbackState || typeof input?.code !== "string" || !input.code) throw new Error("GitHub App callback state was rejected");
        const value = await control("github-app/callback", { method: "POST", origin, body: input });
        pendingCallbackState = null;
        return noStore(response, 200, JSON.stringify(value), "application/json");
      }
      return noStore(response, 404, "Not found", "text/plain");
    } catch (error) {
      return noStore(response, 409, JSON.stringify({ error: error instanceof Error ? error.message : "Request failed" }), "application/json");
    }
  });
}

function createRelay() {
  return http.createServer(async (request, response) => {
    if (request.method !== "POST" || new URL(request.url ?? "/", "http://relay.invalid").pathname !== relayPath) return noStore(response, 404, "Not found", "text/plain");
    try {
      const raw = await readBody(request);
      const headers = { "content-type": String(request.headers["content-type"] ?? "application/json"), "x-github-event": String(request.headers["x-github-event"] ?? ""), "x-github-delivery": String(request.headers["x-github-delivery"] ?? ""), "x-hub-signature-256": String(request.headers["x-hub-signature-256"] ?? "") };
      const upstream = await fetch(new URL("webhooks/github-app", controlUrl), { method: "POST", headers, body: raw, redirect: "error" });
      noStore(response, upstream.status, await upstream.text(), upstream.headers.get("content-type") ?? "application/json");
    } catch { noStore(response, 502, "Webhook relay unavailable", "text/plain"); }
  });
}

async function listen(server, port) {
  await new Promise((resolveListen, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolveListen); });
}

async function startTunnel(port) {
  tunnel = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--protocol", "http2", "--url", `http://127.0.0.1:${port}`], { stdio: ["ignore", "pipe", "pipe"] });
  let transcript = "";
  const seen = (chunk) => { transcript = `${transcript}${chunk}`.slice(-8_192); const found = transcript.match(/https:\/\/[-a-z0-9]+[.]trycloudflare[.]com/i); if (found) tunnelUrl = found[0]; };
  tunnel.stdout.on("data", seen); tunnel.stderr.on("data", seen);
  const deadline = Date.now() + 30_000;
  while (!tunnelUrl && Date.now() < deadline && tunnel.exitCode === null) await new Promise((done) => setTimeout(done, 100));
  if (!tunnelUrl) throw new Error("cloudflared Quick Tunnel did not start");
}

async function stop(server) {
  if (server?.listening) await new Promise((done) => server.close(done));
}

async function main() {
  if (!enabled) throw new Error("Refusing to run. Set KNOTPLANE_E2E=1 and KNOTPLANE_GITHUB_APP_DRILL=1.");
  if (!controlUrl) throw new Error("KNOTPLANE_GITHUB_APP_DRILL_URL is required; no default Control URL is used for this drill");
  if (!dedicatedRegistrationProject(composeProject)) throw new Error("KNOTPLANE_E2E_COMPOSE_PROJECT must name a dedicated knotplane-e2e or knotplane-check project");
  loopback(controlUrl, "KNOTPLANE_GITHUB_APP_DRILL_URL");
  if (controlUrl.hostname !== "127.0.0.1") throw new Error("KNOTPLANE_GITHUB_APP_DRILL_URL must use 127.0.0.1 so its Compose port can be verified exactly");
  if (!Number.isInteger(portalPort) || portalPort < 1024 || portalPort > 65535) throw new Error("KNOTPLANE_GITHUB_APP_DRILL_PORT must be 1024 through 65535");
  const origin = `http://127.0.0.1:${portalPort}`;
  if (!(await command("docker", ["compose", "-p", composeProject, "ps", "--format", "json"])).trim()) throw new Error("The dedicated Compose project is not running");
  const mapping = (await command("docker", ["compose", "-p", composeProject, "port", "control", "4310"])).trim();
  if (!registrationTargetMatches(mapping, controlUrl)) throw new Error("The dedicated Compose Control port does not exactly match KNOTPLANE_GITHUB_APP_DRILL_URL");
  const session = await control("session");
  if (!session?.initialized) throw new Error("The disposable Control plane must already have an owner");
  await control("login", { method: "POST", body: { password: await password() } });
  const status = await control("github-app");
  if (status?.configured) throw new Error("Refusing to modify an already configured GitHub App");
  relay = createRelay();
  await listen(relay, 0);
  const relayAddress = relay.address();
  if (!relayAddress || typeof relayAddress === "string") throw new Error("Could not allocate webhook relay");
  await startTunnel(relayAddress.port);
  portal = createPortal(origin, `${tunnelUrl}${relayPath}`);
  await listen(portal, portalPort);
  process.stdout.write(`Knotplane GitHub App drill is ready.\nLocal registration page: ${origin}/${portalNonce}\nThe manifest already contains a random Quick Tunnel webhook URL. Only that random POST path is tunneled. Press Ctrl-C after uninstalling the temporary App and closing its installation.\n`);
}

async function run() {
  try { await main(); }
  catch (error) { process.stderr.write(`Knotplane GitHub App drill failed: ${error instanceof Error ? error.message : "unknown error"}\n`); process.exitCode = 1; await stop(portal); await stop(relay); if (tunnel?.exitCode === null) tunnel.kill("SIGTERM"); }
}

for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
  if (tunnel?.exitCode === null) tunnel.kill("SIGTERM");
  portal?.close(() => relay?.close(() => process.exit(0)));
});

export { dedicatedRegistrationProject, registrationTargetMatches, validName, validOrganization };
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--self-test")) {
    assert.equal(validName("Knotplane verification"), true);
    assert.equal(validName("/bad"), false);
    assert.equal(validOrganization("Knotplane"), true);
    assert.equal(validOrganization("bad/name"), false);
    assert.equal(dedicatedRegistrationProject("knotplane-e2e-github-app"), true);
    assert.equal(dedicatedRegistrationProject("knotplane-control"), false);
    assert.equal(registrationTargetMatches("127.0.0.1:24670", new URL("http://127.0.0.1:24670/api/v1/")), true);
    assert.equal(registrationTargetMatches("0.0.0.0:24670", new URL("http://127.0.0.1:24670/api/v1/")), false);
    process.stdout.write("Knotplane GitHub App drill self-test passed.\n");
  } else void run();
}
