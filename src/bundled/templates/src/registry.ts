import { readFileSync } from "node:fs";

/**
 * Catalog data and validation that may safely be distributed with the
 * templates repository. Persistence, authorization, and Change planning stay
 * in Knotplane/core.
 */
export type TemplatePayload = Record<string, unknown>;

export type CatalogTemplate = {
  id: string;
  name: string;
  description: string;
  version: string;
  source: { mode: "image"; image: string };
  payload: TemplatePayload;
};

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function noLiteralVariables(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) noLiteralVariables(item);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === "variables") throw new Error("Templates cannot contain literal variables or secrets");
    noLiteralVariables(item);
  }
}

type CatalogFile = {
  schemaVersion: number;
  id: string;
  name: string;
  description: string;
  version: string;
  source: { mode: "image"; image: string };
  services: Record<string, Record<string, unknown>>;
};

function readCatalogFile(): CatalogFile {
  const value = JSON.parse(
    // Node 24 runs this source directly. Keeping catalog metadata in JSON lets
    // the Canvas, docs, and registry consume one reviewed definition.
    readFileSync(new URL("../catalog/nginx-web/template.json", import.meta.url), "utf8"),
  ) as unknown;
  const file = record(value, "catalog template") as Partial<CatalogFile>;
  if (file.schemaVersion !== 1 || typeof file.id !== "string" || typeof file.name !== "string" ||
    typeof file.description !== "string" || typeof file.version !== "string" ||
    !file.source || file.source.mode !== "image" || typeof file.source.image !== "string" ||
    !file.services || typeof file.services !== "object" || Array.isArray(file.services)) {
    throw new Error("Bundled catalog template is invalid");
  }
  return file as CatalogFile;
}

function toCatalogTemplate(file: CatalogFile): CatalogTemplate {
  const services = Object.entries(file.services).map(([name, service]) => {
    if ("image" in service || "git" in service) {
      throw new Error("Image catalog services inherit the catalog source");
    }
    return { name, image: file.source.image, ...service };
  });
  return {
    id: file.id,
    name: file.name,
    description: file.description,
    version: file.version,
    source: file.source,
    payload: validateTemplatePayload({ resources: [], services, actions: [] }),
  };
}

/** The stored format remains the Changes declaration shape. */
export function validateTemplatePayload(value: unknown): TemplatePayload {
  const payload = record(value, "payload");
  noLiteralVariables(payload);
  return copy(payload);
}

export function listCatalog(): CatalogTemplate[] {
  return [toCatalogTemplate(readCatalogFile())];
}

export function catalogTemplate(id: unknown): CatalogTemplate {
  if (typeof id !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(id)) {
    throw new Error("catalogTemplateId is invalid");
  }
  const template = listCatalog().find((item) => item.id === id);
  if (!template) throw new Error("Catalog template was not found");
  return copy(template);
}

