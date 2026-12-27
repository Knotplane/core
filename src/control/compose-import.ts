import { createHash } from "node:crypto";
import type { ResourceStore, ResourceType } from "./resources.ts";
import type { Store } from "./store.ts";
import { serviceSpec } from "./service-spec.ts";
import type { ServiceExposure, ServiceSpec } from "./types.ts";

const maximumBytes = 256 * 1024;
const serviceName = /^[a-z][a-z0-9-]{0,62}$/;
type Value = string | number | boolean | null | Value[] | { [key: string]: Value };
type ObjectValue = { [key: string]: Value };

export type ComposeImportService = {
  name: string;
  spec: ServiceSpec;
  resourceNames: string[];
  /** Compose port declarations retained for operator review, never published automatically. */
  sourcePorts: string[];
};
export type ComposeImportTarget = {
  domain?: string;
  exposure?: ServiceExposure;
};
export type ComposeImportPlan = {
  fingerprint: string;
  projectName: string;
  environmentName: string;
  services: ComposeImportService[];
  resources: Array<{ name: string; type: ResourceType }>;
  warnings: string[];
  unsupported: string[];
  estimatedDowntime: "none" | "operator review required";
};

export class ComposeImportError extends Error {}

export function composeImportTargets(value: unknown, plan: ComposeImportPlan): Record<string, ComposeImportTarget> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ComposeImportError("Compose publication targets are invalid");
  const output: Record<string, ComposeImportTarget> = {};
  const importable = new Set(plan.services.map((service) => service.name));
  for (const [name, raw] of Object.entries(value)) {
    if (!importable.has(name) || !raw || typeof raw !== "object" || Array.isArray(raw)) throw new ComposeImportError("Compose publication targets are invalid");
    const input = raw as Record<string, unknown>;
    if (Object.keys(input).some((key) => key !== "domain" && key !== "exposure") || (input.domain !== undefined && (typeof input.domain !== "string" || input.domain.length > 253))) throw new ComposeImportError("Compose publication targets are invalid");
    let exposure: ServiceExposure | undefined;
    if (input.exposure !== undefined) {
      if (!input.exposure || typeof input.exposure !== "object" || Array.isArray(input.exposure)) throw new ComposeImportError("Compose publication targets are invalid");
      const candidate = input.exposure as Record<string, unknown>;
      if (candidate.kind === "traefik" || candidate.kind === "cloudflare") {
        if (Object.keys(candidate).length !== 1) throw new ComposeImportError("Compose publication targets are invalid");
        exposure = { kind: candidate.kind };
      } else if (candidate.kind === "direct" && Number.isInteger(candidate.hostPort) && typeof candidate.bindAddress === "string" && Object.keys(candidate).every((key) => key === "kind" || key === "hostPort" || key === "bindAddress")) {
        exposure = { kind: "direct", hostPort: candidate.hostPort as number, bindAddress: candidate.bindAddress };
      } else throw new ComposeImportError("Compose publication targets are invalid");
    }
    if (input.domain !== undefined || exposure) output[name] = { ...(input.domain !== undefined ? { domain: input.domain } : {}), ...(exposure ? { exposure } : {}) };
  }
  return output;
}

function plain(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) return trimmed.slice(1, -1);
  return trimmed;
}
function withoutComment(value: string): string {
  let quote = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if ((character === "'" || character === "\"") && (!quote || quote === character)) quote = quote ? "" : character;
    if (character === "#" && !quote && (index === 0 || /\s/.test(value[index - 1]!))) return value.slice(0, index).trimEnd();
  }
  return value.trimEnd();
}
function scalar(value: string): Value {
  const text = plain(value);
  if (!text || text === "null" || text === "~") return null;
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
  if (text.startsWith("[") && text.endsWith("]")) return text.slice(1, -1).split(",").map((part) => plain(part));
  return text;
}
/**
 * A deliberately small Compose reader. It only accepts indentation based maps
 * and scalar lists needed by an import declaration. Docker itself is never
 * invoked, so a repository cannot execute commands on the Control host.
 */
