import { createHash, randomUUID } from "node:crypto";
import { decodeDockerStdoutStream, dockerRequest, type DockerTransport } from "./docker.ts";

const image = process.env.KNOTPLANE_RUNTIME_IMAGE ?? "node:24.15.0-bookworm-slim";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// A single Linux environment entry has a much smaller practical limit than a
// container's total environment. Keep source below it with room for wrappers.
const maximumCodeBytes = 48 * 1024;
const maximumInputBytes = 16 * 1024;
const labelPrefix = "io.knotplane.";

type Input = Record<string, unknown>;
type Inspection = { Id?: string; State?: { Running?: boolean; ExitCode?: number } };

function record(value: unknown): Input {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Runtime input must be an object");
  return value as Input;
}
function text(value: unknown, field: string, limit: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > limit) throw new Error(`${field} is invalid`);
  return value;
}
function int(value: unknown, fallback: number, min: number, max: number, field: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) throw new Error(`${field} is invalid`);
  return value as number;
}
function base64url(value: unknown, field: string, maximum: number): Buffer {
  const encoded = text(value, field, Math.ceil(maximum * 4 / 3) + 8);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error(`${field} must be base64url`);
  const decoded = Buffer.from(encoded, "base64url");
  if (decoded.length === 0 || decoded.length > maximum || decoded.toString("base64url") !== encoded) throw new Error(`${field} is invalid`);
  return decoded;
}
function segment(value: string): string { return encodeURIComponent(value).replace(/%2F/g, "%2F"); }
function sleep(milliseconds: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, milliseconds)); }

/**
 * The only code evaluator lives inside an ephemeral, operator-selected Node
 * image. Input reaches Docker as an environment value and no shell is used.
 * This is deliberately limited to code explicitly marked trusted by Control.
 */
const runner = [
  '"use strict";',
  'const fs=require("node:fs");const path=require("node:path");',
  'const files=JSON.parse(Buffer.from(process.env.KNOTPLANE_RUNTIME_FILES||"e30","base64url").toString("utf8"));',
  'fs.mkdirSync("/tmp/work",{recursive:true});',
  'for(const [name,content] of Object.entries(files)){const target=path.join("/tmp/work",name);if(!target.startsWith("/tmp/work/"))throw new Error("Invalid runtime file path");fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,Buffer.from(content,"base64url"),{mode:0o600});}',
  'process.chdir("/tmp/work");',
  'const source=Buffer.from(process.env.KNOTPLANE_RUNTIME_CODE,"base64url").toString("utf8");',
  'const input=JSON.parse(Buffer.from(process.env.KNOTPLANE_RUNTIME_INPUT,"base64url").toString("utf8"));',
  'const work=Function("return ("+source+")")();',
  'if(typeof work!=="function")throw new Error("Runtime source must evaluate to a function");',
  'Promise.resolve(work(input)).then((result)=>process.stdout.write(JSON.stringify(result??null)),(error)=>{process.stderr.write(String(error?.message??error));process.exitCode=1});',
].join("");

export async function execute(docker: DockerTransport, action: string, raw: Record<string, unknown>): Promise<unknown> {
  if (action === "run") return run(docker, raw);
  if (action === "sandbox") return sandbox(docker, raw);
  if (action === "gc") return gc(docker, raw);
  throw new Error("Runtime action is unsupported");
}

/**
 * A Sandbox is still an ephemeral container, but it executes one explicitly
 * approved argv command in a Session workspace. The command is never passed
 * through a host or container shell. npm scripts are useful for small trusted
 * projects because npm owns their process tree inside the networkless
 * container, while direct shell commands stay unavailable.
 */
