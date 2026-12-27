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
import { GitHubApp } from "./github-app.ts";
import { GitHubChecks } from "./github-checks.ts";
import { GitHubSource } from "./github-source.ts";
import { Backups } from "./backups.ts";
import { ServiceVolumeBackups } from "./service-volume-backups.ts";
import { Platform } from "./platform.ts";
import { createSitesServer } from "./sites-server.ts";
import { renderDynamicSite } from "./runtime.ts";
import { PasskeyManager, passkeyConfigFromEnvironment } from "./passkeys.ts";
import { adminBootstrapFromEnvironment, resolvePasskeyAdminDomain } from "./admin-bootstrap.ts";
import { TrafficCollector } from "./traffic.ts";
import { HostUpdateControl } from "./host-update.ts";

const dataDir = resolve(process.env.DATA_DIR ?? ".data");
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const agentSocket = resolve(
  process.env.AGENT_SOCKET ?? `${dataDir}/agent.sock`,
);
const store = new Store(dataDir);
const passkeyConfig = passkeyConfigFromEnvironment();
const passkeys = passkeyConfig ? new PasskeyManager(store, passkeyConfig) : null;
const adminBootstrap = adminBootstrapFromEnvironment();
const passkeyAdminDomain = await resolvePasskeyAdminDomain(adminBootstrap, passkeyConfig?.origin, store.adminDomain());
adminBootstrap.publish(store.adminDomain() ?? passkeyAdminDomain);
store.setupToken();
const resources = store.resources;
const agent = new AgentClient(agentSocket, 10 * 60_000);
const githubChecksEnabled = process.env.KNOTPLANE_GITHUB_CHECKS === "1";
const githubApp = new GitHubApp(store, fetch, githubChecksEnabled);
const githubSource = new GitHubSource(store, githubApp, agentSocket);
const reconciler = new Reconciler(store, agent, githubSource);
const resourceReconciler = new ResourceReconciler(resources, store, agent);
const changes = new Changes(store);
const githubChecks = new GitHubChecks(store, githubChecksEnabled ? githubApp : null);
const github = new GitHub(store, changes, githubChecks);
const backups = new Backups(store, resources, agent);
const serviceVolumeBackups = new ServiceVolumeBackups(store, agent);
const traffic = new TrafficCollector(store, agent);
const hostUpdate = HostUpdateControl.fromEnvironment();
const platform = new Platform({ store, agent, backups, changes });
backups.recover();
serviceVolumeBackups.recover();
const stopTraffic = traffic.start();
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
  githubApp,
  backups,
  serviceVolumeBackups,
  platform,
  passkeys,
  adminBootstrap,
  passkeyAdminDomain,
  traffic,
  hostUpdate,
  publicDir: resolve("dist/web"),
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
const githubChecksTick = setInterval(() => { void githubChecks.tick(); }, 1_000);
githubChecksTick.unref();
const backupTick = setInterval(() => {
  void backups.tick();
}, 750);
backupTick.unref();
const serviceVolumeBackupTick = setInterval(() => {
  void serviceVolumeBackups.tick();
}, 5_000);
serviceVolumeBackupTick.unref();
const platformTick = setInterval(() => { void platform.tick(); }, 1_000);
platformTick.unref();
const port = Number.parseInt(process.env.PORT ?? "4310", 10);
const host = process.env.HOST ?? "127.0.0.1";
const sitesPort = Number.parseInt(process.env.KNOTPLANE_SITES_PORT ?? "4311", 10);
const sitesUrl = process.env.KNOTPLANE_SITES_URL ?? "http://sites.localhost:4311";
if (!Number.isInteger(sitesPort) || sitesPort < 1 || sitesPort > 65_535) throw new Error("KNOTPLANE_SITES_PORT is invalid");
if (new URL(sitesUrl).protocol !== "http:" && new URL(sitesUrl).protocol !== "https:") throw new Error("KNOTPLANE_SITES_URL is invalid");
const server = serve({ fetch: app.fetch, port, hostname: host }, () =>
  console.log(`Knotplane control plane listening on http://${host}:${port}`),
);
const sitesServer = createSitesServer(store, sitesUrl, (request) => renderDynamicSite(store, agent, request));
sitesServer.listen(sitesPort, host);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    stopReconciler();
    stopResourceReconciler();
    clearInterval(changeTick);
    clearInterval(githubChecksTick);
    clearInterval(backupTick);
    clearInterval(serviceVolumeBackupTick);
    clearInterval(platformTick);
    stopTraffic();
    sitesServer.close(() => server.close(() => {
      store.close();
      process.exit(0);
    }));
  });