function yaml(text: string): ObjectValue {
  if (Buffer.byteLength(text, "utf8") > maximumBytes) throw new ComposeImportError("compose.yaml is limited to 256 KB");
  const lines = text.split(/\r?\n/).flatMap((raw, position) => {
    if (/\t/.test(raw)) throw new ComposeImportError(`Tabs are not supported at line ${position + 1}`);
    const cleaned = withoutComment(raw);
    if (!cleaned.trim() || cleaned.trimStart().startsWith("---")) return [];
    const indent = cleaned.match(/^ */)![0].length;
    return [{ indent, text: cleaned.trim(), line: position + 1 }];
  });
  const parse = (start: number, indent: number): [Value, number] => {
    const first = lines[start];
    if (!first || first.indent < indent) return [{}, start];
    const sequence = first.text.startsWith("- ") || first.text === "-";
    const outputList: Value[] | null = sequence ? [] : null;
    const outputMap: ObjectValue | null = sequence ? null : {};
    let index = start;
    while (index < lines.length) {
      const current = lines[index]!;
      if (current.indent < indent || current.indent > indent) break;
      if (sequence) {
        if (!current.text.startsWith("-")) throw new ComposeImportError(`Mixed list and map at line ${current.line}`);
        const rest = current.text.slice(1).trim();
        if (!rest) {
          const next = lines[index + 1];
          if (!next || next.indent <= indent) throw new ComposeImportError(`Expected list value at line ${current.line}`);
          const [child, nextIndex] = parse(index + 1, next.indent);
          outputList!.push(child); index = nextIndex; continue;
        }
        const pair = (rest.startsWith("\"") || rest.startsWith("'")) ? null : rest.match(/^([^:]+):(?:\s+|$)(.*)$/);
        if (pair) {
          const item: ObjectValue = { [plain(pair[1]!)]: pair[2]!.trim() ? scalar(pair[2]!) : {} };
          const next = lines[index + 1];
          if (next && next.indent > indent) {
            const [child, nextIndex] = parse(index + 1, next.indent);
            if (pair[2]!.trim()) Object.assign(item, child as ObjectValue);
            else item[plain(pair[1]!)] = child;
            outputList!.push(item); index = nextIndex; continue;
          }
          outputList!.push(item); index += 1; continue;
        }
        outputList!.push(scalar(rest)); index += 1; continue;
      }
      if (current.text.startsWith("-")) throw new ComposeImportError(`Mixed map and list at line ${current.line}`);
      const pair = current.text.match(/^([^:]+):(.*)$/);
      if (!pair) throw new ComposeImportError(`Expected key at line ${current.line}`);
      const key = plain(pair[1]!);
      const rest = pair[2]!.trim();
      if (Object.hasOwn(outputMap!, key)) throw new ComposeImportError(`Duplicate key ${key} at line ${current.line}`);
      const next = lines[index + 1];
      if (!rest && next && next.indent > indent) {
        const [child, nextIndex] = parse(index + 1, next.indent);
        outputMap![key] = child; index = nextIndex;
      } else { outputMap![key] = rest ? scalar(rest) : null; index += 1; }
    }
    return [sequence ? outputList! : outputMap!, index];
  };
  if (!lines.length) throw new ComposeImportError("compose.yaml is empty");
  const [value, next] = parse(0, lines[0]!.indent);
  if (next !== lines.length || !value || Array.isArray(value) || typeof value !== "object") throw new ComposeImportError("A top-level Compose mapping is required");
  return value as ObjectValue;
}
function object(value: Value | undefined): ObjectValue { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
function strings(value: Value | undefined): string[] { return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []; }
function normalName(value: string): string { return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63); }
function environment(value: Value | undefined, label: string, warnings: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  const mapped = object(value);
  for (const [key, item] of Object.entries(mapped)) {
    if (!/^[A-Z][A-Z0-9_]{0,62}$/.test(key) || typeof item === "object") { warnings.push(`${label}.environment.${key} はKnotplaneの変数として取り込めません`); continue; }
    result[key] = item === null ? "" : String(item);
  }
  for (const entry of strings(value)) {
    const split = entry.indexOf("=");
    const key = split < 0 ? entry : entry.slice(0, split);
    if (!/^[A-Z][A-Z0-9_]{0,62}$/.test(key)) { warnings.push(`${label}.environment.${key} はKnotplaneの変数として取り込めません`); continue; }
    result[key] = split < 0 ? "" : entry.slice(split + 1);
  }
  return result;
}
function resourceType(image: string): ResourceType | null {
  const name = image.toLowerCase().split("@")[0]!.split(":")[0]!;
  if (/(^|\/)postgres$/.test(name)) return "postgresql";
  if (/(^|\/)mysql$/.test(name)) return "mysql";
  if (/(^|\/)mariadb$/.test(name)) return "mariadb";
  if (/(^|\/)(redis|valkey)$/.test(name)) return "valkey";
  return null;
}
function sourcePorts(value: Value | undefined): string[] {
  return strings(value).filter((port) => port.length <= 128);
}
function servicePort(ports: string[]): number | null {
  for (const port of ports) {
    const last = port.split(":").at(-1)!.replace(/\/(tcp|udp)$/, "");
    if (/^\d+$/.test(last) && Number(last) >= 1 && Number(last) <= 65535) return Number(last);
  }
  return null;
}
function dependencyNames(value: Value | undefined): string[] { return Array.from(new Set([...strings(value), ...Object.keys(object(value))])); }
function leafPaths(value: Value, prefix: string): string[] {
  if (Array.isArray(value)) return value.length ? value.flatMap((item, index) => leafPaths(item, `${prefix}[${index}]`)) : [prefix];
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    return entries.length ? entries.flatMap(([key, item]) => leafPaths(item, `${prefix}.${key}`)) : [prefix];
  }
  return [prefix];
}
function ignoredSetting(unsupported: string[], service: string, key: string, value: Value): void {
  for (const path of leafPaths(value, `${service}.${key}`).slice(0, 32)) unsupported.push(`${path} は取り込まれません`);
}

