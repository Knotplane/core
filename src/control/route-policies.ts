import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import { Groups } from "./groups.ts";
import type { PlatformContext, PlatformDeps } from "./platform-contract.ts";
import type { ServiceRow } from "./store.ts";
import type { RoutePolicyProxyConfig } from "../agent/route-policy-proxy.ts";

type Row = Record<string, unknown>;
type SqlRow = Record<string, SQLInputValue>;
type RouteAccessPolicyRow = {
  id: string;
  service_id: string;
  environment_id: string;
  group_id: string;
  path_prefix: string;
  mode: "public" | "member";
  rate_limit_id: string | null;
  cache_policy_id: string | null;
  sensitive_path_action: "detect" | "block";
  max_concurrent_requests: number | null;
  created_at: number;
  updated_at: number;
};
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const proxy = (id: string) => `knotplane-route-${id.replaceAll("-", "")}`;
const getId = (v: unknown, name: string) => {
  if (typeof v !== "string" || !uuid.test(v)) {
    throw new Error(`${name} is invalid`);
  }
  return v;
};
const positive = (v: unknown, name: string, min: number, max: number) => {
  if (!Number.isInteger(v) || Number(v) < min || Number(v) > max) {
    throw new Error(`${name} is invalid`);
  }
  return Number(v);
};
const object = (v: unknown): Row => {
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    throw new Error("Input must be an object");
  }
  return v as Row;
};