const sandboxRunner = [
  '"use strict";',
  'const fs=require("node:fs");const path=require("node:path");const cp=require("node:child_process");',
  'const files=JSON.parse(Buffer.from(process.env.KNOTPLANE_RUNTIME_FILES||"e30","base64url").toString("utf8"));',
  'fs.mkdirSync("/tmp/work",{recursive:true});',
  'for(const [name,content] of Object.entries(files)){const target=path.join("/tmp/work",name);if(!target.startsWith("/tmp/work/"))throw new Error("Invalid sandbox file path");fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,Buffer.from(content,"base64url"),{mode:0o600});}',
  'const command=JSON.parse(Buffer.from(process.env.KNOTPLANE_SANDBOX_COMMAND,"base64url").toString("utf8"));',
  'const artifactPaths=JSON.parse(Buffer.from(process.env.KNOTPLANE_SANDBOX_ARTIFACTS||"W10","base64url").toString("utf8"));',
  'const child=cp.spawn(command[0],command.slice(1),{cwd:"/tmp/work",env:{PATH:process.env.PATH,HOME:"/tmp/home",npm_config_cache:"/tmp/npm-cache"},shell:false,stdio:["ignore","pipe","pipe"]});',
  'let size=0;const limit=Number(process.env.KNOTPLANE_RUNTIME_OUTPUT_LIMIT);',
  'const copy=(chunk)=>{const data=Buffer.from(chunk);if(size>=limit)return;const part=data.subarray(0,Math.max(0,limit-size));size+=part.length;process.stdout.write(part)};',
  'child.stdout.on("data",copy);child.stderr.on("data",copy);child.on("error",(error)=>{process.stdout.write(String(error.message));process.exitCode=1});child.on("close",(code,signal)=>{let exitCode=code;const artifacts={};try{let total=0;for(const name of artifactPaths){const target=path.join("/tmp/work",name);if(!target.startsWith("/tmp/work/")||!fs.statSync(target).isFile())throw new Error("Sandbox artifact was not produced: "+name);const value=fs.readFileSync(target);total+=value.length;if(value.length>65536||total>65536)throw new Error("Sandbox artifacts exceed the workspace limit");artifacts[name]=value.toString("base64url")}}catch(error){copy("\\n"+String(error?.message??error));exitCode=1}process.stdout.write("\\n__KNOTPLANE_SANDBOX_EXIT__"+JSON.stringify({exitCode,signal,artifacts})+"\\n");process.exitCode=exitCode===0?0:1});',
].join("");

function sandboxCommand(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) throw new Error("Sandbox command is invalid");
  const command = value.map((part) => text(part, "Sandbox command", 160));
  if (!["node", "npm"].includes(command[0]!)) throw new Error("Sandbox command is not approved");
  if (command[0] === "npm") {
    if (command[1] !== "run" || !command[2] || !/^[A-Za-z0-9:_-]{1,80}$/.test(command[2]) || command.length !== 3)
      throw new Error("Sandbox npm command is not approved");
  } else {
    const args = command.slice(1);
    if (!args.length || (args[0]!.startsWith("-") && args[0] !== "--test") || args.some((part) => part.includes("\0") || part.startsWith("/") || part.includes("..")))
      throw new Error("Sandbox node command is not approved");
  }
  return command;
}

function sandboxArtifacts(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8) throw new Error("Sandbox artifacts are invalid");
  const paths = value.map((entry) => text(entry, "Sandbox artifact path", 160));
  if (new Set(paths).size !== paths.length || paths.some((part) => !/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/.test(part)))
    throw new Error("Sandbox artifact path is invalid");
  return paths;
}

