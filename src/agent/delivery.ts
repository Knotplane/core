import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { dockerRequest, type DockerTransport } from "./docker.ts";
import {
  type GitHubArchiveReference,
  githubArchiveFiles,
  githubBuildContextFromFiles,
} from "./github-archive.ts";
import { buildDockerfileWithBuildkit, buildWithRailpack, type BuildSecret, type RailpackFile } from "./railpack.ts";
import {
  validateP0GitRef,
  validateP0GitUrl,
  validateP0ImageReference,
  validateP0Subdirectory,
} from "../source-validation.ts";

const hostnamePattern =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export type BuiltImage = {
  image: string;
  imageId: string;
  digest: string | null;
};

export type TrustedGitBuild = {
  repository: string;
  ref: string;
  subdirectory?: string;
  image: string;
};

export type PrivateGitMirrorOptions = {
  directory: string;
  repositories: readonly string[];
  maximumBytes?: number;
};

export type ImageDeliveryOptions = {
  /** Explicit test-only override; production uses the pinned Railpack runner. */
  railpackBuild?: (files: readonly RailpackFile[], image: string, secrets?: readonly BuildSecret[]) => Promise<void>;
  registryCredentials?: readonly RegistryCredential[];
  buildSecrets?: readonly BuildSecret[];
};

/** Registry credentials are process-local Agent configuration, never Service spec. */
export type RegistryCredential = { registry: string; username: string; password: string };

const privateGitRepositoryPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const fullCommitSha = /^[a-f0-9]{40}$/;
const defaultPrivateGitMirrorMaximumBytes = 64 * 1024 * 1024;

export type Route = {
  serviceId: string;
  hostnames: string[];
  port: number;
  target: string;
  certificateResolver?: string;
  dns01PreviewSuffix?: string;
};

function query(parameters: Record<string, string>): string {
  return new URLSearchParams(parameters).toString();
}

export function validateBuild(build: TrustedGitBuild): TrustedGitBuild {
  try {
    const repository = validateP0GitUrl(build.repository);
    const ref = validateP0GitRef(build.ref);
    const subdirectory = validateP0Subdirectory(build.subdirectory);
    const image = validateP0ImageReference(build.image);
    if (ref === undefined) throw new Error("Git ref is invalid");
    return {
      repository,
      ref,
      ...(subdirectory === undefined ? {} : { subdirectory }),
      image,
    };
  } catch (failure) {
    const message = failure instanceof Error
      ? failure.message
      : "Build is invalid";
    if (message.startsWith("Git URL")) {
      throw new Error(
        "Build repository must be a public HTTPS Git URL ending in .git",
      );
    }
    if (message.startsWith("Git ref")) throw new Error("Build ref is invalid");
    if (message.startsWith("Git subdirectory")) {
      throw new Error("Build subdirectory must be a relative repository path");
    }
    if (message === "Image reference is invalid") {
      throw new Error("Build image tag is invalid");
    }
    throw failure;
  }
}

/**
 * Restricts P0B builds to public HTTPS Git remotes. Docker receives the remote
 * context directly, so the control plane never clones a repository or shells
 * out with user supplied values.
 */
export class ImageDelivery {
  private readonly docker: DockerTransport;
  private readonly privateGit: PrivateGitMirrorOptions | null;
  private readonly railpackBuild: (files: readonly RailpackFile[], image: string, secrets?: readonly BuildSecret[]) => Promise<void>;
  private readonly registryCredentials: ReadonlyMap<string, RegistryCredential>;
  private readonly buildSecrets: readonly BuildSecret[];

  constructor(docker: DockerTransport, privateGit?: PrivateGitMirrorOptions, options: ImageDeliveryOptions = {}) {
    this.docker = docker;
    this.privateGit = privateGit ? validatePrivateGitMirrorOptions(privateGit) : null;
    this.railpackBuild = options.railpackBuild ?? buildWithRailpack;
    this.registryCredentials = new Map((options.registryCredentials ?? []).map((credential) => {
      const validated = validateRegistryCredential(credential);
      return [validated.registry, validated] as const;
    }));
    this.buildSecrets = validateBuildSecrets(options.buildSecrets ?? []);
  }

