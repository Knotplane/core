import type { RpcBinding, RpcContract, RpcMethod, RpcSchema, ServiceKind } from "./types.ts";

const serviceName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const aliasName = /^[A-Z][A-Z0-9_]{0,62}$/;
const versionName = /^v[1-9][0-9]{0,5}$/;
const methodName = /^[a-z][A-Za-z0-9_]{0,62}$/;
const reservedMethods = new Set(["then", "constructor", "prototype", "toString", "valueOf", "shard", "route", "broadcast", "withIdempotencyKey"]);
const schemaAtoms = new Set(["string", "number", "boolean", "null"]);
const routingNames = new Set(["shard", "route", "broadcast"]);

export type RpcServiceDeclaration = { name: string; kind: ServiceKind; port?: number; rpc?: RpcContract; rpcBindings?: Record<string, RpcBinding> };

function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function only(value: Record<string, unknown>, keys: readonly string[]): boolean { return Object.keys(value).every((key) => keys.includes(key)); }

export function rpcSchema(value: unknown, depth = 0): RpcSchema | null {
  if (depth > 12) return null;
  if (typeof value === "string") return schemaAtoms.has(value) ? value as RpcSchema : null;
  if (!record(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 1) return null;
  if (keys[0] === "array" || keys[0] === "nullable") {
    const child = rpcSchema(value[keys[0]!], depth + 1);
    return child === null ? null : keys[0] === "array" ? { array: child } : { nullable: child };
  }
  if (keys[0] !== "object" || !record(value.object)) return null;
  const fields = Object.entries(value.object);
  if (fields.length > 100 || fields.some(([key, item]) => !/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(key) || rpcSchema(item, depth + 1) === null)) return null;
  return { object: Object.fromEntries(fields.map(([key, item]) => [key, rpcSchema(item, depth + 1)!])) };
}

export function rpcMethod(value: unknown): RpcMethod | null {
  if (!record(value) || !only(value, ["input", "output", "timeoutMs", "maxConcurrent", "mutation", "idempotency", "routing"])) return null;
  if (!Array.isArray(value.input) || value.input.length > 32 || value.input.some((item) => rpcSchema(item) === null)) return null;
  const output = rpcSchema(value.output);
  const timeoutMs = value.timeoutMs === undefined ? 5_000 : typeof value.timeoutMs === "number" ? value.timeoutMs : NaN;
  const maxConcurrent = value.maxConcurrent === undefined ? 8 : typeof value.maxConcurrent === "number" ? value.maxConcurrent : NaN;
  if (output === null || !Number.isInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 30_000 || !Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 100 || (value.mutation !== undefined && typeof value.mutation !== "boolean") || (value.idempotency !== undefined && value.idempotency !== "required")) return null;
  if (value.mutation === true && value.idempotency !== "required") return null;
  let routing: Array<"shard" | "route" | "broadcast"> | undefined;
  if (value.routing !== undefined) {
    if (!Array.isArray(value.routing) || value.routing.length === 0 || value.routing.length > 3 || value.routing.some((item) => typeof item !== "string" || !routingNames.has(item)) || new Set(value.routing).size !== value.routing.length || (value.mutation === true && value.routing.includes("broadcast"))) return null;
    routing = [...value.routing] as Array<"shard" | "route" | "broadcast">;
  }
  return { input: value.input.map((item) => rpcSchema(item)!), output, timeoutMs, maxConcurrent, ...(value.mutation === true ? { mutation: true } : {}), ...(value.idempotency === "required" ? { idempotency: "required" as const } : {}), ...(routing ? { routing } : {}) };
}

export function rpcContract(value: unknown, kind: ServiceKind, servicePort?: number): RpcContract | null {
  if (kind === "job" || !record(value) || !only(value, ["port", "versions"]) || typeof value.port !== "number" || !Number.isInteger(value.port) || value.port < 1024 || value.port > 65_535 || (kind === "web" && value.port === servicePort) || !record(value.versions)) return null;
  const port = value.port;
  const versions = Object.entries(value.versions as Record<string, unknown>);
  if (versions.length === 0 || versions.length > 100 || versions.some(([version, methods]) => !versionName.test(version) || !record(methods))) return null;
  const result: Record<string, Record<string, RpcMethod>> = {};
  for (const [version, methods] of versions) {
    if (!record(methods)) return null;
    const entries = Object.entries(methods);
    if (entries.length === 0 || entries.length > 100) return null;
    const normalized: Record<string, RpcMethod> = {};
    for (const [method, declaration] of entries) {
      if (!methodName.test(method) || reservedMethods.has(method)) return null;
      const parsed = rpcMethod(declaration);
      if (!parsed) return null;
      normalized[method] = parsed;
    }
    result[version] = normalized;
  }
  return { port, versions: result };
}

export function rpcBindings(value: unknown): Record<string, RpcBinding> | null {
  if (!record(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > 100) return null;
  const result: Record<string, RpcBinding> = {};
  for (const [alias, binding] of entries) {
    if (!aliasName.test(alias) || alias === "KNOTPLANE_RPC" || !record(binding) || !only(binding, ["service", "version", "methods"]) || typeof binding.service !== "string" || !serviceName.test(binding.service) || typeof binding.version !== "string" || !versionName.test(binding.version) || !Array.isArray(binding.methods) || binding.methods.length === 0 || binding.methods.length > 100 || binding.methods.some((method) => typeof method !== "string" || !methodName.test(method) || reservedMethods.has(method)) || new Set(binding.methods).size !== binding.methods.length) return null;
    result[alias] = { service: binding.service, version: binding.version, methods: [...binding.methods] };
  }
  return result;
}

function bindingsFor(service: RpcServiceDeclaration): Record<string, RpcBinding> { return service.rpcBindings ?? {}; }
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const item = value as Record<string, unknown>;
    return `{${Object.keys(item).sort().map((key) => `${JSON.stringify(key)}:${canonical(item[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
function methodsEqual(left: RpcMethod, right: RpcMethod): boolean {
  const normalized = (method: RpcMethod) => ({
    input: method.input, output: method.output,
    timeoutMs: method.timeoutMs ?? 5_000,
    maxConcurrent: method.maxConcurrent ?? 8,
    mutation: method.mutation === true,
    idempotency: method.idempotency ?? null,
    routing: method.routing ?? [],
  });
  return canonical(normalized(left)) === canonical(normalized(right));
}

/** Validates the complete post-change Environment configuration. */
export function validateRpcEnvironment(proposed: RpcServiceDeclaration[], prior: RpcServiceDeclaration[] = []): void {
  const services = new Map<string, RpcServiceDeclaration>();
  for (const service of proposed) {
    const relevant = Boolean(service.rpc) || Object.keys(service.rpcBindings ?? {}).length > 0;
    if ((relevant && !serviceName.test(service.name)) || services.has(service.name)) throw new Error("RPC service declaration is invalid");
    if (service.rpc && !rpcContract(service.rpc, service.kind, service.port)) throw new Error("RPC contract is invalid");
    if (service.rpcBindings && !rpcBindings(service.rpcBindings)) throw new Error("RPC bindings are invalid");
    services.set(service.name, service);
  }
  for (const caller of proposed) for (const [alias, binding] of Object.entries(bindingsFor(caller))) {
    const provider = services.get(binding.service);
    if (!provider?.rpc) throw new Error(`RPC binding ${alias} targets an unavailable provider`);
    const methods = provider.rpc.versions[binding.version];
    if (!methods) throw new Error(`RPC binding ${alias} targets an unavailable contract version`);
    if (binding.methods.some((method) => !methods[method])) throw new Error(`RPC binding ${alias} grants an unavailable method`);
  }
  const previous = new Map(prior.map((service) => [service.name, service]));
  for (const [name, before] of previous) {
    if (!before.rpc) continue;
    const after = services.get(name);
    const dependants = proposed.flatMap((caller) => Object.values(bindingsFor(caller)).filter((binding) => binding.service === name));
    if (!after?.rpc) {
      if (dependants.length) throw new Error("An RPC provider cannot be removed while callers retain bindings");
      continue;
    }
    if (before.rpc.port !== after.rpc.port && dependants.length) throw new Error("An RPC provider port cannot change while callers retain bindings");
    for (const [version, beforeMethods] of Object.entries(before.rpc.versions)) {
      const users = dependants.filter((binding) => binding.version === version);
      const afterMethods = after.rpc.versions[version];
      if (!afterMethods) {
        if (users.length) throw new Error("An RPC contract version cannot be removed while callers retain bindings");
        continue;
      }
      for (const binding of users) for (const method of binding.methods) {
        if (!afterMethods[method] || !methodsEqual(beforeMethods[method]!, afterMethods[method]!))
          throw new Error("An RPC method cannot change incompatibly while callers retain bindings");
      }
    }
  }
}
