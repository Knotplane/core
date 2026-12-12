import { serve } from "@hono/node-server";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { AgentClient } from "./agent-client.ts";
import { createApp } from "./app.ts";
import { Reconciler } from "./reconciler.ts";
import { Store } from "./store.ts";
import { ResourceReconciler } from "./resource-reconciler.ts";
import { Changes } from "./changes.ts";
import { GitHub } from "./github.ts";
import { Backups } from "./backups.ts";

const dataDir = resolve(process.env.DATA_DIR ?? ".data");
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const agentSocket = resolve(
  process.env.AGENT_SOCKET ?? `${dataDir}/agent.sock`,
);
const store = new Store(dataDir);
store.setupToken();
const resources = store.resources;
const agent = new AgentClient(agentSocket, 10 * 60_000);
const reconciler = new Reconciler(store, agent);
const resourceReconciler = new ResourceReconciler(resources, store, agent);
const changes = new Changes(store);
const github = new GitHub(store, changes);
const backups = new Backups(store, resources, agent);
backups.recover();
const stopResourceReconciler = resourceReconciler.start();
const stopReconciler = reconciler.start();
const app = createApp({
  store,
  agent,
  reconciler,
  resources,
  resourceReconciler,
  changes,
  github,
  backups,
  publicDir: resolve("public"),
  sessionTtlMs: 12 * 60 * 60 * 1_000,
});
const changeTick = setInterval(() => {
  try {
    changes.tick();
  } catch {
    // A following tick resumes durable reconciliation without logging change data.
  }
}, 1_000);
changeTick.unref();
const backupTick = setInterval(() => {
  void backups.tick();
}, 750);
backupTick.unref();
const port = Number.parseInt(process.env.PORT ?? "4310", 10);
const host = process.env.HOST ?? "127.0.0.1";
const server = serve({ fetch: app.fetch, port, hostname: host }, () =>
  console.log(`Knotplane control plane listening on http://${host}:${port}`),
);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    stopReconciler();
    stopResourceReconciler();
    clearInterval(changeTick);
    clearInterval(backupTick);
    server.close(() => {
      store.close();
      process.exit(0);
    });
  });