  async pull(image: string): Promise<BuiltImage> {
    validateP0ImageReference(image);
    const reference = splitImageReference(image);
    const path = `/images/create?${query(reference)}`;
    const credential = this.registryCredentials.get(imageRegistry(image));
    let output: unknown;
    if (credential) {
      if (!this.docker.requestWithHeaders)
        throw new Error("Docker transport does not support private registry authentication");
      const response = await this.docker.requestWithHeaders("POST", path, undefined, {
        "x-registry-auth": Buffer.from(JSON.stringify({ username: credential.username, password: credential.password, serveraddress: credential.registry })).toString("base64"),
      });
      if (response.status < 200 || response.status >= 300)
        throw new Error(`Docker registry pull returned ${response.status}`);
      output = response.body;
    } else {
      output = await dockerRequest(this.docker, "POST", path);
    }
    assertStreamSucceeded(output);
    return this.inspect(image);
  }

  async buildFromTrustedGit(input: TrustedGitBuild): Promise<BuiltImage> {
    const build = validateBuild(input);
    const remote = remoteGitContext(build);
    const output = await dockerRequest(
      this.docker,
      "POST",
      `/build?${query({ t: build.image, remote, pull: "true", rm: "true" })}`,
    );
    assertStreamSucceeded(output);
    return this.inspect(build.image);
  }

  /**
   * Builds a commit-pinned archive prepared by the host operator. The Docker
   * daemon sees only a verified tar context. It receives neither a Git URL nor
   * credentials that could fetch a private repository.
   */
  async buildFromApprovedPrivateGit(input: TrustedGitBuild): Promise<BuiltImage> {
    if (!this.privateGit) throw new Error("Private Git mirror is not configured");
    const build = validatePrivateGitBuild(input, this.privateGit);
    const archive = await privateGitArchive(this.privateGit, build);
    if (!this.docker.requestBuffer)
      throw new Error("Docker transport does not support private Git archive builds");
    const output = await this.docker.requestBuffer(
      "POST",
      `/build?${query({ t: build.image, pull: "true", rm: "true" })}`,
      archive,
      "application/x-tar",
      8 * 1024 * 1024,
    );
    if (output.status < 200 || output.status >= 300)
      throw new Error(`Docker build returned ${output.status}`);
    assertStreamSucceeded(output.body.toString("utf8"));
    return this.inspect(build.image);
  }

  /**
   * Builds a commit-pinned GitHub App archive staged by Control. The Agent
   * sees only a digest-bound, rootless build context and cannot use the App
   * token or GitHub's expiring download URL.
   */
  async buildFromGitHubArchive(
    input: TrustedGitBuild,
    archiveDirectory: string,
    archive: GitHubArchiveReference,
  ): Promise<BuiltImage> {
    const build = validateGitHubArchiveBuild(input);
    const files = await githubArchiveFiles(archiveDirectory, archive, build.subdirectory);
    const dockerfile = selectDockerfile(files);
    if (dockerfile) {
      if (this.buildSecrets.length > 0) {
        await buildDockerfileWithBuildkit(files, build.image, this.buildSecrets);
        return this.inspect(build.image);
      }
      const context = githubBuildContextFromFiles(files);
      validateTarContext(context);
      if (!this.docker.requestBuffer)
        throw new Error("Docker transport does not support GitHub archive builds");
      const output = await this.docker.requestBuffer(
        "POST",
        `/build?${query({ t: build.image, pull: "true", rm: "true", ...(dockerfile === "dockerfile" ? { dockerfile } : {}) })}`,
        context,
        "application/x-tar",
        8 * 1024 * 1024,
      );
      if (output.status < 200 || output.status >= 300)
        throw new Error(`Docker build returned ${output.status}`);
      assertStreamSucceeded(output.body.toString("utf8"));
    } else {
      await this.railpackBuild(files, build.image, this.buildSecrets);
    }
    return this.inspect(build.image);
  }

  usesApprovedPrivateGit(repository: string): boolean {
    if (!this.privateGit) return false;
    try {
      return this.privateGit.repositories.includes(githubRepository(repository));
    } catch {
      return false;
    }
  }

