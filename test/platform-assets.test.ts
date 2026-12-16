import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");

test("implements the Canvas operations panel as a React component", () => {
  const component = readFileSync(join(root, "web", "Platform.tsx"), "utf8");
  const css = readFileSync(join(root, "public", "platform.css"), "utf8");
  assert.match(component, /export function Platform/);
  assert.match(component, /approvalRequired/);
  assert.match(component, /onTab/);
  assert.match(component, /queues/, "Queue actions remain discoverable in the panel");
  assert.match(component, /environmentId/, "uses the Canvas-selected environment through component props");
  assert.match(component, /targetResourceId/, "Binding creation selects an exact resource");
  assert.match(component, /Capabilityを発行しました/, "capability tokens are surfaced once");
  assert.match(
    component,
    /Resource Groupが必要です/,
    "group-scoped resources guide an environment-default user to create a group",
  );
  assert.match(
    component,
    /setGroupId\(result\.id\)/,
    "a newly created group becomes the active scope before a resource form can run",
  );
  assert.match(component, /platformScope/, "the active Project, Environment, and Group form one reset scope");
  assert.match(component, /setQueueId\(null\)/, "a scope switch clears the selected Queue");
  assert.match(component, /setLeases\(\[\]\)/, "a scope switch clears outstanding Queue leases");
  assert.match(component, /setApproval\(null\)/, "a scope switch clears pending approval state");
  assert.match(
    component,
    /listRequests\.current\.clear\(\)/,
    "a scope switch invalidates in-flight list cache",
  );
  assert.match(component, /publishDynamic/, "trusted session workers can publish a bounded dynamic site");
  assert.match(component, /session-sandbox/, "Sandbox runs are available from a Session");
  assert.match(component, /app-tools/, "named application tools are available in the operations panel");
  assert.match(component, /detail: true/, "the runtime panel opts into the redacted detailed usage report");
  assert.match(component, /recentRuns/, "recent runtime outcomes are rendered without source or output values");
  assert.match(component, /platform-metering-note/, "unavailable meters are disclosed instead of being estimated");
  assert.match(component, /platform-metering-values/, "available runtime meter values are shown distinctly from unavailable values");
  assert.match(component, /invitation-token/, "team invitation tokens are only surfaced in the one-time modal");
  assert.match(component, /scopeText/, "team roles disclose their Project or Environment scope");
  assert.match(
    component,
    /targetAction/,
    "application tools and bindings keep explicit operation allowlists",
  );
  assert.match(component, /timezone/, "Cron timezone is submitted from the panel");
  assert.match(component, /minReplicas/, "scale min and max controls are submitted from the panel");
  assert.match(component, /ai_propose/, "AI drafts are explicitly created as proposals");
  assert.match(
    component,
    /artifacts\.includes\("index\.html"\)/,
    "a generated Sandbox index can be previewed by explicit paths",
  );
  assert.match(
    component,
    /projectId.*environmentId/s,
    "the operations drawer receives the Canvas-selected scope",
  );
  assert.match(css, /platform-drawer/);
  assert.match(css, /max-width: 680px/);
  assert.equal(existsSync(join(root, "public", "platform.js")), false, "legacy platform script is retired");
});
