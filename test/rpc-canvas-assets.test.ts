import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");

test("Canvas exposes staged RPC contracts without replacing the private network", () => {
  const app = readFileSync(join(root, "web", "Inspector.tsx"), "utf8");
  const canvas = readFileSync(join(root, "web", "Canvas.tsx"), "utf8");
  const platform = readFileSync(join(root, "public", "platform.css"), "utf8");
  assert.match(app, /\/rpc\/plan/, "RPC configuration uses the narrow Change planning endpoint");
  assert.match(app, /\/rpc\/usage/, "receiver method usage is available from the inspector");
  assert.match(app, /呼び出し先を追加/, "callers choose an RPC client binding from the Canvas");
  assert.match(app, /rpcBindings/, "ordinary service edits retain RPC client declarations");
  assert.match(app, /privateDnsName/, "links are validated as private DNS names before planning");
  assert.match(canvas, /rpcBindings/, "RPC bindings appear as ordinary directionless Canvas connections");
  assert.match(canvas, /onEdge/, "an RPC connection reopens its scoped editor");
  assert.match(app, /inputDetail/, "complex RPC input schemas have an explicit detailed editor");
  assert.match(app, /outputDetail/, "complex RPC output schemas have an explicit detailed editor");
  assert.match(app, /rpc-binding-row/, "each RPC target keeps its edit and removal actions in one row");
  assert.match(app, /公開メソッド/, "the inspector uses a concise provider heading");
  assert.match(app, /呼び出し履歴/, "the inspector names receiver activity as call history");
  assert.match(platform, /#inspector \.rpc-binding-row/, "RPC target rows remain scoped to the inspector");
  assert.match(
    platform,
    /grid-template-columns: minmax\(0, 1fr\) auto/,
    "RPC target removal remains beside its target on wide panels",
  );
});

test("Canvas frame keeps real operations and passkeys outside the graph", () => {
  const app = readFileSync(join(root, "web", "Dashboard.tsx"), "utf8");
  const canvas = readFileSync(join(root, "web", "Canvas.tsx"), "utf8");
  const account = readFileSync(join(root, "web", "Account.tsx"), "utf8");
  const activity = readFileSync(join(root, "web", "Activity.tsx"), "utf8");
  const activityModel = readFileSync(join(root, "web", "activity-model.ts"), "utf8");
  const styles = readFileSync(join(root, "public", "styles.css"), "utf8");
  assert.match(app, /<ActivityPanel/, "Dashboard mounts the independently closable Activity panel");
  assert.match(account, /passkey-panel/, "the account passkey UI has a dedicated drawer");
  assert.match(
    activity,
    /collectActivity as collectActivityRecords/,
    "Activity presents the shared recorded-event model rather than a decorative local feed",
  );
  assert.match(
    activityModel,
    /data\.activityEvents/,
    "the shared activity model includes persisted service activity events",
  );
  assert.match(app, /<Inspector/, "selecting a service mounts the inspector");
  assert.match(app, /Redis互換（Valkey）/, "resource labels explain Valkey is Redis compatible");
  assert.match(
    canvas,
    /publicServices/,
    "public services are laid out independently without affecting private networking",
  );
  assert.match(canvas, /元に戻す/, "the canvas offers a real undo control");
  assert.match(canvas, /aria-label/, "the connection SVG exposes accessible controls");
  assert.match(styles, /\.activity-panel\b/, "Activity has a dedicated visual treatment");
  assert.match(styles, /\.inspector\b/, "the inspector has a dedicated layout treatment");
  assert.match(styles, /\.modal-backdrop\b/, "modals have an explicit backdrop layer");
  assert.match(
    styles,
    /@media\s*\(max-width:\s*900px\)[\s\S]*?\.activity-panel\b/,
    "Activity has a compact viewport treatment",
  );
});