  scoped(options: Pick<ImageDeliveryOptions, "registryCredentials" | "buildSecrets">): ImageDelivery {
    return new ImageDelivery(this.docker, this.privateGit ?? undefined, options);
  }

  async inspect(image: string): Promise<BuiltImage> {
    const result = await dockerRequest(
      this.docker,
      "GET",
      `/images/${encodeURIComponent(image)}/json`,
    ) as {
      Id?: unknown;
      RepoDigests?: unknown;
    };
    if (typeof result.Id !== "string") {
      throw new Error("Docker did not return an image ID");
    }
    const digest = Array.isArray(result.RepoDigests) &&
        typeof result.RepoDigests[0] === "string"
      ? result.RepoDigests[0]
      : null;
    return { image, imageId: result.Id, digest };
  }
}

function imageRegistry(image: string): string {
  const first = image.split("/", 1)[0] ?? "";
  return first.includes(".") || first.includes(":") || first === "localhost" ? first.toLowerCase() : "docker.io";
}

function validateRegistryCredential(value: RegistryCredential): RegistryCredential {
  if (!value || typeof value.registry !== "string" || !/^(?:localhost|[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)(?::[0-9]{1,5})?$/i.test(value.registry) ||
    typeof value.username !== "string" || value.username.length < 1 || value.username.length > 256 || /[\0\r\n]/.test(value.username) ||
    typeof value.password !== "string" || value.password.length < 1 || value.password.length > 4096 || /[\0\r\n]/.test(value.password))
    throw new Error("Private registry credentials are invalid");
  return { registry: value.registry.toLowerCase(), username: value.username, password: value.password };
}

function validateBuildSecrets(value: readonly BuildSecret[]): BuildSecret[] {
  if (!Array.isArray(value) || value.length > 32) throw new Error("Build secrets are invalid");
  const output = value.map((secret) => {
    if (!secret || typeof secret.id !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,62}$/.test(secret.id) ||
      typeof secret.value !== "string" || secret.value.length < 1 || secret.value.length > 16_384 || /\0/.test(secret.value))
      throw new Error("Build secrets are invalid");
    return { id: secret.id, value: secret.value };
  });
  if (new Set(output.map((secret) => secret.id)).size !== output.length) throw new Error("Build secrets must use unique IDs");
  return output;
}

type SecretPolicyFile = {
  registries?: Array<{ serviceId: string; registry: string; usernameFile: string; passwordFile: string }>;
  buildSecrets?: Array<{ serviceId: string; id: string; file: string }>;
};

/**
 * Loads only an operator-mounted, mode-0600 policy file. Each credential and
 * BuildKit secret is resolved for one service ID, so a service cannot borrow a
 * different service's registry identity or build secret.
 */
export class AgentSecretPolicy {
  private readonly registries = new Map<string, RegistryCredential[]>();
  private readonly secrets = new Map<string, BuildSecret[]>();

  constructor(value: SecretPolicyFile) {
    const registries = value.registries ?? [];
    const secrets = value.buildSecrets ?? [];
    if (!Array.isArray(registries) || !Array.isArray(secrets) || registries.length > 100 || secrets.length > 100)
      throw new Error("Agent secret policy is invalid");
    for (const item of registries) {
      if (!item || !uuidServiceId(item.serviceId) || typeof item.registry !== "string" || typeof item.usernameFile !== "string" || typeof item.passwordFile !== "string")
        throw new Error("Agent secret policy is invalid");
      const credential = validateRegistryCredential({ registry: item.registry, username: readSecretFile(item.usernameFile), password: readSecretFile(item.passwordFile) });
      const entries = this.registries.get(item.serviceId) ?? [];
      if (entries.some((entry) => entry.registry === credential.registry)) throw new Error("Agent secret policy has duplicate service registry credentials");
      entries.push(credential); this.registries.set(item.serviceId, entries);
    }
    for (const item of secrets) {
      if (!item || !uuidServiceId(item.serviceId) || typeof item.id !== "string" || typeof item.file !== "string")
        throw new Error("Agent secret policy is invalid");
      const entries = this.secrets.get(item.serviceId) ?? [];
      if (entries.some((entry) => entry.id === item.id)) throw new Error("Agent secret policy has duplicate build secret IDs");
      entries.push({ id: item.id, value: readSecretFile(item.file, true) }); this.secrets.set(item.serviceId, entries);
    }
    for (const values of this.secrets.values()) validateBuildSecrets(values);
  }

