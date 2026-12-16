import type { DashboardDraft, DashboardRecord } from "./dashboard-types.ts";

export type ChangeAction = "approve" | "reject" | "apply" | "retry" | "discard";

const terminalStatuses = new Set(["applied", "discarded", "rejected"]);

export function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

export function record(value: unknown): DashboardRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as DashboardRecord) : {};
}

export function list<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function pendingChanges(changes: DashboardRecord[], environmentId: string | null) {
  if (!environmentId) return [];
  return changes.filter(
    (change) => text(change.environmentId) === environmentId && !terminalStatuses.has(text(change.status)),
  );
}

export function allowedChangeActions(status: string): ChangeAction[] {
  switch (status) {
    case "awaiting_approval":
      return ["approve", "reject", "discard"];
    case "validated":
      return ["apply", "discard"];
    case "approved":
      return ["apply", "reject", "discard"];
    case "partially_failed":
      return ["retry", "discard"];
    default:
      return [];
  }
}

export function changeDescription(change: DashboardRecord) {
  const items = list<DashboardRecord>(change.items);
  if (!items.length) return { title: text(change.summary) || "構成を変更", detail: "" };
  const title = items
    .map((item) => `${text(item.action) || "update"} ${text(item.name) || "項目"}`)
    .join(" · ");
  const details = items
    .map((item) => {
      const fields = list<string>(item.fields).filter((field) => typeof field === "string");
      const error = text(item.error);
      return [fields.join("・"), error].filter(Boolean).join(" · ");
    })
    .filter(Boolean);
  return { title, detail: details.join(" / ") };
}

export function scopedDrafts(drafts: Record<string, DashboardDraft>, services: DashboardRecord[]) {
  const serviceIds = new Set(services.map((service) => text(service.id)).filter(Boolean));
  return Object.fromEntries(Object.entries(drafts).filter(([serviceId]) => !serviceIds.has(serviceId)));
}

export function logicalBindings(bindings: Record<string, string>, resources: DashboardRecord[]) {
  return Object.fromEntries(
    Object.entries(bindings).flatMap(([alias, resourceId]) => {
      const resource = resources.find((item) => text(item.id) === resourceId);
      const name = text(resource?.name);
      return name ? [[alias, name]] : [];
    }),
  );
}
