import http from "node:http";
import { EventEmitter } from "node:events";
import { rpcClient, serveRPC } from "./rpc/index.js";
import { DiscordShardRouter, installDiscordShardRpc } from "./rpc/discord.js";

const role = process.env.KNOTPLANE_RPC_FIXTURE_ROLE;
const providerPort = 3101;
const guildId = "175928847299117063";

const contract = {
  getGuild: {
    input: ["string"],
    output: { nullable: { object: { id: "string", name: "string", memberCount: "number" } } },
    timeoutMs: 1_500,
    maxConcurrent: 8,
    routing: ["shard", "route"],
  },
  getStats: {
    input: [],
    output: { object: { guilds: "number", ping: "number" } },
    timeoutMs: 1_500,
    maxConcurrent: 8,
    routing: ["shard", "broadcast"],
  },
};

function json(response, status, body) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

/** A one-shard structural ShardingManager fixture; it exercises real adapter IPC. */
function shardRouter(handlers) {
  const managerSide = new EventEmitter();
  const shardSide = new EventEmitter();
  managerSide.id = 0;
  shardSide.id = 0;
  managerSide.send = (message) => { queueMicrotask(() => shardSide.emit("message", structuredClone(message))); return true; };
  shardSide.send = (message) => { queueMicrotask(() => managerSide.emit("message", structuredClone(message))); return true; };
  const release = installDiscordShardRpc(shardSide, handlers);
  const router = new DiscordShardRouter({ shards: new Map([[0, managerSide]]) }, {
    shardCount: 1, defaultShardId: 0, maxBroadcastShards: 1, timeoutMs: 1_500,
  });
  return { router, close: () => { router.close(); release(); } };
}

if (role === "bot") {
  const handlers = {
    getGuild(id) {
      return id === guildId ? { id, name: "Knotplane fixture", memberCount: 42 } : null;
    },
    getStats() {
      return { guilds: 2, ping: 7 };
    },
  };
  const shards = shardRouter(handlers);
  await serveRPC(handlers, { host: "0.0.0.0", version: "v1", router: (call) => shards.router.dispatch(call) });
  process.once("SIGTERM", () => shards.close());
  process.once("SIGINT", () => shards.close());
} else if (role === "web") {
  const binding = () => rpcClient("BOT", { service: "rpc-bot", version: "v1", methods: contract });
  http.createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://fixture.local").pathname;
    try {
      if (path === "/health") return json(response, 200, { ok: true });
      if (path === "/call") {
        const bot = binding();
        const stats = await bot.getStats();
        const guild = await bot.route(guildId).getGuild(guildId);
        return json(response, 200, { stats, guild });
      }
      if (path === "/unsigned") {
        const upstream = await fetch(`http://rpc-bot.knotplane.internal:${providerPort}/_knotplane/rpc/v1/getStats`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ args: [] }),
        });
        return json(response, 200, { status: upstream.status });
      }
      if (path === "/invalid") {
        let code = "none";
        try { await binding().getGuild(123); } catch (failure) { code = failure && typeof failure === "object" && "code" in failure ? String(failure.code) : "error"; }
        return json(response, 200, { code });
      }
      return json(response, 404, { error: "Not found" });
    } catch {
      return json(response, 503, { error: "RPC fixture request failed" });
    }
  }).listen(Number.parseInt(process.env.PORT ?? "3000", 10), "0.0.0.0");
} else {
  throw new Error("KNOTPLANE_RPC_FIXTURE_ROLE must be bot or web");
}
