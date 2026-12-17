import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
const read = (...parts: string[]) => readFileSync(join(root, ...parts), "utf8");

test("the distributable media image uses Debian Chromium with explicit Playwright configuration", () => {
  const dockerfile = read("Dockerfile.media-worker");
  assert.match(dockerfile, /^FROM node:24\.15\.0-bookworm-slim$/m);
  assert.match(dockerfile, /apt-get install -y --no-install-recommends[\s\S]*\bchromium\b/);
  assert.doesNotMatch(dockerfile, /mcr\.microsoft\.com\/playwright/);
  assert.match(dockerfile, /useradd --uid 1001 --gid 1001/);
  assert.match(dockerfile, /KNOTPLANE_BROWSER_EXECUTABLE=\/usr\/bin\/chromium/);
  assert.match(dockerfile, /PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1/);
  assert.match(dockerfile, /COPY LICENSE THIRD_PARTY_NOTICES\.md \.\//);
  assert.match(dockerfile, /COPY licenses\/SHARP-LIBVIPS-THIRD-PARTY-NOTICES\.md/);
  assert.match(dockerfile, /\/usr\/share\/doc\/<package>\/copyright/);
  assert.match(dockerfile, /DEBIAN-PACKAGES\.tsv/);
  assert.match(dockerfile, /DEBIAN-SOURCE-URLS\.txt/);
  assert.match(dockerfile, /LGPL-3\.0\.txt/);
  assert.match(dockerfile, /GPL-3\.0\.txt/);

  const worker = read("src", "media-worker", "main.ts");
  assert.match(worker, /process\.env\.KNOTPLANE_BROWSER_EXECUTABLE \|\| undefined/);
  assert.match(worker, /\.\.\.\(executablePath \? \{ executablePath \} : \{\}\)/);
  assert.match(worker, /"--host-resolver-rules=MAP \* 0\.0\.0\.0, EXCLUDE localhost"/);
});

test("media-worker notices point to the distributed browser and native dependency notices", () => {
  const notices = read("THIRD_PARTY_NOTICES.md");
  assert.match(notices, /\/usr\/share\/doc\/<package>\/copyright/);
  assert.match(notices, /playwright-core\/ThirdPartyNotices\.txt/);
  assert.match(notices, /sharp-libvips/);
  assert.match(notices, /sources\.debian\.org/);
});
