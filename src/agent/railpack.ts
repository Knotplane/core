import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { validateP0ImageReference } from "../source-validation.ts";

const execFileAsync = promisify(execFile);
const railpackPath = "/usr/local/bin/railpack";
const dockerPath = "/usr/local/bin/docker";
const buildxPath = "/usr/local/lib/docker/cli-plugins/docker-buildx";
const frontend = "ghcr.io/railwayapp/railpack-frontend@sha256:b496b103f716c43992c61bb525411f505942136811c336b30329421a038a59ef";
const maximumFiles = 10_000;
const maximumFileBytes = 16 * 1024 * 1024;
const maximumContextBytes = 64 * 1024 * 1024;
const maximumPlanBytes = 2 * 1024 * 1024;
const timeoutMs = 10 * 60_000;
const maximumOutputBytes = 1024 * 1024;

export type RailpackFile = {
  path: string;
  mode: number;
  body: Buffer;
};

export type RailpackTestCommand = {
  file: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  timeout: number;
  maxBuffer: number;
};

export type RailpackTestCommandRunner = (command: RailpackTestCommand) => Promise<void>;

let testCommandRunner: RailpackTestCommandRunner | undefined;

/** Explicit test-only command injection. Production always uses fixed binaries. */
export function setRailpackCommandRunnerForTests(runner: RailpackTestCommandRunner | undefined): () => void {
  const previous = testCommandRunner;
  testCommandRunner = runner;
  return () => { testCommandRunner = previous; };
}

/**
 * Builds a rootless, already-authorized GitHub App source snapshot through
 * Railpack's pinned BuildKit frontend. It never shells out or inherits the
 * Agent's credentials, SSH configuration, or environment.
 */
export async function buildWithRailpack(files: readonly RailpackFile[], image: string): Promise<void> {
  validateImage(image);
  const sourceFiles = validateFiles(files);
  if (!testCommandRunner) await assertTrustedTools();

  const root = await mkdtemp(join(tmpdir(), "knotplane-railpack-"));
  const sourceDirectory = join(root, "source");
  const planPath = join(root, "railpack-plan.json");
  const dockerConfig = join(root, "docker-config");
  try {
    await mkdir(sourceDirectory, { mode: 0o700 });
    await mkdir(dockerConfig, { mode: 0o700 });
    for (const file of sourceFiles) {
      const target = join(sourceDirectory, file.path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, file.body, { mode: file.mode & 0o777, flag: "wx" });
    }

    const environment = { PATH: "/usr/local/bin:/usr/bin:/bin", DOCKER_CONFIG: dockerConfig };
    await run({
      file: railpackPath,
      args: ["prepare", sourceDirectory, "--plan-out", planPath, "--hide-pretty-plan"],
      cwd: root,
      env: environment,
      timeout: timeoutMs,
      maxBuffer: maximumOutputBytes,
    }, "Railpack preparation failed");
    await assertPlan(planPath);
    await run({
      file: dockerPath,
      args: [
        "buildx", "build", "--load", "--progress=plain", "--shm-size=64m",
        "--ulimit", "nofile=1024:1024", "--ulimit", "nproc=256:256",
        "--build-arg", `BUILDKIT_SYNTAX=${frontend}`,
        "-f", planPath, "-t", image, sourceDirectory,
      ],
      cwd: root,
      env: environment,
      timeout: timeoutMs,
      maxBuffer: maximumOutputBytes,
    }, "Railpack build failed");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
  }
}

function validateImage(image: string): void {
  try {
    if (image.length > 255) throw new Error("too long");
    validateP0ImageReference(image);
  } catch {
    throw new Error("Railpack image reference is invalid");
  }
}

function validateFiles(files: readonly RailpackFile[]): RailpackFile[] {
  if (!Array.isArray(files) || files.length === 0 || files.length > maximumFiles)
    throw new Error("Railpack build source is invalid");
  const paths = new Set<string>();
  let total = 0;
  const output: RailpackFile[] = [];
  for (const file of files) {
    if (!file || typeof file.path !== "string" || !Buffer.isBuffer(file.body) ||
      !Number.isSafeInteger(file.mode) || file.mode < 0 || (file.mode & ~0o100777) !== 0)
      throw new Error("Railpack build source is invalid");
    const parts = safeRelativePath(file.path);
    if (!parts || paths.has(file.path)) throw new Error("Railpack build source is invalid");
    paths.add(file.path);
    total += file.body.length;
    if (file.body.length > maximumFileBytes || total > maximumContextBytes)
      throw new Error("Railpack build source exceeds the configured size limit");
    if (isExcluded(parts)) continue;
    output.push({ path: file.path, mode: file.mode, body: file.body });
  }
  for (const path of paths) {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      if (paths.has(parts.slice(0, index).join("/")))
        throw new Error("Railpack build source has path collisions");
    }
  }
  if (output.length === 0) throw new Error("Railpack build source has no eligible files");
  if (output.some((file) => file.path === "Dockerfile" || file.path === "dockerfile"))
    throw new Error("Railpack build source must not include a Dockerfile");
  return output;
}

function safeRelativePath(value: string): string[] | null {
  if (value.length === 0 || Buffer.byteLength(value, "utf8") > 240 || value.startsWith("/") || value.includes("\\") || value.includes("\0")) return null;
  const parts = value.split("/");
  if (parts.some((part) => part.length === 0 || part === "." || part === ".." || Buffer.byteLength(part, "utf8") > 255)) return null;
  return parts;
}

function isExcluded(parts: readonly string[]): boolean {
  const basename = parts.at(-1)!;
  return parts.some((part) => part === ".git" || part === ".ssh" || part.startsWith(".env")) ||
    [".npmrc", ".netrc", "id_rsa", "id_ed25519"].includes(basename) || /\.(?:key|pem|p12|pfx)$/i.test(basename);
}

async function assertTrustedTools(): Promise<void> {
  for (const path of [railpackPath, dockerPath, buildxPath]) {
    const metadata = await lstat(path).catch(() => null);
    if (!metadata || !metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o111) === 0)
      throw new Error("Railpack builder is unavailable");
  }
}

async function assertPlan(path: string): Promise<void> {
  const metadata = await lstat(path).catch(() => null);
  if (!metadata || !metadata.isFile() || metadata.isSymbolicLink() || metadata.size < 1 || metadata.size > maximumPlanBytes)
    throw new Error("Railpack did not create a valid build plan");
}

async function run(command: RailpackTestCommand, message: string): Promise<void> {
  try {
    if (testCommandRunner) await testCommandRunner(command);
    else await execFileAsync(command.file, [...command.args], {
      cwd: command.cwd,
      env: command.env,
      timeout: command.timeout,
      maxBuffer: command.maxBuffer,
      windowsHide: true,
    });
  } catch {
    throw new Error(message);
  }
}