  credentials(serviceId: string): readonly RegistryCredential[] { return this.registries.get(serviceId) ?? []; }
  buildSecrets(serviceId: string): readonly BuildSecret[] { return this.secrets.get(serviceId) ?? []; }
}

export function secretPolicyFromEnvironment(environment: NodeJS.ProcessEnv = process.env): AgentSecretPolicy | null {
  const file = environment.KNOTPLANE_AGENT_SECRET_POLICY_FILE;
  if (!file) return null;
  const raw = readSecretFile(file, true);
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("KNOTPLANE_AGENT_SECRET_POLICY_FILE is invalid"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("KNOTPLANE_AGENT_SECRET_POLICY_FILE is invalid");
  return new AgentSecretPolicy(value as SecretPolicyFile);
}

function uuidServiceId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function readSecretFile(file: string, preserveTrailingNewline = false): string {
  if (!isAbsolute(file)) throw new Error("Agent secret policy files must use absolute paths");
  const metadata = lstatSync(file);
  if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0 || metadata.size < 1 || metadata.size > 16_384)
    throw new Error("Agent secret policy file permissions are invalid");
  const checked = statSync(file);
  if (!checked.isFile() || checked.dev !== metadata.dev || checked.ino !== metadata.ino)
    throw new Error("Agent secret policy file changed during validation");
  const value = readFileSync(file, "utf8");
  if (value.includes("\0")) throw new Error("Agent secret policy file is invalid");
  return preserveTrailingNewline ? value : value.replace(/\r?\n$/, "");
}

function selectDockerfile(files: readonly RailpackFile[]): "Dockerfile" | "dockerfile" | null {
  if (files.some((file) => file.path === "Dockerfile")) return "Dockerfile";
  if (files.some((file) => file.path === "dockerfile")) return "dockerfile";
  return null;
}

/** Docker build and pull endpoints can put errors inside a 200 JSON-lines stream or one JSON object. */
export function assertStreamSucceeded(output: unknown): void {
  const events = typeof output === "string" ? output.split("\n") : [output];
  for (const event of events) {
    if (typeof event === "string" && !event.trim()) continue;
    try {
      const parsed = typeof event === "string"
        ? JSON.parse(event) as unknown
        : event;
      const record = parsed !== null && typeof parsed === "object"
        ? parsed as { error?: unknown; errorDetail?: { message?: unknown } }
        : {};
      const message = typeof record.error === "string"
        ? record.error
        : record.errorDetail?.message;
      if (typeof message === "string" && message) {
        throw new Error(message.slice(0, 2_000));
      }
    } catch (error) {
      if (typeof event === "string" && error instanceof SyntaxError) continue;
      throw error;
    }
  }
}

function splitImageReference(image: string): Record<string, string> {
  const digestIndex = image.indexOf("@sha256:");
  if (digestIndex >= 0) {
    return {
      fromImage: image.slice(0, digestIndex),
      tag: image.slice(digestIndex + 1),
    };
  }
  const lastSlash = image.lastIndexOf("/");
  const lastColon = image.lastIndexOf(":");
  if (lastColon > lastSlash) {
    return {
      fromImage: image.slice(0, lastColon),
      tag: image.slice(lastColon + 1),
    };
  }
  return { fromImage: image, tag: "latest" };
}

export function remoteGitContext(build: TrustedGitBuild): string {
  const validated = validateBuild(build);
  return `${validated.repository}#${validated.ref}${
    validated.subdirectory ? `:${validated.subdirectory}` : ""
  }`;
}

export function privateGitMirrorOptionsFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): PrivateGitMirrorOptions | undefined {
  const directory = environment.KNOTPLANE_PRIVATE_GIT_MIRROR_DIRECTORY;
  const rawRepositories = environment.KNOTPLANE_PRIVATE_GIT_REPOSITORIES;
  if (!directory && !rawRepositories) return undefined;
  if (!directory || !rawRepositories)
    throw new Error("Private Git mirror requires both directory and approved repositories");
  const maximumRaw = environment.KNOTPLANE_PRIVATE_GIT_MIRROR_MAX_BYTES;
  if (maximumRaw !== undefined && !/^[1-9][0-9]*$/.test(maximumRaw))
    throw new Error("Private Git mirror maximum bytes is invalid");
  const maximumBytes = maximumRaw === undefined
    ? undefined
    : Number.parseInt(maximumRaw, 10);
  return validatePrivateGitMirrorOptions({
    directory,
    repositories: rawRepositories.split(",").map((item) => item.trim()).filter(Boolean),
    ...(maximumBytes === undefined ? {} : { maximumBytes }),
  });
}

function validatePrivateGitMirrorOptions(options: PrivateGitMirrorOptions): PrivateGitMirrorOptions {
  if (typeof options.directory !== "string" || !options.directory || !isAbsolute(options.directory))
    throw new Error("Private Git mirror directory must be an absolute path");
  const repositories = [...new Set(options.repositories.map((item) => item.toLowerCase()))];
  if (repositories.length === 0 || repositories.length > 100 || repositories.some((item) => !privateGitRepositoryPattern.test(item)))
    throw new Error("Private Git approved repositories are invalid");
  const maximumBytes = options.maximumBytes ?? defaultPrivateGitMirrorMaximumBytes;
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > 1024 * 1024 * 1024)
    throw new Error("Private Git mirror maximum bytes is invalid");
  return { directory: resolve(options.directory), repositories, maximumBytes };
}

function githubRepository(repository: string): string {
  let url: URL;
  try {
    url = new URL(repository);
  } catch {
    throw new Error("Private Git repository must be a GitHub HTTPS URL");
  }
  const parts = url.pathname.replace(/^\/+/, "").split("/");
  if (
    url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com" ||
    url.username || url.password || url.port || url.search || url.hash ||
    parts.length !== 2 || !parts[1]?.endsWith(".git")
  ) throw new Error("Private Git repository must be a GitHub HTTPS URL");
  const name = parts[1].slice(0, -4);
  const canonical = `${parts[0]}/${name}`.toLowerCase();
  if (!privateGitRepositoryPattern.test(canonical))
    throw new Error("Private Git repository must be a GitHub HTTPS URL");
  return canonical;
}

function validatePrivateGitBuild(
  input: TrustedGitBuild,
  options: PrivateGitMirrorOptions,
): TrustedGitBuild {
  const build = validateBuild(input);
  const repository = githubRepository(build.repository);
  if (!options.repositories.includes(repository))
    throw new Error("Private Git repository is not approved by the operator");
  if (!fullCommitSha.test(build.ref))
    throw new Error("Private Git builds require a full immutable commit SHA");
  if (build.subdirectory?.includes("//"))
    throw new Error("Private Git subdirectory must be canonical");
  if (build.subdirectory === "__root__")
    throw new Error("Private Git subdirectory is reserved");
  return { ...build, ref: build.ref.toLowerCase() };
}

function validateGitHubArchiveBuild(input: TrustedGitBuild): TrustedGitBuild {
  const build = validateBuild(input);
  githubRepository(build.repository);
  if (!fullCommitSha.test(build.ref))
    throw new Error("GitHub App builds require a full immutable commit SHA");
  if (build.subdirectory?.includes("//"))
    throw new Error("GitHub App build subdirectory must be canonical");
  return { ...build, ref: build.ref.toLowerCase() };
}

function archiveRelativePath(build: TrustedGitBuild): string {
  const directory = build.subdirectory ? build.subdirectory.split("/") : ["__root__"];
  return join(...directory) + ".tar";
}

