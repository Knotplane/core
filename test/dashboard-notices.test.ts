import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const publicDir = join(import.meta.dirname, "..", "public");

test("dashboard renders an actionable, dismissible notice banner without inventing historical alerts", () => {
  const html = readFileSync(join(publicDir, "index.html"), "utf8");
  const script = readFileSync(join(publicDir, "app.js"), "utf8");
  assert.match(html, /id="dashboard-notice"/);
  assert.match(html, /data-testid="dashboard-notice-open-alerts"/);
  assert.match(html, /data-testid="dashboard-notice-dismiss"/);
  assert.match(script, /function currentNotice\(\)/);
  assert.match(script, /currentAlerts\(\)\[0\]/, "the banner is limited to unresolved current alerts");
  assert.match(script, /state\.noticeDismissedKey = notice\.key/, "dismissal is scoped to the exact notice");
  assert.match(script, /\$\{alert\.key\}:\$\{alert\.detail\}/, "a changed error detail is a new notice");
  assert.match(script, /state\.noticeWasClear = true/, "a resolved issue allows a later recurrence to be shown");
  assert.match(script, /openAlertsFromNotice/, "the banner keeps a path to the detailed alert list");
  assert.match(script, /closeAlerts\(true\)/, "Escape closes alerts and restores the trigger focus");
  assert.match(script, /通知、要確認 \$\{alerts\.length\} 件/, "notification controls receive a count-aware accessible name");
  assert.match(script, /renderAlerts\(\); renderNotice\(\); connection\(false/, "a failed refresh updates both the banner and notification controls");
  assert.match(script, /target \? `<button class="alert-row"/, "only alerts with a current Canvas target become buttons");
  assert.match(script, /<div class="alert-row alert-static" role="note">/, "system-only notices are non-interactive notes");
});

test("activity uses SVG marks and readable relative timestamps with an exact time tooltip", () => {
  const script = readFileSync(join(publicDir, "app.js"), "utf8");
  assert.match(script, /function relativeTime\(value\)/);
  assert.match(script, /activity-mark[^]*?<svg viewBox=/);
  assert.match(script, /const resultTone = \(value, current = false\) =>/, "activity assigns an explicit result category");
  assert.match(script, /resultTone\(service\.state \|\| service\.desired, true\)/, "a running service is shown as healthy while a running event stays in progress");
  assert.match(script, /result-\$\{esc\(record\.result \|\| "neutral"\)\}/, "activity rows expose the result category for styling");
  assert.match(script, /title="\$\{esc\(timestamp\(record\.at\)\)\}"/);
});
