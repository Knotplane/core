const maximumWatchPaths = 32;
const maximumWatchPathBytes = 256;
// GitHub documents `commits` as a required array with a maximum of 2048.
// Without the optional count metadata, a 2048-entry list could be truncated,
// so the raw-payload proof below accepts at most 2047 entries.
const maximumCommits = 2048;
const sha = /^[0-9a-f]{40,64}$/;
const controls = /[\u0000-\u001f\u007f-\u009f]/;
const forbiddenWatchCharacters = /[\\,*?\[\]{}]/;

/**
 * Parses a deliberately small, non-glob monorepo watch list. An empty list
 * means every push is relevant; null distinguishes invalid configuration.
 */
export function parseWatchPaths(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > maximumWatchPaths) return null;
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string" || !validUtf8(entry) || [...entry].length === 0 || [...entry].length > maximumWatchPathBytes)
      return null;
    if (entry !== entry.trim() || entry.startsWith("/") || entry.endsWith("/") || entry.includes("//") || controls.test(entry) || forbiddenWatchCharacters.test(entry))
      return null;
    const segments = entry.split("/");
    if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) return null;
    if (seen.has(entry)) return null;
    seen.add(entry);
    result.push(entry);
  }
  return result;
}

/**
 * Returns true only when GitHub's complete push diff proves no watched path
 * changed. Any omitted, malformed, truncated, force-pushed, or inconsistent
 * payload is conservatively deployable (false).
 */
export function canSkipPush(
  watchPaths: string[],
  payload: Record<string, unknown>,
  previousSha: string | null,
): boolean {
  if (watchPaths.length === 0 || !validWatchPaths(watchPaths)) return false;
  if (!validSha(previousSha)) return false;
  if (payload.before !== previousSha || !validSha(payload.after)) return false;
  if (payload.created !== false || payload.deleted !== false || payload.forced !== false) return false;
  if (payload.truncated !== undefined && payload.truncated !== false) return false;
  if (payload.commits_truncated !== undefined && payload.commits_truncated !== false) return false;
  if (!Array.isArray(payload.commits) || payload.commits.length < 1 || payload.commits.length > maximumCommits) return false;
  const hasSize = Object.hasOwn(payload, "size");
  const hasDistinctSize = Object.hasOwn(payload, "distinct_size");
  // These counters are not listed in GitHub's current push payload contract.
  // If a proxy supplies one, require the pair and exact agreement rather than
  // treating a partial counter as proof that the commit list is complete.
  if (hasSize !== hasDistinctSize) return false;
  if (hasSize) {
    if (!Number.isSafeInteger(payload.size) || payload.size !== payload.commits.length ||
      !Number.isSafeInteger(payload.distinct_size) || payload.distinct_size !== payload.commits.length)
      return false;
  } else {
    // GitHub guarantees `head_commit` and caps commits at 2048. A matching
    // head plus a list smaller than that cap is the raw-payload proof used
    // when non-contract count metadata is absent.
    const head = payload.head_commit;
    if (!record(head) || !validSha(head.id) || head.id !== payload.after || payload.commits.length >= maximumCommits) return false;
  }

  const commits = payload.commits;
  const final = commit(commits.at(-1));
  if (!final || final.id !== payload.after) return false;
  const ids = new Set<string>();
  let hasChangedPath = false;
  for (const value of commits) {
    const item = commit(value);
    if (!item || ids.has(item.id)) return false;
    ids.add(item.id);
    for (const paths of [item.added, item.modified, item.removed]) {
      for (const path of paths) {
        hasChangedPath = true;
        if (watchPaths.some((watchPath) => overlaps(watchPath, path))) return false;
      }
    }
  }
  return hasChangedPath;
}

type Commit = { id: string; added: string[]; modified: string[]; removed: string[] };

function validWatchPaths(value: string[]): boolean {
  return parseWatchPaths(value) !== null;
}

function commit(value: unknown): Commit | null {
  if (!record(value) || !validSha(value.id)) return null;
  const added = changedPaths(value.added), modified = changedPaths(value.modified), removed = changedPaths(value.removed);
  return added && modified && removed ? { id: value.id, added, modified, removed } : null;
}

function changedPaths(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const result: string[] = [];
  for (const path of value) {
    if (typeof path !== "string" || !validUtf8(path) || path.length === 0 || controls.test(path) || path.startsWith("/") || path.endsWith("/") || path.includes("//") || path.includes("\\")) return null;
    const segments = path.split("/");
    if (segments.some((segment) => segment === "." || segment === "..")) return null;
    result.push(path);
  }
  return result;
}

function overlaps(watchPath: string, changedPath: string): boolean {
  return changedPath === watchPath || changedPath.startsWith(`${watchPath}/`) || watchPath.startsWith(`${changedPath}/`);
}

function validUtf8(value: string): boolean {
  return Buffer.from(value, "utf8").toString("utf8") === value;
}
function validSha(value: unknown): value is string {
  return typeof value === "string" && sha.test(value) && !/^0+$/.test(value);
}
function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
