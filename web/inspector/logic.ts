/**
 * Git push filters are sent to the API as repository-relative, canonical paths.
 * Keeping this independent from the React view makes the error contract stable
 * for both the form and its browser tests.
 */
export function validateGitWatchPaths(value: string): { paths: string[] } | { error: string } {
  if (typeof value !== "string") return { error: "監視パスを確認してください" };
  if (!value) return { paths: [] };

  const paths = value.split("\n").map((item) => (item.endsWith("\r") ? item.slice(0, -1) : item));
  if (paths.length > 32) return { error: "監視パスは32個までです" };

  const unique = new Set<string>();
  for (const path of paths) {
    const segments = path.split("/");
    if (
      !path.length ||
      [...path].length > 256 ||
      path !== path.trim() ||
      path.startsWith("/") ||
      path.endsWith("/") ||
      path.includes("//") ||
      /[\u0000-\u001f\u007f-\u009f\\,*?\[\]{}]/.test(path) ||
      segments.some((part) => !part || part === "." || part === "..")
    )
      return { error: "相対パスを1行ずつ入力してください。空行、末尾の/、..、globは使えません" };
    if (unique.has(path)) return { error: "同じ監視パスが重複しています" };
    unique.add(path);
  }
  return { paths };
}

/** Service changes use resource names; direct deploys deliberately use IDs. */
export function resourceBindingNames(
  bindings: Record<string, string>,
  resources: Array<{ id: string; name: string }>,
) {
  return Object.fromEntries(
    Object.entries(bindings).flatMap(([alias, id]) => {
      const resource = resources.find((item) => item.id === id);
      return resource ? [[alias, resource.name]] : [];
    }),
  );
}