async function privateGitArchive(
  options: PrivateGitMirrorOptions,
  build: TrustedGitBuild,
): Promise<Buffer> {
  const repository = githubRepository(build.repository);
  const rootMetadata = await lstat(options.directory).catch(() => {
    throw new Error("Private Git mirror directory is unavailable");
  });
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink())
    throw new Error("Private Git mirror directory must be a non-symlink directory");
  const root = await realpath(options.directory);
  const candidate = resolve(root, repository, build.ref, archiveRelativePath(build));
  const fromRoot = relative(root, candidate);
  if (!fromRoot || fromRoot.startsWith("..") || fromRoot.includes("/../"))
    throw new Error("Private Git archive path is invalid");
  const metadata = await lstat(candidate).catch(() => {
    throw new Error("Private Git archive is unavailable for this commit");
  });
  if (!metadata.isFile() || metadata.isSymbolicLink())
    throw new Error("Private Git archive must be a regular file");
  if (metadata.size < 1 || metadata.size > options.maximumBytes!)
    throw new Error("Private Git archive exceeds the configured size limit");
  const actual = await realpath(candidate);
  const actualRelative = relative(root, actual);
  if (actualRelative.startsWith("..") || actualRelative === "")
    throw new Error("Private Git archive escapes the mirror directory");
  const archive = await readFile(actual);
  if (archive.length !== metadata.size || archive.length > options.maximumBytes!)
    throw new Error("Private Git archive changed or exceeds the configured size limit");
  validateTarContext(archive);
  return archive;
}

function tarField(header: Buffer, start: number, length: number): string {
  return header.subarray(start, start + length).toString("utf8").replace(/\0.*$/, "").trim();
}

function tarSize(header: Buffer): number {
  const raw = tarField(header, 124, 12);
  if (!/^[0-7]*$/.test(raw)) throw new Error("Private Git archive has an invalid tar size");
  const value = Number.parseInt(raw || "0", 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Private Git archive has an invalid tar size");
  return value;
}

function safeTarPath(value: string): boolean {
  return value.length > 0 && !value.startsWith("/") && !value.split("/").some((part) => part === "" || part === "." || part === "..");
}

/** Reject links and non-USTAR extensions before forwarding a context to Docker. */
export function validateTarContext(archive: Buffer): void {
  if (archive.length < 1024 || archive.length % 512 !== 0)
    throw new Error("Private Git archive is not a complete tar stream");
  let offset = 0;
  let entries = 0;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((value) => value === 0)) {
      if (!archive.subarray(offset + 512).every((value) => value === 0))
        throw new Error("Private Git archive has trailing data");
      break;
    }
    const name = tarField(header, 0, 100);
    const prefix = tarField(header, 345, 155);
    const path = prefix ? `${prefix}/${name}` : name;
    const type = String.fromCharCode(header[156]! || 0);
    if (!safeTarPath(path) || !["\0", "0", "5"].includes(type))
      throw new Error("Private Git archive contains an unsafe entry");
    const size = tarSize(header);
    const blocks = Math.ceil(size / 512);
    const next = offset + 512 + blocks * 512;
    if (next > archive.length) throw new Error("Private Git archive is truncated");
    entries += 1;
    offset = next;
  }
  if (entries === 0) throw new Error("Private Git archive is empty");
}

/**
 * The Agent writes one file per service into Traefik's watched directory.
 * Renaming a completed file makes a route update atomic for the writer and
 * retains all existing routes through control-plane restarts.
 */
export class TraefikRoutePublisher {
  private readonly directory: string;
  private readonly propagationGraceMs: number;
  private readonly dns01PreviewSuffix: string | null;

  constructor(directory: string, propagationGraceMs = 1_250, dns01PreviewSuffix = process.env.KNOTPLANE_DNS01_PREVIEW_SUFFIX) {
    this.directory = directory;
    this.propagationGraceMs = propagationGraceMs;
    this.dns01PreviewSuffix = dns01PreviewSuffix ? normalizePreviewSuffix(dns01PreviewSuffix) : null;
  }