export function install(store: PlatformDeps["store"]): void {
  new Groups(store);
  store.db.exec(
    `CREATE TABLE IF NOT EXISTS route_policy_secrets(service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,encrypted_key TEXT NOT NULL,created_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS route_policy_targets(service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,target TEXT NOT NULL,updated_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS route_access_policies(id TEXT PRIMARY KEY,service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,environment_id TEXT NOT NULL,group_id TEXT NOT NULL,path_prefix TEXT NOT NULL,mode TEXT NOT NULL CHECK(mode IN ('public','member')),rate_limit_id TEXT,cache_policy_id TEXT,sensitive_path_action TEXT NOT NULL DEFAULT 'detect' CHECK(sensitive_path_action IN ('detect','block')),max_concurrent_requests INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(service_id,path_prefix)); CREATE TABLE IF NOT EXISTS route_rate_limits(id TEXT PRIMARY KEY,service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,environment_id TEXT NOT NULL,group_id TEXT NOT NULL,name TEXT NOT NULL,limit_count INTEGER NOT NULL,window_seconds INTEGER NOT NULL,key_kind TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(service_id,name)); CREATE TABLE IF NOT EXISTS route_cache_policies(id TEXT PRIMARY KEY,service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,environment_id TEXT NOT NULL,group_id TEXT NOT NULL,name TEXT NOT NULL,ttl_seconds INTEGER NOT NULL,epoch INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(service_id,name)); CREATE INDEX IF NOT EXISTS route_access_scope ON route_access_policies(environment_id,group_id);`,
  );
  const columns = new Set(
    (store.db.prepare("PRAGMA table_info(route_access_policies)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  if (!columns.has("sensitive_path_action")) {
    store.db.exec("ALTER TABLE route_access_policies ADD COLUMN sensitive_path_action TEXT NOT NULL DEFAULT 'detect' CHECK(sensitive_path_action IN ('detect','block'))");
  }
  if (!columns.has("max_concurrent_requests")) {
    store.db.exec("ALTER TABLE route_access_policies ADD COLUMN max_concurrent_requests INTEGER");
  }
}
function service(ctx: PlatformContext, serviceId: string): ServiceRow {
  const state = ctx.store.state().services.find((x) => x.id === serviceId);
  if (
    !state || state.environmentId !== ctx.environmentId ||
    state.kind !== "web" || !state.port || !state.domains.length
  ) {
    throw new Error(
      "Only public web services in this environment can use route policies",
    );
  }
  const row = ctx.store.serviceForOperation({
    id: state.operationId ?? randomUUID(),
    serviceId,
    revisionId: state.revisionId,
    desired: state.desired,
    kind: "reconcile",
    state: "queued",
    error: null,
    attempts: 0,
    nextAttemptAt: 0,
    createdAt: 0,
    updatedAt: 0,
  });
  if (!row) throw new Error("Service revision is unavailable");
  return row;
}
function accesses(store: PlatformDeps["store"], serviceId: string): Array<Row> {
  return store.db.prepare(
    "SELECT * FROM route_access_policies WHERE service_id=? ORDER BY length(path_prefix) DESC",
  ).all(serviceId) as Row[];
}

function hasScalePolicy(store: PlatformDeps["store"], serviceId: string): boolean {
  // Scaling publishes its own wake proxy. A route policy must be the sole
  // public ingress owner so member access cannot be bypassed by that proxy.
  try {
    return Boolean(
      store.db.prepare("SELECT 1 FROM scale_policies WHERE service_id=?").get(
        serviceId,
      ),
    );
  } catch (error) {
    // The scale domain is lazy-installed. A brand new Route Access database
    // must not require the user to visit the Scale screen first.
    if (error instanceof Error && /no such table: scale_policies/.test(error.message))
      return false;
    throw error;
  }
}

type IngressOwner = "route" | "scale";

function installIngressOwners(store: PlatformDeps["store"]): void {
  store.db.exec(
    "CREATE TABLE IF NOT EXISTS ingress_policy_owners(service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,owner TEXT NOT NULL CHECK(owner IN ('route','scale')),updated_at INTEGER NOT NULL)",
  );
}

/**
 * Reserve the single public ingress writer before an Agent operation starts.
 * This makes Route Access and scale-to-zero mutually exclusive even when two
 * owner requests reach Control at the same time.
 */
export function claimIngressOwner(
  store: PlatformDeps["store"],
  serviceId: string,
  owner: IngressOwner,
): boolean {
  installIngressOwners(store);
  store.db.prepare(
    "INSERT INTO ingress_policy_owners(service_id,owner,updated_at) VALUES(?,?,?) ON CONFLICT(service_id) DO NOTHING",
  ).run(serviceId, owner, Date.now());
  const row = store.db.prepare(
    "SELECT owner FROM ingress_policy_owners WHERE service_id=?",
  ).get(serviceId) as { owner: IngressOwner } | undefined;
  return row?.owner === owner;
}

/** Used only after the stricter Route Access proxy has been synchronized. */
export function setIngressOwner(
  store: PlatformDeps["store"],
  serviceId: string,
  owner: IngressOwner,
): void {
  installIngressOwners(store);
  store.db.prepare(
    "INSERT INTO ingress_policy_owners(service_id,owner,updated_at) VALUES(?,?,?) ON CONFLICT(service_id) DO UPDATE SET owner=excluded.owner,updated_at=excluded.updated_at",
  ).run(serviceId, owner, Date.now());
}

export function releaseIngressOwner(
  store: PlatformDeps["store"],
  serviceId: string,
  owner: IngressOwner,
): void {
  installIngressOwners(store);
  store.db.prepare(
    "DELETE FROM ingress_policy_owners WHERE service_id=? AND owner=?",
  ).run(serviceId, owner);
}

function atomicRouteWrite<T>(
  store: PlatformDeps["store"],
  write: () => T,
): T {
  const savepoint = `route_policy_${randomUUID().replaceAll("-", "")}`;
  store.db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const result = write();
    store.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (error) {
    store.db.exec(
      `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`,
    );
    throw error;
  }
}

const ingressWriters = new WeakMap<object, Map<string, Promise<void>>>();

/** Serializes only one service's ingress transition; unrelated projects stay concurrent. */
export function serializeIngressMutation<T>(
  store: PlatformDeps["store"],
  serviceId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const owner = store as object;
  let writers = ingressWriters.get(owner);
  if (!writers) {
    writers = new Map();
    ingressWriters.set(owner, writers);
  }
  const prior = writers.get(serviceId) ?? Promise.resolve();
  let release!: () => void;
  const reservation = new Promise<void>((resolve) => { release = resolve; });
  const tail = prior.catch(() => undefined).then(() => reservation);
  writers.set(serviceId, tail);
  return prior.catch(() => undefined).then(operation).finally(() => {
    release();
    if (writers.get(serviceId) === tail) writers.delete(serviceId);
  });
}

function ingressOwner(
  store: PlatformDeps["store"],
  serviceId: string,
): IngressOwner | null {
  installIngressOwners(store);
  return (store.db.prepare("SELECT owner FROM ingress_policy_owners WHERE service_id=?")
    .get(serviceId) as { owner: IngressOwner } | undefined)?.owner ?? null;
}

function restoreIngressOwner(
  store: PlatformDeps["store"],
  serviceId: string,
  owner: IngressOwner | null,
): void {
  if (owner) setIngressOwner(store, serviceId, owner);
  else {
    installIngressOwners(store);
    store.db.prepare("DELETE FROM ingress_policy_owners WHERE service_id=?")
      .run(serviceId);
  }
}
function input(store: PlatformDeps["store"], item: ServiceRow): Row {
  return {
    instanceId: store.instanceId(),
    projectId: item.projectId,
    environmentId: item.environmentId,
    serviceId: item.id,
    revisionId: item.revisionId,
    kind: "web",
    port: item.port,
    domains: item.domains,
    desired: item.desired,
  };
}
function config(
  store: PlatformDeps["store"],
  item: ServiceRow,
): RoutePolicyProxyConfig | null {
  const policies = accesses(store, item.id);
  if (!policies.length) return null;
  let row = store.db.prepare(
    "SELECT encrypted_key FROM route_policy_secrets WHERE service_id=?",
  ).get(item.id) as { encrypted_key: string } | undefined;
  let key: string;
  if (!row) {
    key = randomBytes(32).toString("base64url");
    store.db.prepare("INSERT INTO route_policy_secrets VALUES(?,?,?)").run(
      item.id,
      store.vault.encrypt(key),
      Date.now(),
    );
  } else key = store.vault.decrypt<string>(row.encrypted_key);
  return {
    serviceId: item.id,
    backendHost: `${item.name}.knotplane.internal`,
    backendPort: item.port!,
    signingKey: key!,
    policies: policies.map((p) => {
      const rate = p.rate_limit_id
          ? store.db.prepare(
            "SELECT * FROM route_rate_limits WHERE id=? AND service_id=? AND environment_id=? AND group_id=?",
          ).get(
            String(p.rate_limit_id),
            item.id,
            String(p.environment_id),
            String(p.group_id),
          ) as Row | undefined
          : undefined,
        cache = p.cache_policy_id
          ? store.db.prepare(
            "SELECT * FROM route_cache_policies WHERE id=? AND service_id=? AND environment_id=? AND group_id=?",
          ).get(
            String(p.cache_policy_id),
            item.id,
            String(p.environment_id),
            String(p.group_id),
          ) as Row | undefined
          : undefined;
      if ((p.rate_limit_id && !rate) || (p.cache_policy_id && !cache)) {
        throw new Error("Route policy reference is unavailable");
      }
      return {
        id: String(p.id),
        pathPrefix: String(p.path_prefix),
        mode: p.mode as "public" | "member",
        ...(rate
          ? {
            rateLimit: {
              limit: Number(rate.limit_count),
              windowSeconds: Number(rate.window_seconds),
              key: String(rate.key_kind) as "ip" | "token" | "user",
            },
          }
          : {}),
        ...(cache
          ? {
            cache: {
              ttlSeconds: Number(cache.ttl_seconds),
              epoch: Number(cache.epoch),
            },
          }
          : {}),
        ...(p.sensitive_path_action === "block"
          ? { sensitivePathAction: "block" as const }
          : {}),
        ...(Number.isInteger(p.max_concurrent_requests) && Number(p.max_concurrent_requests) > 0
          ? { maxConcurrentRequests: Number(p.max_concurrent_requests) }
          : {}),
      };
    }),
  };
}
async function sync(ctx: PlatformContext, item: ServiceRow): Promise<void> {
  const value = config(ctx.store, item);
  const result = await ctx.agent.platform(
    "route-policies",
    value ? "sync" : "remove",
    value
      ? { request: input(ctx.store, item), config: value }
      : { request: input(ctx.store, item) },
  );
  rememberTarget(ctx.store, item.id, result);
}
export async function synchronizeService(
  store: PlatformDeps["store"],
  agent: PlatformDeps["agent"],
  item: ServiceRow,
): Promise<void> {
  const value = config(store, item);
  const result = await agent.platform(
    "route-policies",
    value ? "sync" : "remove",
    value
      ? { request: input(store, item), config: value }
      : { request: input(store, item) },
  );
  rememberTarget(store, item.id, result);
}
function rememberTarget(
  store: PlatformDeps["store"],
  serviceId: string,
  result: unknown,
): void {
  const target =
    result && typeof result === "object" && !Array.isArray(result) &&
      typeof (result as Row).target === "string"
      ? String((result as Row).target)
      : null;
  if (target) {
    store.db.prepare(
      "INSERT INTO route_policy_targets(service_id,target,updated_at) VALUES(?,?,?) ON CONFLICT(service_id) DO UPDATE SET target=excluded.target,updated_at=excluded.updated_at",
    ).run(serviceId, target, Date.now());
  } else {store.db.prepare(
      "DELETE FROM route_policy_targets WHERE service_id=?",
    ).run(serviceId);}
}
export function publicRouteTarget(
  store: PlatformDeps["store"],
  serviceId: string,
): string | undefined {
  try {
    if (!accesses(store, serviceId).length) return undefined;
    const row = store.db.prepare(
      "SELECT target FROM route_policy_targets WHERE service_id=?",
    ).get(serviceId) as { target: string } | undefined;
    return row?.target;
  } catch (error) {
    if (
      error instanceof Error &&
      /no such table: route_access_policies/.test(error.message)
    ) return undefined;
    throw error;
  }
}
export function hasRoutePolicies(
  store: PlatformDeps["store"],
  serviceId: string,
): boolean {
  try {
    return accesses(store, serviceId).length > 0;
  } catch (error) {
    if (
      error instanceof Error &&
      /no such table: route_access_policies/.test(error.message)
    ) return false;
    throw error;
  }
}
function audit(
  store: PlatformDeps["store"],
  action: string,
  id: string,
  detail: Row,
) {
  store.auditEvent("platform", action, id, JSON.stringify(detail));
}

export async function execute(
  ctx: PlatformContext,
  domain: string,
  action: string,
  raw: Record<string, unknown>,
): Promise<unknown> {
  install(ctx.store);
  const value = object(raw);
  if (action === "list") {
    const table = domain === "access"
      ? "route_access_policies"
      : domain === "rate-limits"
      ? "route_rate_limits"
      : "route_cache_policies";
    return {
      policies: ctx.store.db.prepare(
        `SELECT * FROM ${table} WHERE environment_id=? AND group_id=?`,
      ).all(ctx.environmentId, ctx.groupId),
    };
  }
  if (domain === "access" && action === "issue") {
    const policyId = getId(value.policyId, "policyId"),
      userId = typeof value.userId === "string" ? value.userId : "",
      ttl = positive(value.ttlSeconds ?? 900, "ttlSeconds", 60, 3600),
      policy = ctx.store.db.prepare(
        "SELECT * FROM route_access_policies WHERE id=? AND environment_id=? AND group_id=?",
      ).get(policyId, ctx.environmentId, ctx.groupId) as Row | undefined;
    if (!policy || policy.mode !== "member" || !userId) {
      throw new Error("Member route policy or user is invalid");
    }
    const secret = ctx.store.db.prepare(
      "SELECT encrypted_key FROM route_policy_secrets WHERE service_id=?",
    ).get(String(policy.service_id)) as { encrypted_key: string } | undefined;
    if (!secret) throw new Error("Route policy is unavailable");
    const payload = {
        policyId,
        userId,
        tokenId: randomUUID(),
        expiresAt: Date.now() + ttl * 1000,
      },
      encoded = Buffer.from(JSON.stringify(payload)).toString("base64url"),
      signature = createHmac(
        "sha256",
        ctx.store.vault.decrypt<string>(secret.encrypted_key),
      ).update(encoded).digest("base64url");
    audit(ctx.store, "route.access.issued", policyId, {
      userId,
      expiresAt: payload.expiresAt,
    });
    return {
      token: `kp_route_${encoded}.${signature}`,
      expiresAt: payload.expiresAt,
    };
  }
  const item = service(ctx, getId(value.serviceId, "serviceId")),
    now = Date.now();
  if (domain === "access") {
    const policyId = action === "create" ? randomUUID() : getId(value.id, "id");
    if (action === "create" || action === "update") {
      const prefix = typeof value.pathPrefix === "string" &&
            /^\/(?:[^?]{0,511})$/.test(value.pathPrefix) &&
            !value.pathPrefix.includes("//")
          ? value.pathPrefix.replace(/\/$/, "") || "/"
          : "",
        mode = value.mode === "public" || value.mode === "member"
          ? value.mode
          : null,
        rate = value.rateLimitId == null
          ? null
          : getId(value.rateLimitId, "rateLimitId"),
        cache = value.cachePolicyId == null
          ? null
          : getId(value.cachePolicyId, "cachePolicyId"),
        requestedSensitivePathAction = value.sensitivePathAction === undefined
          ? undefined
          : value.sensitivePathAction === "detect"
          ? "detect" as const
          : value.sensitivePathAction === "block"
          ? "block" as const
          : null,
        requestedMaxConcurrentRequests = value.maxConcurrentRequests === undefined
          ? undefined
          : value.maxConcurrentRequests == null ||
            value.maxConcurrentRequests === ""
          ? null
          : positive(value.maxConcurrentRequests, "maxConcurrentRequests", 1, 10_000);
      if (!prefix || !mode || requestedSensitivePathAction === null || (cache && mode !== "public")) {
        throw new Error("Route access policy is invalid");
      }
      for (
        const [table, reference] of [["route_rate_limits", rate], [
          "route_cache_policies",
          cache,
        ]] as const
      ) {
        if (
          reference &&
          !ctx.store.db.prepare(
            `SELECT 1 FROM ${table} WHERE id=? AND service_id=? AND environment_id=? AND group_id=?`,
          ).get(reference, item.id, ctx.environmentId, ctx.groupId)
        ) throw new Error("Referenced route policy is unavailable");
      }
      return serializeIngressMutation(ctx.store, item.id, async () => {
        const previousOwner = ingressOwner(ctx.store, item.id);
        const previous = action === "update"
          ? ctx.store.db.prepare(
            "SELECT * FROM route_access_policies WHERE id=? AND service_id=? AND group_id=?",
          ).get(policyId, item.id, ctx.groupId) as RouteAccessPolicyRow | undefined
          : undefined;
        if (action === "update" && !previous) {
          throw new Error("Route access policy not found");
        }
        const sensitivePathAction = requestedSensitivePathAction ??
          previous?.sensitive_path_action ?? "detect";
        const maxConcurrentRequests = requestedMaxConcurrentRequests === undefined
          ? previous?.max_concurrent_requests ?? null
          : requestedMaxConcurrentRequests;
        let created = false;
        atomicRouteWrite(ctx.store, () => {
        if (hasScalePolicy(ctx.store, item.id) || !claimIngressOwner(ctx.store, item.id, "route")) {
          throw new Error(
            "A service with an active scale policy cannot use route access policies",
          );
        }
        if (action === "create") {
          new Groups(ctx.store).addMember(ctx.groupId, "route-policy", policyId);
          ctx.store.db.prepare(
            "INSERT INTO route_access_policies(id,service_id,environment_id,group_id,path_prefix,mode,rate_limit_id,cache_policy_id,sensitive_path_action,max_concurrent_requests,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
          ).run(
            policyId,
            item.id,
            ctx.environmentId,
            ctx.groupId,
            prefix,
            mode,
            rate,
            cache,
            sensitivePathAction,
            maxConcurrentRequests,
            now,
            now,
          );
          created = true;
        } else {ctx.store.db.prepare(
            "UPDATE route_access_policies SET path_prefix=?,mode=?,rate_limit_id=?,cache_policy_id=?,sensitive_path_action=?,max_concurrent_requests=?,updated_at=? WHERE id=? AND service_id=? AND group_id=?",
          ).run(prefix, mode, rate, cache, sensitivePathAction, maxConcurrentRequests, now, policyId, item.id, ctx.groupId);
        }
        });
        // Agent failure must leave the prior durable policy and ingress owner
        // intact. No SQLite transaction spans this external await.
        try {
          await sync(ctx, item);
        } catch (error) {
          atomicRouteWrite(ctx.store, () => {
            if (created) {
              ctx.store.db.prepare("DELETE FROM route_access_policies WHERE id=? AND service_id=?")
                .run(policyId, item.id);
              ctx.store.db.prepare("DELETE FROM platform_group_members WHERE group_id=? AND resource_kind='route-policy' AND resource_id=?")
                .run(ctx.groupId, policyId);
            } else if (previous) {
              ctx.store.db.prepare("UPDATE route_access_policies SET path_prefix=?,mode=?,rate_limit_id=?,cache_policy_id=?,sensitive_path_action=?,max_concurrent_requests=?,created_at=?,updated_at=? WHERE id=? AND service_id=?")
                .run(previous.path_prefix, previous.mode, previous.rate_limit_id, previous.cache_policy_id, previous.sensitive_path_action, previous.max_concurrent_requests, previous.created_at, previous.updated_at, policyId, item.id);
            }
            restoreIngressOwner(ctx.store, item.id, previousOwner);
          });
          throw error;
        }
        audit(ctx.store, "route.access.saved", policyId, {
          serviceId: item.id,
          pathPrefix: prefix,
          mode,
            sensitivePathAction,
            maxConcurrentRequests,
        });
        return { id: policyId };
      });
    }
    if (action === "delete") {
      return serializeIngressMutation(ctx.store, item.id, async () => {
        const previousOwner = ingressOwner(ctx.store, item.id);
        const previous = ctx.store.db.prepare(
          "SELECT * FROM route_access_policies WHERE id=? AND service_id=? AND group_id=?",
        ).get(policyId, item.id, ctx.groupId) as RouteAccessPolicyRow | undefined;
        if (!previous) throw new Error("Route access policy not found");
        atomicRouteWrite(ctx.store, () => {
          ctx.store.db.prepare(
            "DELETE FROM route_access_policies WHERE id=? AND service_id=? AND group_id=?",
          ).run(policyId, item.id, ctx.groupId);
        });
        try {
          await sync(ctx, item);
        } catch (error) {
          atomicRouteWrite(ctx.store, () => {
            ctx.store.db.prepare("INSERT INTO route_access_policies(id,service_id,environment_id,group_id,path_prefix,mode,rate_limit_id,cache_policy_id,sensitive_path_action,max_concurrent_requests,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
              .run(previous.id, previous.service_id, previous.environment_id, previous.group_id, previous.path_prefix, previous.mode, previous.rate_limit_id, previous.cache_policy_id, previous.sensitive_path_action, previous.max_concurrent_requests, previous.created_at, previous.updated_at);
            restoreIngressOwner(ctx.store, item.id, previousOwner);
          });
          throw error;
        }
        if (!accesses(ctx.store, item.id).length)
          releaseIngressOwner(ctx.store, item.id, "route");
        return { deleted: true };
      });
    }
  }
  const table = domain === "rate-limits"
      ? "route_rate_limits"
      : "route_cache_policies",
    policyId = action === "create" ? randomUUID() : getId(value.id, "id");
  if (action === "create" || action === "update") {
    const name = typeof value.name === "string" &&
        /^[a-z][a-z0-9-]{0,62}$/.test(value.name)
      ? value.name
      : "";
    if (!name) throw new Error("name is invalid");
    if (domain === "rate-limits") {
      const limit = positive(value.limit, "limit", 1, 1000000),
        window = positive(value.windowSeconds, "windowSeconds", 1, 86400),
        key =
          value.key === "ip" || value.key === "token" || value.key === "user"
            ? value.key
            : null;
      if (!key) throw new Error("key is invalid");
      if (action === "create") {
        new Groups(ctx.store).addMember(ctx.groupId, "route-rate", policyId);
        ctx.store.db.prepare(
          "INSERT INTO route_rate_limits VALUES(?,?,?,?,?,?,?,?,?,?)",
        ).run(
          policyId,
          item.id,
          ctx.environmentId,
          ctx.groupId,
          name,
          limit,
          window,
          key,
          now,
          now,
        );
      } else {ctx.store.db.prepare(
          "UPDATE route_rate_limits SET name=?,limit_count=?,window_seconds=?,key_kind=?,updated_at=? WHERE id=? AND service_id=? AND group_id=?",
        ).run(name, limit, window, key, now, policyId, item.id, ctx.groupId);}
    } else {
      const ttl = positive(value.ttlSeconds, "ttlSeconds", 1, 86400);
      if (action === "create") {
        new Groups(ctx.store).addMember(ctx.groupId, "route-cache", policyId);
        ctx.store.db.prepare(
          "INSERT INTO route_cache_policies VALUES(?,?,?,?,?,?,1,?,?)",
        ).run(
          policyId,
          item.id,
          ctx.environmentId,
          ctx.groupId,
          name,
          ttl,
          now,
          now,
        );
      } else {ctx.store.db.prepare(
          "UPDATE route_cache_policies SET name=?,ttl_seconds=?,epoch=epoch+1,updated_at=? WHERE id=? AND service_id=? AND group_id=?",
        ).run(name, ttl, now, policyId, item.id, ctx.groupId);}
    }
    await sync(ctx, item);
    audit(ctx.store, "route.policy.saved", policyId, {
      serviceId: item.id,
      domain,
    });
    return { id: policyId };
  }
  if (domain === "http-cache" && action === "purge") {
    if (
      ctx.store.db.prepare(
        "UPDATE route_cache_policies SET epoch=epoch+1,updated_at=? WHERE id=? AND service_id=? AND group_id=?",
      ).run(now, policyId, item.id, ctx.groupId).changes !== 1
    ) throw new Error("Cache policy not found");
    await sync(ctx, item);
    return { purged: true };
  }
  if (action === "delete") {
    if (
      ctx.store.db.prepare(
        `DELETE FROM ${table} WHERE id=? AND service_id=? AND group_id=?`,
      ).run(policyId, item.id, ctx.groupId).changes !== 1
    ) throw new Error("Route policy not found");
    await sync(ctx, item);
    return { deleted: true };
  }
  throw new Error("Unsupported route policy action");
}
export async function tick(_deps: PlatformDeps): Promise<void> {}
export async function cleanupGroup(
  deps: PlatformDeps,
  groupId: string,
): Promise<void> {
  install(deps.store);
  const serviceIds = (deps.store.db.prepare(
    "SELECT service_id FROM route_access_policies WHERE group_id=? UNION SELECT service_id FROM route_rate_limits WHERE group_id=? UNION SELECT service_id FROM route_cache_policies WHERE group_id=?",
  ).all(groupId, groupId, groupId) as Array<{ service_id: string }>).map((
    row,
  ) => row.service_id);
  for (const serviceId of serviceIds) {
    await serializeIngressMutation(deps.store, serviceId, async () => {
      const previousOwner = ingressOwner(deps.store, serviceId);
      const removed = Object.fromEntries(([
        "route_access_policies",
        "route_rate_limits",
        "route_cache_policies",
      ] as const).map((table) => [table, deps.store.db.prepare(
        `SELECT * FROM ${table} WHERE group_id=? AND service_id=?`,
      ).all(groupId, serviceId) as SqlRow[]]));
      // Keep no transaction open while Agent work is pending. On failure only
      // these exact service/group rows are restored below.
      atomicRouteWrite(deps.store, () => {
        for (const table of [
          "route_access_policies",
          "route_rate_limits",
          "route_cache_policies",
        ]) deps.store.db.prepare(`DELETE FROM ${table} WHERE group_id=? AND service_id=?`)
          .run(groupId, serviceId);
      });
      const remaining = accesses(deps.store, serviceId);
      const summary = deps.store.state().services.find((service) =>
        service.id === serviceId
      );
      const operational = summary
        ? deps.store.serviceForOperation({
          id: summary.operationId ?? randomUUID(),
          serviceId: summary.id,
          revisionId: summary.revisionId,
          desired: summary.desired,
          kind: "reconcile",
          state: "queued",
          error: null,
          attempts: 0,
          nextAttemptAt: 0,
          createdAt: 0,
          updatedAt: 0,
        })
        : null;
      try {
        if (operational && operational.kind === "web" && operational.port && operational.domains.length) {
          await synchronizeService(deps.store, deps.agent, operational);
        }
      } catch (error) {
        atomicRouteWrite(deps.store, () => {
          for (const [table, rows] of Object.entries(removed) as Array<[string, SqlRow[]]>) {
            for (const row of rows) {
              const columns = Object.keys(row);
              deps.store.db.prepare(
                `INSERT INTO ${table}(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`,
              ).run(...columns.map((column) => row[column]));
            }
          }
          restoreIngressOwner(deps.store, serviceId, previousOwner);
        });
        throw error;
      }
      if (!remaining.length) {
        // A non-web/deleted service has no proxy to remove. Its former Route
        // Access owner is nevertheless no longer a public ingress owner.
        releaseIngressOwner(deps.store, serviceId, "route");
      } else if (operational && operational.kind === "web") {
        // A different Group still protects this service. Keep (or repair) its
        // ownership while the proxy above is refreshed with only those rows.
        setIngressOwner(deps.store, serviceId, "route");
      }
    });
  }
}
export const removeGroup = cleanupGroup;
