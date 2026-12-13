import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const publicDir = join(import.meta.dirname, "..", "public");

test("loads the Canvas operations panel as separate public assets", () => {
  const html = readFileSync(join(publicDir, "index.html"), "utf8");
  const script = readFileSync(join(publicDir, "platform.js"), "utf8");
  const css = readFileSync(join(publicDir, "platform.css"), "utf8");
  assert.match(html, /platform\.css/);
  assert.match(html, /platform\.js/);
  assert.match(script, /approvalRequired/);
  assert.match(script, /data-p-open/);
  assert.match(
    script,
    /queues/,
    "Queue actions remain discoverable in the panel",
  );
  assert.match(
    script,
    /knotplane:scope/,
    "uses the Canvas-selected environment",
  );
  assert.match(
    script,
    /targetResourceId/,
    "Binding creation selects an exact resource",
  );
  assert.match(
    script,
    /Capabilityを発行しました/,
    "capability tokens are surfaced once",
  );
  assert.match(
    script,
    /Resource Groupが必要です/,
    "group-scoped resources guide an environment-default user to create a group",
  );
  assert.match(
    script,
    /f\.dataset\.pf === "group" && r\?\.id\) st\.groupId = r\.id/,
    "a newly created group becomes the active scope before a resource form can run",
  );
  assert.match(
    script,
    /st\.groupId = null/,
    "a Canvas environment switch clears the former group's scope",
  );
  assert.match(
    script,
    /publishDynamic/,
    "trusted session workers can publish a bounded dynamic site",
  );
  assert.match(script, /session-sandbox/, "Sandbox runs are available from a Session");
  assert.match(script, /app-tools/, "named application tools are available in the operations panel");
  assert.match(script, /data-p-tool-revoke/, "application tools can be revoked from the panel");
  assert.match(script, /timezone: o\.timezone/, "Cron timezone is submitted from the panel");
  assert.match(script, /minReplicas/, "scale min and max controls are submitted from the panel");
  assert.match(script, /ai-proposal/, "AI drafts are explicitly created as proposals");
  assert.match(script, /data-p-sandbox-preview/, "a generated Sandbox index can be previewed by explicit paths");
  assert.match(
    script,
    /environment-actions/,
    "the operations button is remounted after Canvas updates",
  );
  assert.match(css, /platform-drawer/);
  assert.match(css, /max-width: 680px/);
});