  async publish(route: Route): Promise<void> {
    this.validateRoute(route);
    await mkdir(this.directory, { recursive: true, mode: 0o750 });
    const target = this.routePath(route.serviceId);
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, this.toYaml(route), {
      encoding: "utf8",
      mode: 0o640,
    });
    await rename(temporary, target);
    await this.waitForPropagation();
  }

  async unpublish(serviceId: string, waitForPropagation = true): Promise<void> {
    if (!isUuid(serviceId)) throw new Error("Service ID must be a UUID");
    await rm(this.routePath(serviceId), { force: true });
    if (waitForPropagation) await this.waitForPropagation();
  }

  private routePath(serviceId: string): string {
    return join(this.directory, `service-${serviceId}.yml`);
  }

  /**
   * Traefik's file provider observes route files asynchronously. This grace
   * period reduces cutover 502s before the reconciler drains the old revision.
   * It cannot guarantee zero-downtime across a stopped process or proxy fault.
   */
  private async waitForPropagation(): Promise<void> {
    if (this.propagationGraceMs <= 0) return;
    await new Promise<void>((resolve) =>
      setTimeout(resolve, this.propagationGraceMs)
    );
  }

  private validateRoute(route: Route): void {
    if (!isUuid(route.serviceId)) throw new Error("Service ID must be a UUID");
    if (
      !Array.isArray(route.hostnames) || route.hostnames.length === 0 ||
      route.hostnames.length > 20
    ) throw new Error("A route needs between one and twenty hostnames");
    if (
      new Set(route.hostnames.map((hostname) => hostname.toLowerCase()))
        .size !== route.hostnames.length
    ) throw new Error("Route hostnames must be unique");
    if (
      route.hostnames.some((hostname) =>
        !hostnamePattern.test(hostname) ||
        hostname.toLowerCase() === "localhost"
      )
    ) throw new Error("Route hostname is invalid");
    if (!Number.isInteger(route.port) || route.port < 1 || route.port > 65535) {
      throw new Error("Route port is invalid");
    }
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(route.target)) {
      throw new Error("Route target is invalid");
    }
    if (
      route.certificateResolver !== undefined &&
      !/^[a-z][a-z0-9-]{0,62}$/i.test(route.certificateResolver)
    ) throw new Error("Certificate resolver is invalid");
    if (route.dns01PreviewSuffix !== undefined && route.dns01PreviewSuffix !== this.dns01PreviewSuffix)
      throw new Error("DNS-01 route scope is invalid");
    if (this.dns01PreviewSuffix && route.certificateResolver && route.hostnames.some((hostname) => !hostname.toLowerCase().endsWith(`.${this.dns01PreviewSuffix}`)))
      throw new Error("DNS-01 hosts must stay under the configured preview suffix");
  }

  private toYaml(route: Route): string {
    const name = `service-${route.serviceId.replaceAll("-", "")}`;
    const upstream = `http://${route.target}:${route.port}`;
    const rule = route.hostnames.map((hostname) =>
      `Host(\`${hostname.toLowerCase()}\`)`
    ).join(" || ");
    return [
      "http:",
      "  routers:",
      `    ${name}:`,
      `      rule: \"${rule}\"`,
      "      entryPoints:",
      "        - websecure",
      "      service: " + name,
      "      tls:" +
      (route.certificateResolver
        ? "\n        certResolver: " + route.certificateResolver + (this.dns01PreviewSuffix ? `\n        domains:\n          - main: ${this.dns01PreviewSuffix}\n            sans:\n              - '*.${this.dns01PreviewSuffix}'` : "")
        : " {}"),
      "  services:",
      `    ${name}:`,
      "      loadBalancer:",
      "        passHostHeader: true",
      "        servers:",
      `          - url: \"${upstream}\"`,
      "",
    ].join("\n");
  }
}

export function routeFingerprint(route: Route): string {
  return createHash("sha256").update(
    `${route.serviceId}\n${
      route.hostnames.map((hostname) => hostname.toLowerCase()).sort().join(
        "\n",
      )
    }\n${route.port}\n${route.target}\n${route.certificateResolver ?? ""}\n${route.dns01PreviewSuffix ?? ""}`,
  ).digest("hex");
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    .test(value);
}

function normalizePreviewSuffix(value: string): string {
  const normalized = value.toLowerCase().replace(/^\.+|\.+$/g, "");
  if (!hostnamePattern.test(normalized) || normalized === "localhost")
    throw new Error("KNOTPLANE_DNS01_PREVIEW_SUFFIX is invalid");
  return normalized;
}
