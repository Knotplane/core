import type { ServiceExposure, ServiceSpec } from "./types.ts";
import { rpcBindings, rpcContract } from "./rpc-contract.ts";
import {
  validateP0GitRef,
  validateP0GitUrl,
  validateP0ImageReference,
  validateP0Subdirectory,
} from "../source-validation.ts";

const domainPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const preDeployMaximumArguments = 64;
const preDeployMaximumArgumentLength = 1_024;
const preDeployMaximumTotalLength = 8_192;
const volumeNamePattern = /^[a-z][a-z0-9-]{0,62}$/;
const mountPathPattern = /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;

export function serviceSpec(body: Record<string, unknown>, logicalBindings = false): ServiceSpec | null {
  const kind = body.kind === undefined ? "bot" : body.kind;
  if (kind !== "web" && kind !== "bot" && kind !== "job") return null;
  let image: string | undefined;
  if (body.image !== undefined) {
    try { image = validateP0ImageReference(body.image); } catch { return null; }
  }
  const gitValue = body.git;
  const git = gitValue && typeof gitValue === "object" && !Array.isArray(gitValue) ? gitValue as Record<string, unknown> : null;
  if ((body.image === undefined ? 0 : 1) + (body.git === undefined ? 0 : 1) !== 1 || (body.git !== undefined && !git)) return null;
  let source: ServiceSpec["source"];
  if (image) source = { kind: "image", image };
  else {
    try {
      source = { kind: "git", url: validateP0GitUrl(git?.url), ...(validateP0GitRef(git?.ref) === undefined ? {} : { ref: validateP0GitRef(git?.ref) }), ...(validateP0Subdirectory(git?.subdirectory) === undefined ? {} : { subdirectory: validateP0Subdirectory(git?.subdirectory) }) };
    } catch { return null; }
  }
  const port = body.port === undefined ? undefined : body.port;
  if (port !== undefined && (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65_535)) return null;
  if (kind === "web" && port === undefined) return null;
  if ((kind === "bot" || kind === "job") && (port !== undefined || body.domains !== undefined)) return null;
  const domains = body.domains === undefined ? [] : Array.isArray(body.domains) ? body.domains : null;
  if (!domains || domains.length > 20) return null;
  const validatedDomains = domains.map((domain) => typeof domain === "string" ? domain.toLowerCase() : "");
  if (validatedDomains.some((domain) => !domainPattern.test(domain)) || new Set(validatedDomains).size !== validatedDomains.length) return null;
  const exposure = serviceExposure(body.exposure, kind, validatedDomains);
  if (exposure === null) return null;
  const variables = objectOfStrings(body.variables, 100, 8_192);
  const bindings = objectOfStrings(body.bindings, 100, logicalBindings ? 63 : 36);
  const links = body.links === undefined ? undefined : objectOfStrings(body.links, 100, 63);
  const rpc = body.rpc === undefined ? undefined : rpcContract(body.rpc, kind, port as number | undefined);
  const configuredRpcBindings = body.rpcBindings === undefined ? undefined : rpcBindings(body.rpcBindings);
  if (!variables || !bindings || links === null || (kind === "job" && (body.rpc !== undefined || body.rpcBindings !== undefined || links !== undefined)) || (body.rpc !== undefined && !rpc) || (body.rpcBindings !== undefined && !configuredRpcBindings) ||
    ["KNOTPLANE_BINDINGS", "KNOTPLANE_RPC"].some((name) => name in variables || name in bindings || Boolean(links && name in links) || Boolean(configuredRpcBindings && name in configuredRpcBindings)) ||
    Object.keys(bindings).some((name) => name in variables || Boolean(links && name in links) || Boolean(configuredRpcBindings && name in configuredRpcBindings)) ||
    Object.keys(links ?? {}).some((name) => name in variables || Boolean(configuredRpcBindings && name in configuredRpcBindings))) return null;
  const validBinding = logicalBindings ? /^[a-z][a-z0-9-]{0,62}$/ : /^[0-9a-f-]{36}$/;
  if (Object.values(bindings).some((id) => !validBinding.test(id))) return null;
  if (links && Object.values(links).some((service) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(service))) return null;
  const preDeploy = preDeployCommand(body.preDeploy);
  if (preDeploy === null) return null;
  const command = body.command === undefined ? undefined : preDeployCommand(body.command);
  if (command === null || (kind === "job" && (!command || preDeploy !== undefined)) || (kind !== "job" && command !== undefined)) return null;
  const volumes = serviceVolumes(body.volumes);
  if (volumes === null) return null;
  const normalizedVolumes = volumes ?? [];
  const limitsValue = body.limits === undefined ? {} : body.limits;
  if (!limitsValue || typeof limitsValue !== "object" || Array.isArray(limitsValue)) return null;
  const limitsInput = limitsValue as Record<string, unknown>;
  const limits: ServiceSpec["limits"] = {};
  if (limitsInput.cpu !== undefined && (typeof limitsInput.cpu !== "number" || !Number.isFinite(limitsInput.cpu) || limitsInput.cpu <= 0 || limitsInput.cpu > 64)) return null;
  if (limitsInput.memoryMB !== undefined && (!Number.isInteger(limitsInput.memoryMB) || (limitsInput.memoryMB as number) < 16 || (limitsInput.memoryMB as number) > 1_048_576)) return null;
  if (limitsInput.pids !== undefined && (!Number.isInteger(limitsInput.pids) || (limitsInput.pids as number) < 16 || (limitsInput.pids as number) > 1_000_000)) return null;
  if (typeof limitsInput.cpu === "number") limits.cpu = limitsInput.cpu;
  if (typeof limitsInput.memoryMB === "number") limits.memoryMB = limitsInput.memoryMB;
  if (typeof limitsInput.pids === "number") limits.pids = limitsInput.pids;
  return { source, kind, ...(port === undefined ? {} : { port: port as number }), domains: validatedDomains, ...(exposure ? { exposure } : {}), variables, bindings, ...(links === undefined ? {} : { links }), ...(preDeploy === undefined ? {} : { preDeploy }), ...(command ? { command } : {}), ...(rpc ? { rpc } : {}), ...(configuredRpcBindings ? { rpcBindings: configuredRpcBindings } : {}), ...(normalizedVolumes.length ? { volumes: normalizedVolumes } : {}), limits };
}

