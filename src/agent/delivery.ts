import { createHash } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dockerRequest, type DockerTransport } from "./docker.ts";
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

export type Route = {
  serviceId: string;
  hostnames: string[];
  port: number;
  target: string;
  certificateResolver?: string;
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

  constructor(docker: DockerTransport) {
    this.docker = docker;
  }

  async pull(image: string): Promise<BuiltImage> {
    validateP0ImageReference(image);
    const reference = splitImageReference(image);
    const output = await dockerRequest(
      this.docker,
      "POST",
      `/images/create?${query(reference)}`,
    );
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

/**
 * The Agent writes one file per service into Traefik's watched directory.
 * Renaming a completed file makes a route update atomic for the writer and
 * retains all existing routes through control-plane restarts.
 */
export class TraefikRoutePublisher {
  private readonly directory: string;
  private readonly propagationGraceMs: number;

  constructor(directory: string, propagationGraceMs = 1_250) {
    this.directory = directory;
    this.propagationGraceMs = propagationGraceMs;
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

  async unpublish(serviceId: string): Promise<void> {
    if (!isUuid(serviceId)) throw new Error("Service ID must be a UUID");
    await rm(this.routePath(serviceId), { force: true });
    await this.waitForPropagation();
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
        ? "\n        certResolver: " + route.certificateResolver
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
    }\n${route.port}\n${route.target}\n${route.certificateResolver ?? ""}`,
  ).digest("hex");
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    .test(value);
}