export function planComposeImport(text: string, options: { projectName?: string; environmentName?: string } = {}): ComposeImportPlan {
  const root = yaml(text);
  const rawServices = object(root.services);
  if (!Object.keys(rawServices).length) throw new ComposeImportError("compose.yaml must contain services");
  if (Object.keys(rawServices).length > 40) throw new ComposeImportError("Compose import supports at most 40 services");
  const warnings: string[] = [];
  const unsupported: string[] = [];
  const resources: ComposeImportPlan["resources"] = [];
  const services: ComposeImportService[] = [];
  const names = new Map<string, string>();
  const resourceByOriginal = new Map<string, string>();
  const allowedTopLevel = new Set(["version", "name", "services", "volumes", "networks", "secrets", "configs"]);
  for (const [key, value] of Object.entries(root)) if (!allowedTopLevel.has(key)) ignoredSetting(unsupported, "compose", key, value);
  for (const [original, raw] of Object.entries(rawServices)) {
    const config = object(raw);
    const image = typeof config.image === "string" ? config.image : "";
    const name = normalName(original);
    if (!serviceName.test(name) || names.has(name)) throw new ComposeImportError(`Service name ${original} cannot be mapped safely`);
    names.set(name, original);
    const type = image ? resourceType(image) : null;
    if (type) {
      resources.push({ name, type }); resourceByOriginal.set(original, name);
      for (const [key, value] of Object.entries(config)) if (key !== "image") ignoredSetting(unsupported, original, key, value);
      continue;
    }
  }
  for (const [original, raw] of Object.entries(rawServices)) {
    const config = object(raw);
    const image = typeof config.image === "string" ? config.image : "";
    if (resourceByOriginal.has(original)) continue;
    const name = normalName(original);
    if (!image) { unsupported.push(`${original}.build は安全な自動ビルド対象外です。先にイメージを公開してください`); continue; }
    const declaredPorts = sourcePorts(config.ports);
    const port = servicePort(declaredPorts);
    if (config.ports !== undefined && !port) ignoredSetting(unsupported, original, "ports", config.ports);
    if (declaredPorts.length) warnings.push(`${original}.ports ${declaredPorts.join(", ")} は公開しません。取り込み確認で公開方式を選んでください`);
    const kind = port ? "web" : "bot";
    const dependencies = dependencyNames(config.depends_on);
    const resourceNames = dependencies.flatMap((dependency) => resourceByOriginal.has(dependency) ? [resourceByOriginal.get(dependency)!] : []);
    const links: Record<string, string> = {};
    for (const dependency of dependencies) {
      const linked = names.has(normalName(dependency));
      if (linked && !resourceByOriginal.has(dependency)) links[`${normalName(dependency).replace(/-/g, "_").toUpperCase()}_URL`] = normalName(dependency);
      if (!linked && !resourceByOriginal.has(dependency)) warnings.push(`${original} が依存する ${dependency} はCompose内にありません`);
    }
    const supportedServiceKeys = new Set(["image", "ports", "depends_on", "environment", "volumes"]);
    for (const [key, value] of Object.entries(config)) if (!supportedServiceKeys.has(key)) ignoredSetting(unsupported, original, key, value);
    if (config.depends_on && !Array.isArray(config.depends_on)) {
      for (const [dependency, condition] of Object.entries(object(config.depends_on))) if (condition && typeof condition === "object") ignoredSetting(unsupported, original, `depends_on.${dependency}`, condition);
    }
    if (config.volumes !== undefined && !Array.isArray(config.volumes) && typeof config.volumes !== "string") unsupported.push(`${original}.volumes は名前付きVolumeのshort syntaxだけを取り込めます`);
    const volumes = strings(config.volumes).flatMap((entry) => {
      const parts = entry.split(":");
      if (parts.length < 2 || parts[0]!.startsWith("/") || parts[0]!.startsWith(".")) { unsupported.push(`${original}.volumes のホストパスは取り込みません`); return []; }
      const volumeName = normalName(parts[0]!); const mountPath = parts[1]!;
      if (!serviceName.test(volumeName) || !/^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/.test(mountPath)) { unsupported.push(`${original}.volumes ${entry} は取り込めません`); return []; }
      return [{ name: volumeName, mountPath, ...(parts[2] === "ro" ? { readOnly: true } : {}) }];
    });
    const spec = serviceSpec({ kind, image, ...(port ? { port, domains: [] } : {}), variables: environment(config.environment, original, warnings), bindings: {}, ...(Object.keys(links).length ? { links } : {}), ...(volumes.length ? { volumes } : {}), limits: {} });
    if (!spec) { unsupported.push(`${original} のimage、ports、またはvolumeがKnotplaneの安全なサービス仕様に一致しません`); continue; }
    services.push({ name, spec, resourceNames, sourcePorts: declaredPorts });
  }
  if (!services.length && !resources.length) throw new ComposeImportError("No supported Compose services were found");
  if (root.networks !== undefined) warnings.push("Compose networkはKnotplaneの環境内プライベートネットワークへ統合します");
  if (root.secrets !== undefined || root.configs !== undefined) unsupported.push("トップレベルsecrets/configsは値を読み込まず、KnotplaneのSecretsで再設定してください");
  const projectName = options.projectName?.trim() || (typeof root.name === "string" ? root.name : "Imported Compose");
  const environmentName = options.environmentName?.trim() || "production";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,79}$/.test(projectName) || !/^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,79}$/.test(environmentName)) throw new ComposeImportError("Project and environment names are invalid");
  const normalizedWarnings = [...new Set(warnings)];
  const normalizedUnsupported = [...new Set(unsupported)];
  const payload = JSON.stringify({ projectName, environmentName, services, resources, warnings: normalizedWarnings, unsupported: normalizedUnsupported });
  return { fingerprint: createHash("sha256").update(payload).digest("hex"), projectName, environmentName, services, resources, warnings: normalizedWarnings, unsupported: normalizedUnsupported, estimatedDowntime: "none" };
}

