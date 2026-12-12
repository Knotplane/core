/**
 * P0 service sources are intentionally narrow. The same grammar is used by
 * the public control API and the privileged Agent so an accepted deployment
 * cannot later turn into an unsupported Docker request.
 */
export type P0ImageSource = { kind: "image"; image: string };
export type P0GitSource = {
  kind: "git";
  url: string;
  ref?: string;
  subdirectory?: string;
};
export type P0ServiceSource = P0ImageSource | P0GitSource;

const imageReferencePattern =
  /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;
const gitRefPattern = /^(?:[0-9a-f]{7,64}|[A-Za-z0-9][A-Za-z0-9._/-]{0,127})$/;
const subdirectoryPattern = /^[A-Za-z0-9._/-]{1,160}$/;

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function validateP0ImageReference(value: unknown): string {
  if (typeof value !== "string" || !imageReferencePattern.test(value)) {
    throw new Error("Image reference is invalid");
  }
  return value;
}

/** Only public HTTPS .git remotes are supported in P0. */
export function validateP0GitUrl(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 2_048 ||
    /[\s\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new Error("Git URL must be a public HTTPS Git URL ending in .git");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Git URL must be a public HTTPS Git URL ending in .git");
  }
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith(".git")
  ) {
    throw new Error("Git URL must be a public HTTPS Git URL ending in .git");
  }
  return value;
}

export function validateP0GitRef(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !gitRefPattern.test(value) ||
    value.includes("..") ||
    value.includes("//")
  ) {
    throw new Error("Git ref is invalid");
  }
  return value;
}

export function validateP0Subdirectory(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.startsWith("/") ||
    value.includes("..") ||
    !subdirectoryPattern.test(value)
  ) {
    throw new Error("Git subdirectory must be a relative repository path");
  }
  const cleaned = value.replace(/\/+$/, "");
  if (!cleaned) {
    throw new Error("Git subdirectory must be a relative repository path");
  }
  return cleaned;
}

export function validateP0GitSource(value: unknown): P0GitSource {
  const source = asObject(value);
  if (!source || source.kind !== "git") {
    throw new Error("source must specify git");
  }
  const url = validateP0GitUrl(source.url);
  const ref = validateP0GitRef(source.ref);
  const subdirectory = validateP0Subdirectory(source.subdirectory);
  return {
    kind: "git",
    url,
    ...(ref === undefined ? {} : { ref }),
    ...(subdirectory === undefined ? {} : { subdirectory }),
  };
}

export function validateP0ServiceSource(value: unknown): P0ServiceSource {
  const source = asObject(value);
  if (!source || (source.kind !== "image" && source.kind !== "git")) {
    throw new Error("source must specify image or git");
  }
  if (source.kind === "image") {
    return { kind: "image", image: validateP0ImageReference(source.image) };
  }
  return validateP0GitSource(source);
}