async function sandbox(docker: DockerTransport, raw: Record<string, unknown>) {
  const input = record(raw);
  if (input.trusted !== true) throw new Error("Only explicitly trusted sandbox sessions can execute");
  const runId = text(input.runId, "runId", 64);
  const sessionId = text(input.sessionId, "sessionId", 64);
  const groupId = text(input.groupId, "groupId", 64);
  const instanceId = text(input.instanceId, "instanceId", 64);
  if (![runId, sessionId, groupId, instanceId].every((value) => uuid.test(value))) throw new Error("Sandbox identifiers must be UUIDs");
  const command = sandboxCommand(input.command);
  const artifacts = sandboxArtifacts(input.artifacts);
  const timeoutMs = int(input.timeoutMs, 30_000, 100, 60_000, "timeoutMs");
  const memoryMB = int(input.memoryMB, 192, 64, 512, "memoryMB");
  const cpuMillis = int(input.cpuMillis, 500, 25, 1_000, "cpuMillis");
  const pids = int(input.pids, 48, 8, 64, "pids");
  const outputLimit = int(input.outputBytes, 64 * 1024, 128, 256 * 1024, "outputBytes");
  const files = runtimeFiles(input.files);
  await ensureImage(docker);
  const name = `knotplane-sandbox-${runId}`;
  let containerId: string | null = null;
  const startedAt = Date.now();
  try {
    const created = await dockerRequest(docker, "POST", `/containers/create?name=${encodeURIComponent(name)}`, {
      Image: image, User: "1000:1000", WorkingDir: "/tmp", Cmd: ["node", "-e", sandboxRunner],
      Env: [
        `KNOTPLANE_RUNTIME_FILES=${Buffer.from(JSON.stringify(files)).toString("base64url")}`,
        `KNOTPLANE_SANDBOX_COMMAND=${Buffer.from(JSON.stringify(command)).toString("base64url")}`,
        `KNOTPLANE_SANDBOX_ARTIFACTS=${Buffer.from(JSON.stringify(artifacts)).toString("base64url")}`,
        `KNOTPLANE_RUNTIME_OUTPUT_LIMIT=${outputLimit}`,
      ],
      Labels: { [`${labelPrefix}managed`]: "true", [`${labelPrefix}kind`]: "sandbox", [`${labelPrefix}instance-id`]: instanceId, [`${labelPrefix}runtime-run-id`]: runId, [`${labelPrefix}sandbox-session-id`]: sessionId, [`${labelPrefix}runtime-group-id`]: groupId },
      NetworkDisabled: true,
      HostConfig: { NetworkMode: "none", ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges:true"], RestartPolicy: { Name: "no" }, Memory: memoryMB * 1024 * 1024, NanoCpus: cpuMillis * 1_000_000, PidsLimit: pids, Tmpfs: { "/tmp": `rw,nosuid,nodev,mode=1777,size=${Math.min(memoryMB, 96)}m` } },
    }) as { Id?: unknown };
    if (typeof created.Id !== "string") throw new Error("Sandbox container was not created");
    containerId = created.Id;
    await dockerRequest(docker, "POST", `/containers/${segment(containerId)}/start`);
    let inspection: Inspection | null = null; const deadline = startedAt + timeoutMs;
    while (Date.now() < deadline) { inspection = await dockerRequest(docker, "GET", `/containers/${segment(containerId)}/json`) as Inspection; if (!inspection.State?.Running) break; await sleep(Math.min(100, Math.max(1, deadline - Date.now()))); }
    if (!inspection || inspection.State?.Running) { await docker.request("POST", `/containers/${segment(containerId)}/kill`).catch(() => undefined); return { status: "timed_out", durationMs: Date.now() - startedAt, stdout: "", exitCode: null }; }
    let stdout = "";
    if (docker.requestBuffer) { const logs = await docker.requestBuffer("GET", `/containers/${segment(containerId)}/logs?stdout=true&stderr=true&tail=100`, undefined, undefined, outputLimit + 512); if (logs.status >= 200 && logs.status < 300) stdout = decodeDockerStdoutStream(logs.body).toString("utf8").slice(0, outputLimit); }
    const marker = "\n__KNOTPLANE_SANDBOX_EXIT__"; const markerAt = stdout.lastIndexOf(marker); let exitCode = inspection.State?.ExitCode ?? null;
    let artifactsResult: Record<string, string> = {};
    if (markerAt >= 0) { try { const metadata = JSON.parse(stdout.slice(markerAt + marker.length).trim()) as { exitCode?: unknown; artifacts?: unknown }; if (Number.isInteger(metadata.exitCode)) exitCode = metadata.exitCode as number; if (metadata.artifacts && typeof metadata.artifacts === "object" && !Array.isArray(metadata.artifacts)) artifactsResult = metadata.artifacts as Record<string, string>; } catch {} stdout = stdout.slice(0, markerAt); }
    return { status: exitCode === 0 ? "succeeded" : "failed", exitCode, durationMs: Date.now() - startedAt, stdout, artifacts: artifactsResult };
  } finally { if (containerId) await docker.request("DELETE", `/containers/${segment(containerId)}?force=true&v=true`).catch(() => undefined); }
}

async function ensureImage(docker: DockerTransport): Promise<void> {
  const existing = await docker.request("GET", `/images/${encodeURIComponent(image)}/json`);
  if (existing.status >= 200 && existing.status < 300) return;
  if (existing.status !== 404) throw new Error("Trusted runtime image is unavailable");
  const result = await docker.request("POST", `/images/create?fromImage=${encodeURIComponent(image)}`);
  if (result.status >= 300 && result.status !== 409) throw new Error("Trusted runtime image is unavailable");
}

async function run(docker: DockerTransport, raw: Record<string, unknown>) {
  const input = record(raw);
  if (input.trusted !== true) throw new Error("Only explicitly trusted runtime code can execute");
  const runId = text(input.runId, "runId", 64);
  const workerId = text(input.workerId, "workerId", 64);
  const revisionId = text(input.revisionId, "revisionId", 64);
  const groupId = text(input.groupId, "groupId", 64);
  const instanceId = text(input.instanceId, "instanceId", 64);
  if (![runId, workerId, revisionId, groupId, instanceId].every((value) => uuid.test(value))) throw new Error("Runtime identifiers must be UUIDs");
  const code = base64url(input.code, "code", maximumCodeBytes);
  const supplied = input.input === undefined ? Buffer.from("null") : Buffer.from(JSON.stringify(input.input));
  if (supplied.length > maximumInputBytes) throw new Error("Runtime input exceeds the configured size limit");
  const timeoutMs = int(input.timeoutMs, 15_000, 100, 60_000, "timeoutMs");
  const memoryMB = int(input.memoryMB, 128, 32, 512, "memoryMB");
  const cpuMillis = int(input.cpuMillis, 250, 25, 1_000, "cpuMillis");
  const pids = int(input.pids, 32, 8, 64, "pids");
  const outputLimit = int(input.outputBytes, 32 * 1024, 128, 256 * 1024, "outputBytes");
  const files = runtimeFiles(input.files);
  await ensureImage(docker);
  const name = `knotplane-runtime-${runId}`;
  let containerId: string | null = null;
  const startedAt = Date.now();
  try {
    const created = await dockerRequest(docker, "POST", `/containers/create?name=${encodeURIComponent(name)}`, {
      Image: image,
      User: "1000:1000",
      WorkingDir: "/tmp",
      Cmd: ["node", "-e", runner],
      Env: [
        `KNOTPLANE_RUNTIME_CODE=${code.toString("base64url")}`,
        `KNOTPLANE_RUNTIME_INPUT=${supplied.toString("base64url")}`,
        `KNOTPLANE_RUNTIME_FILES=${Buffer.from(JSON.stringify(files)).toString("base64url")}`,
      ],
      Labels: {
        [`${labelPrefix}managed`]: "true",
        [`${labelPrefix}kind`]: "runtime",
        [`${labelPrefix}instance-id`]: instanceId,
        [`${labelPrefix}runtime-run-id`]: runId,
        [`${labelPrefix}runtime-worker-id`]: workerId,
        [`${labelPrefix}runtime-revision-id`]: revisionId,
        [`${labelPrefix}runtime-group-id`]: groupId,
        [`${labelPrefix}runtime-code-sha256`]: createHash("sha256").update(code).digest("hex"),
      },
      NetworkDisabled: true,
      HostConfig: {
        NetworkMode: "none",
        ReadonlyRootfs: true,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges:true"],
        RestartPolicy: { Name: "no" },
        Memory: memoryMB * 1024 * 1024,
        NanoCpus: cpuMillis * 1_000_000,
        PidsLimit: pids,
        Tmpfs: { "/tmp": `rw,nosuid,nodev,size=${Math.min(memoryMB, 64)}m` },
      },
    }) as { Id?: unknown };
    if (typeof created.Id !== "string") throw new Error("Runtime container was not created");
    containerId = created.Id;
    await dockerRequest(docker, "POST", `/containers/${segment(containerId)}/start`);
    let inspection: Inspection | null = null;
    const deadline = startedAt + timeoutMs;
    while (Date.now() < deadline) {
      inspection = await dockerRequest(docker, "GET", `/containers/${segment(containerId)}/json`) as Inspection;
      if (!inspection.State?.Running) break;
      await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
    }
    if (!inspection || inspection.State?.Running) {
      await docker.request("POST", `/containers/${segment(containerId)}/kill`).catch(() => undefined);
      return { status: "timed_out", durationMs: Date.now() - startedAt, output: null };
    }
    let output = "";
    if (docker.requestBuffer) {
      const logs = await docker.requestBuffer("GET", `/containers/${segment(containerId)}/logs?stdout=true&stderr=true&tail=100`, undefined, undefined, outputLimit + 512);
      if (logs.status >= 200 && logs.status < 300) output = decodeDockerStdoutStream(logs.body).toString("utf8").slice(0, outputLimit);
    }
    if (inspection.State?.ExitCode !== 0) return { status: "failed", exitCode: inspection.State?.ExitCode ?? null, durationMs: Date.now() - startedAt, output };
    let result: unknown = null;
    try { result = output ? JSON.parse(output) : null; } catch { return { status: "failed", exitCode: 0, durationMs: Date.now() - startedAt, output: "Runtime output was not JSON" }; }
    return { status: "succeeded", exitCode: 0, durationMs: Date.now() - startedAt, output: result };
  } finally {
    if (containerId) await docker.request("DELETE", `/containers/${segment(containerId)}?force=true&v=true`).catch(() => undefined);
  }
}

function runtimeFiles(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  const input = record(value); const result: Record<string, string> = {}; let total = 0;
  for (const [name, encoded] of Object.entries(input)) {
    if (!/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/.test(name)) throw new Error("Runtime file path is invalid");
    const content = base64url(encoded, "Runtime file", 8 * 1024); total += content.length;
    if (total > 12 * 1024) throw new Error("Runtime files exceed the configured size limit");
    result[name] = content.toString("base64url");
  }
  return result;
}

async function gc(docker: DockerTransport, raw: Record<string, unknown>) {
  const input = record(raw);
  const before = int(input.before, Date.now(), 0, Number.MAX_SAFE_INTEGER, "before");
  const instanceId = text(input.instanceId, "instanceId", 64);
  if (!uuid.test(instanceId)) throw new Error("instanceId must be a UUID");
  const listed = await dockerRequest(docker, "GET", `/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify({ label: [`${labelPrefix}managed=true`, `${labelPrefix}kind=runtime`, `${labelPrefix}instance-id=${instanceId}`] }))}`);
  if (!Array.isArray(listed)) throw new Error("Docker returned invalid runtime containers");
  let removed = 0;
  for (const entry of listed) {
    const row = entry as { Id?: unknown; Created?: unknown; State?: unknown };
    if (typeof row.Id !== "string") continue;
    // A live execution is never an orphan. Control gives every run a bounded
    // timeout, while this collector handles only stopped leftovers.
    if (row.State === "running" || row.State === "created") continue;
    const created = typeof row.Created === "number" ? row.Created * 1000 : 0;
    if (created > before) continue;
    await docker.request("DELETE", `/containers/${segment(row.Id)}?force=true&v=true`).catch(() => undefined);
    removed += 1;
  }
  return { removed };
}
