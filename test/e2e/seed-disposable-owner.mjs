import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const provisionFixture = `
  import { text } from "node:stream/consumers";
  import { Store } from "/app/src/control/store.ts";
  import { hashPassword } from "/app/src/control/auth.ts";
  const password = await text(process.stdin);
  if (password.length < 12 || password.length > 1024 || /[\\r\\n]/.test(password)) throw new Error("Invalid fixture credential");
  const hash = await hashPassword(password);
  const store = new Store(process.env.DATA_DIR ?? "/data");
  try {
    if (store.initialized()) throw new Error("Refusing to replace a fixture owner");
    store.completeSetup(hash);
  } finally {
    store.close();
  }
`;

/** Seed an isolated E2E service so runtime tests don't depend on a browser.
 * The released Control exposes no password enrollment endpoint. */
export async function seedDisposableOwner({ project, url, cwd, password, timeoutMs = 30_000 }) {
  const hostDrill = /^knotplane-host-(?:source|target)-[a-z0-9][a-z0-9-]{5,48}$/.test(project)
    && ["source", "destination"].includes(process.env.KNOTPLANE_HOST_DRILL_MODE);
  const composeDrill = /^knotplane-(?:check|e2e)[a-z0-9_-]*$/.test(project) && process.env.KNOTPLANE_E2E === "1";
  if (!(hostDrill || composeDrill) || url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("Fixture owner seeding requires an opted-in loopback test project");
  }
  const args = ["compose", "-p", project];
  const expected = new Set([`127.0.0.1:${url.port || 80}`, `[::1]:${url.port || 80}`]);
  const { stdout } = await exec("docker", [...args, "port", "control", "4310"], { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 });
  const bindings = stdout.trim().split(/\r?\n/);
  if (!bindings.length || !bindings.every((binding) => expected.has(binding))) {
    throw new Error("Fixture Control must publish only the expected loopback port");
  }
  await new Promise((resolve, reject) => {
    const child = spawn("docker", [...args, "exec", "-T", "control", "node", "--input-type=module", "-e", provisionFixture], {
      cwd, stdio: ["pipe", "ignore", "ignore"], timeout: timeoutMs,
    });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error("Could not initialize the disposable fixture owner")));
    child.stdin.on("error", reject);
    child.stdin.end(password);
  });
}