export function serviceExposure(value: unknown, kind: ServiceSpec["kind"], domains: string[]): ServiceExposure | undefined | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) || kind !== "web") return null;
  const input = value as Record<string, unknown>;
  if (input.kind === "traefik" || input.kind === "cloudflare") {
    if (Object.keys(input).length !== 1 || (input.kind === "traefik" && domains.length === 0)) return null;
    return { kind: input.kind };
  }
  if (input.kind !== "direct" || domains.length !== 0 || !Number.isInteger(input.hostPort) || (input.hostPort as number) < 1 || (input.hostPort as number) > 65_535) return null;
  const bindAddress = input.bindAddress === undefined ? "127.0.0.1" : input.bindAddress;
  if (typeof bindAddress !== "string" || !isIpv4(bindAddress) || Object.keys(input).some((key) => key !== "kind" && key !== "hostPort" && key !== "bindAddress")) return null;
  return { kind: "direct", hostPort: input.hostPort as number, bindAddress };
}

function isIpv4(value: string): boolean {
  const parts = value.split(".");
  return parts.length === 4 && parts.every((part) => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255);
}

/** Host paths and anonymous volumes are excluded so the Agent owns lifecycle. */
export function serviceVolumes(value: unknown): ServiceSpec["volumes"] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) return null;
  const output: NonNullable<ServiceSpec["volumes"]> = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const input = item as Record<string, unknown>;
    if (typeof input.name !== "string" || !volumeNamePattern.test(input.name) ||
      typeof input.mountPath !== "string" || !mountPathPattern.test(input.mountPath) ||
      input.mountPath === "/" || input.mountPath.includes("//") ||
      (input.readOnly !== undefined && typeof input.readOnly !== "boolean")) return null;
    output.push({ name: input.name, mountPath: input.mountPath, ...(input.readOnly ? { readOnly: true } : {}) });
  }
  if (new Set(output.map((item) => item.name)).size !== output.length ||
    new Set(output.map((item) => item.mountPath)).size !== output.length) return null;
  return output;
}

/** Validates an argv declaration without permitting a shell expression. */
export function preDeployCommand(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined;
  // An empty array deliberately clears a previously configured hook. It is
  // normalized away before a revision is persisted or sent to the agent.
  if (!Array.isArray(value) || value.length > preDeployMaximumArguments) return null;
  if (value.some((part) => typeof part !== "string" || part.length === 0 || part.length > preDeployMaximumArgumentLength || /[\0\r\n]/.test(part))) return null;
  if (value.length === 0) return [];
  const command = value as string[];
  if (!command[0]?.trim() || command.reduce((total, part) => total + part.length, 0) > preDeployMaximumTotalLength) return null;
  return [...command];
}

function objectOfStrings(value: unknown, maximumEntries: number, maximumLength: number): Record<string, string> | null {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > maximumEntries) return null;
  const output: Record<string, string> = {};
  for (const [key, item] of entries) {
    if (!/^[A-Z][A-Z0-9_]{0,62}$/.test(key) || typeof item !== "string" || item.length > maximumLength || item.includes("\0")) return null;
    output[key] = item;
  }
  return output;
}
