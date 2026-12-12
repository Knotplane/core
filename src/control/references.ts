/**
 * Resolves the deliberately small interpolation language used by sealed
 * runtime values.  It only accepts another variable or a property exposed by
 * a declared binding.  It never evaluates JavaScript or shell syntax.
 */
const expression = /\$\{\{([A-Z][A-Z0-9_]{0,62})(?:\.(DATABASE_URL|REDIS_URL|URL))?\}\}/g;
const maxResolvedLength = 32_768;

export function validateReferences(
  variables: Record<string, string>,
  bindings: Record<string, string>,
): void {
  const names = new Set(Object.keys(variables));
  for (const [name, value] of Object.entries(variables)) {
    expression.lastIndex = 0;
    for (const match of value.matchAll(expression)) {
      const target = match[1];
      const property = match[2];
      if (property) {
        if (!(target in bindings))
          throw new Error("A reference must target a declared binding");
      } else if (!names.has(target)) {
        throw new Error("A reference must target a declared variable");
      }
    }
    const residue = value.replace(expression, "");
    if (residue.includes("${{")) throw new Error("A variable has an invalid reference");
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (name: string): void => {
    if (visited.has(name)) return;
    if (visiting.has(name)) throw new Error("Variable references contain a cycle");
    visiting.add(name);
    const value = variables[name];
    expression.lastIndex = 0;
    for (const match of value.matchAll(expression)) if (!match[2]) visit(match[1]);
    visiting.delete(name);
    visited.add(name);
  };
  for (const name of names) visit(name);
}

export function resolveReferences(
  variables: Record<string, string>,
  bindingUrls: Record<string, string>,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  const resolving = new Set<string>();
  const resolve = (name: string): string => {
    if (name in resolved) return resolved[name];
    if (resolving.has(name)) throw new Error("Variable references contain a cycle");
    const value = variables[name];
    if (value === undefined) throw new Error("A referenced variable is unavailable");
    resolving.add(name);
    const result = value.replace(expression, (_whole, target: string, property?: string) => {
      if (property) {
        const url = bindingUrls[target];
        if (!url) throw new Error("A referenced binding is unavailable");
        return url;
      }
      return resolve(target);
    });
    if (result.length > maxResolvedLength)
      throw new Error("Resolved variable value is too long");
    resolving.delete(name);
    resolved[name] = result;
    return result;
  };
  for (const name of Object.keys(variables)) resolve(name);
  return resolved;
}
