import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const publicDir = join(import.meta.dirname, "..", "public");

test("Canvas exposes staged RPC contracts without replacing the private network", () => {
  const app = readFileSync(join(publicDir, "app.js"), "utf8");
  const canvas = readFileSync(join(publicDir, "canvas.js"), "utf8");
  const platform = readFileSync(join(publicDir, "platform.css"), "utf8");
  assert.match(app, /\/rpc\/plan/, "RPC configuration uses the narrow Change planning endpoint");
  assert.match(app, /\/rpc\/usage/, "receiver method usage is available from the inspector");
  assert.match(app, /呼び出し先を追加/, "callers choose an RPC client binding from the Canvas");
  assert.match(app, /rpcBindings/, "ordinary service edits retain RPC client declarations");
  assert.match(app, /既存のBindingに使われています/, "alias collisions are surfaced before planning");
  assert.match(canvas, /rpcBindings/, "RPC bindings appear as ordinary directionless Canvas connections");
  assert.match(canvas, /onEdge\?\.\(edge\.source, edge\.target, edge\)/, "an RPC connection reopens its scoped editor");
  assert.match(canvas, /const paintNow = \(\) =>/, "first paint has a synchronous path when animation frames are deferred");
  assert.match(canvas, /!graph\.painted \|\| environmentChanged \|\| layoutChanged \|\| compositionChanged/, "initial, viewport, environment, and composition updates bypass animation-frame scheduling");
  assert.match(app, /inputSchemaDetail/, "complex RPC input schemas have an explicit detailed editor");
  assert.match(app, /outputSchemaDetail/, "complex RPC output schemas have an explicit detailed editor");
  assert.match(app, /既存の複雑なschemaはここに保持されます/, "editing an existing complex method preserves its detailed schema");
  assert.match(app, /rpc-binding-row/, "each RPC target keeps its edit and removal actions in one row");
  assert.match(app, /公開メソッド/, "the inspector uses a concise provider heading");
  assert.match(app, /呼び出し履歴/, "the inspector names receiver activity as call history");
  assert.match(platform, /#inspector \.rpc-binding-row/, "RPC target rows remain scoped to the inspector");
  assert.match(platform, /grid-template-columns: minmax\(0, 1fr\) auto/, "RPC target removal remains beside its target on wide panels");
});

test("Canvas frame keeps real operations and passkeys outside the graph", () => {
  const app = readFileSync(join(publicDir, "app.js"), "utf8");
  const canvas = readFileSync(join(publicDir, "canvas.js"), "utf8");
  const html = readFileSync(join(publicDir, "index.html"), "utf8");
  const styles = readFileSync(join(publicDir, "styles.css"), "utf8");
  assert.match(html, /id="activity-panel"/, "Activity has a persistent, independently closable panel");
  assert.match(html, /id="passkey-panel"/, "the account passkey UI has a dedicated drawer, not a header mount");
  assert.match(html, /passkey\.css/, "passkey styles are loaded with the application");
  assert.match(html, /passkey\.js" defer/, "passkey logic is deferred alongside the application");
  assert.match(app, /activityEvents/, "Activity prefers recorded service events over decorative current-state entries");
  assert.match(html, /id="passkey-open"/, "the account drawer has an actual open control");
  assert.match(app, /has-inspector/, "selecting and closing a service controls the inspector overlay state");
  assert.match(app, /has-activity-panel/, "Activity open and close state is available to responsive controls");
  assert.match(app, /compactActivityQuery/, "tablet-width Activity defaults and viewport changes use a shared breakpoint");
  assert.match(app, /Redis互換（Valkey）/, "the resource creation and inspector labels explain Valkey is Redis compatible");
  assert.match(canvas, /kp-service-group/, "public services can be visually grouped without affecting private networking");
  assert.match(canvas, /元に戻す/, "the canvas offers a real undo control");
  assert.match(canvas, /role: "group", "aria-label": "サービス間の接続"/, "the connection SVG exposes its interactive contents to assistive technology");
  assert.match(canvas, /の接続を編集/, "keyboard connection controls have an action-oriented accessible name");
  assert.match(canvas, /class: `kp-connection[\s\S]*?"aria-hidden": "true"/, "only decorative connection strokes are hidden from assistive technology");
  assert.match(styles, /\.activity-panel \{ border:1px/, "Activity is visually a separate panel on desktop");
  assert.match(styles, /\.inspector \{ height:calc\(100vh - 50px\); top:50px; z-index:13/, "the inspector starts below the fixed header");
  assert.match(styles, /\.modal-backdrop \{ z-index:40/, "modals remain usable above every drawer");
  assert.match(styles, /visibility:hidden/, "tablet Activity hides overlapped actions from keyboard focus as well as pointer input");
});