export function applyComposeImport(plan: ComposeImportPlan, store: Store, resources: ResourceStore, targets: Readonly<Record<string, ComposeImportTarget>> = {}): { projectId: string; environmentId: string; serviceIds: string[]; resourceIds: string[] } {
  store.db.exec("SAVEPOINT compose_import");
  try {
    const project = store.createProject(plan.projectName);
    const environment = store.createEnvironment(project.id, plan.environmentName);
    const resourceIds = new Map<string, string>();
    for (const item of plan.resources) resourceIds.set(item.name, resources.createResource(environment.id, item.name, item.type).resourceId);
    const allServiceNames = new Set(plan.services.map((service) => service.name));
    const serviceIds = plan.services.map((service) => {
      const bindings = Object.fromEntries(service.resourceNames.map((name) => [`${name.replace(/-/g, "_").toUpperCase()}_BINDING`, resourceIds.get(name)!]));
      const target = targets[service.name] ?? {};
      if (!service.sourcePorts.length && (target.domain || target.exposure)) throw new ComposeImportError(`${service.name} has no supported HTTP port to publish`);
      const spec = serviceSpec({
        kind: service.spec.kind,
        image: service.spec.source.kind === "image" ? service.spec.source.image : undefined,
        ...(service.spec.port ? { port: service.spec.port } : {}),
        domains: target.domain ? [target.domain] : [],
        ...(target.exposure ? { exposure: target.exposure } : {}),
        variables: service.spec.variables,
        bindings,
        ...(service.spec.links ? { links: service.spec.links } : {}),
        ...(service.spec.volumes ? { volumes: service.spec.volumes } : {}),
        limits: service.spec.limits,
      });
      if (!spec) throw new ComposeImportError(`${service.name} publication target is invalid`);
      const result = store.createService(environment.id, service.name, spec, null, allServiceNames);
      return result.serviceId;
    });
    store.auditEvent("owner", "compose.imported", environment.id, JSON.stringify({ services: serviceIds.length, resources: resourceIds.size, fingerprint: plan.fingerprint }));
    store.db.exec("RELEASE SAVEPOINT compose_import");
    return { projectId: project.id, environmentId: environment.id, serviceIds, resourceIds: [...resourceIds.values()] };
  } catch (failure) {
    store.db.exec("ROLLBACK TO SAVEPOINT compose_import; RELEASE SAVEPOINT compose_import");
    throw failure;
  }
}
