import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");

test("implements the Canvas operations panel as a React component", () => {
  const component = readFileSync(join(root, "web", "Platform.tsx"), "utf8");
  const dashboard = readFileSync(join(root, "web", "Dashboard.tsx"), "utf8");
  const panelSources = [
    "Platform.tsx",
    "PlatformAutomation.tsx",
    "PlatformExtensions.tsx",
    "PlatformObservability.tsx",
    "PlatformRuntime.tsx",
    "PlatformTeam.tsx",
    "PlatformTraffic.tsx",
    "PlatformVolumeBackups.tsx",
  ].map((file) => readFileSync(join(root, "web", file), "utf8")).join("\n");
  const css = readFileSync(join(root, "public", "platform.css"), "utf8");
  assert.match(component, /export function Platform/);
  assert.match(panelSources, /isPlatformApprovalRequired/);
  assert.match(component, /onTab/);
  assert.match(panelSources, /queues/, "Queue actions remain discoverable in the panel");
  assert.match(panelSources, /environmentId/, "uses the Canvas-selected environment through component props");
  assert.match(panelSources, /targetResourceId/, "Binding creation selects an exact resource");
  assert.match(panelSources, /Capabilityを発行しました/, "capability tokens are surfaced once");
  assert.match(
    panelSources,
    /Resource Groupが必要です/,
    "group-scoped resources guide an environment-default user to create a group",
  );
  assert.match(
    panelSources,
    /setGroupId\(result\.id\)/,
    "a newly created group becomes the active scope before a resource form can run",
  );
  assert.match(panelSources, /platformScope/, "the active Project, Environment, and Group form one reset scope");
  assert.match(panelSources, /setQueueId\(null\)/, "a scope switch clears the selected Queue");
  assert.match(panelSources, /setLeases\(\[\]\)/, "a scope switch clears outstanding Queue leases");
  assert.match(panelSources, /setApproval\(null\)/, "a scope switch clears pending approval state");
  assert.match(
    panelSources,
    /listRequests\.current\.clear\(\)/,
    "a scope switch invalidates in-flight list cache",
  );
  assert.match(panelSources, /publishDynamic/, "trusted session workers can publish a bounded dynamic site");
  assert.match(panelSources, /session-sandbox/, "Sandbox runs are available from a Session");
  assert.match(panelSources, /app-tools/, "named application tools are available in the operations panel");
  assert.match(panelSources, /detail: true/, "the runtime panel opts into the redacted detailed usage report");
  assert.match(panelSources, /recentRuns/, "recent runtime outcomes are rendered without source or output values");
  assert.match(panelSources, /platform-metering-note/, "unavailable meters are disclosed instead of being estimated");
  assert.match(panelSources, /platform-metering-values/, "available runtime meter values are shown distinctly from unavailable values");
  assert.match(panelSources, /observability\/projects/, "Observability projects can be managed from the monitoring panel");
  assert.match(panelSources, /github-candidates/, "Issue details load only verified GitHub pull request candidates");
  assert.match(panelSources, /allowedOrigins/, "browser ingest requires an explicit Origin allowlist");
  assert.match(panelSources, /queueFull/, "ingestion loss reasons are rendered separately from accepted events");
  assert.match(panelSources, /nativeDeployment/, "native Issues expose their deployed service and revision");
  assert.match(panelSources, /サービスのデプロイ画面を開く/, "native Issues navigate back to the existing service deployment view");
  assert.match(component, /onOpenNativeService/, "the monitoring drawer can select the scoped native service in Canvas");
  assert.match(panelSources, /invitation-token/, "team invitation tokens are only surfaced in the one-time modal");
  assert.match(panelSources, /scopeText/, "team roles disclose their Project or Environment scope");
  assert.match(
    panelSources,
    /targetAction/,
    "application tools and bindings keep explicit operation allowlists",
  );
  assert.match(panelSources, /timezone/, "Cron timezone is submitted from the panel");
  assert.match(panelSources, /minReplicas/, "scale min and max controls are submitted from the panel");
  assert.match(panelSources, /ai_propose/, "AI drafts are explicitly created as proposals");
  assert.match(
    panelSources,
    /artifacts\.includes\("index\.html"\)/,
    "a generated Sandbox index can be previewed by explicit paths",
  );
  assert.match(
    component,
    /projectId.*environmentId/s,
    "the operations drawer receives the Canvas-selected scope",
  );
  assert.match(dashboard, /Preview URL/, "preview environments disclose their actual URL in the Canvas header");
  assert.match(dashboard, /外部共有できます/, "a configured public preview URL is distinguished from localhost");
  assert.match(dashboard, /copyPreviewUrl/, "preview URLs can be copied without exposing credentials");
  assert.match(css, /platform-drawer/);
  assert.match(css, /max-width: 680px/);
  assert.equal(existsSync(join(root, "public", "platform.js")), false, "legacy platform script is retired");
});
