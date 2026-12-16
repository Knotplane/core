import type { DashboardRecord } from "./dashboard-types.ts";

export type Alert = {
  key: string;
  title: string;
  detail: string;
  item: DashboardRecord | null;
  system?: boolean;
};

export type ActivityRecord = {
  id: string;
  kind: "deployment" | "change" | "failure";
  result: "success" | "failure" | "progress" | "neutral";
  serviceId?: string;
  tone?: string;
  name: string;
  title: string;
  detail: string;
  at: number;
};

export const array = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
export const text = (value: unknown) => (typeof value === "string" ? value : "");
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

export function alertDetail(detail: unknown) {
  return /pre[- ]?deploy.*(?:complete|safe)/i.test(String(detail ?? ""))
    ? "デプロイの切替前に停止しました。Pre-deploy command の設定を確認してください。"
    : String(detail || "詳細を確認してください");
}

function stateName(value: unknown) {
  return (
    {
      running: "稼働中",
      stopped: "停止中",
      failed: "失敗",
      pending: "デプロイ中",
      ready: "準備完了",
      succeeded: "完了",
      queued: "待機中",
      cancelled: "中止",
      applied: "適用済み",
      approved: "承認済み",
      awaiting_approval: "承認待ち",
      validated: "検証済み",
      discarded: "破棄済み",
      rejected: "却下済み",
    }[text(value).toLowerCase()] ?? "状態を確認中"
  );
}

function resultTone(value: unknown, current = false): ActivityRecord["result"] {
  const state = text(value).toLowerCase();
  if (["failed", "error", "partially_failed"].includes(state)) return "failure";
  if (state === "running") return current ? "success" : "progress";
  if (["queued", "pending", "validated", "approved", "awaiting_approval"].includes(state)) return "progress";
  if (["succeeded", "applied", "ready", "active"].includes(state)) return "success";
  return "neutral";
}

function backupSucceededAfter(job: DashboardRecord, jobs: DashboardRecord[]) {
  const completed = number(job.completedAt) || number(job.createdAt);
  if (job.kind === "backup") {
    return jobs.some(
      (candidate) =>
        candidate.kind === "backup" &&
        candidate.resourceId === job.resourceId &&
        candidate.status === "succeeded" &&
        (number(candidate.completedAt) || number(candidate.createdAt)) > completed,
    );
  }
  return jobs.some(
    (candidate) =>
      candidate.kind === "restore" &&
      candidate.backupId === job.backupId &&
      candidate.status === "succeeded" &&
      (number(candidate.completedAt) || number(candidate.createdAt)) > completed,
  );
}

function dedupe(alerts: Alert[]) {
  const grouped = new Map<string, Alert & { count: number }>();
  for (const alert of alerts) {
    const identity = `${text(alert.item?.id) || alert.key}:${alert.detail}`;
    const prior = grouped.get(identity);
    if (prior) prior.count += 1;
    else grouped.set(identity, { ...alert, count: 1 });
  }
  return [...grouped.values()].map(({ count, ...alert }) => ({
    ...alert,
    title: count > 1 ? `${alert.title}（同じ問題 ${count}件）` : alert.title,
  }));
}

export function collectAlerts({
  data,
  services,
  resources,
  environmentId,
  syncError,
}: {
  data: DashboardRecord;
  services: DashboardRecord[];
  resources: DashboardRecord[];
  environmentId: string | null;
  syncError?: string;
}): Alert[] {
  const target = (id: unknown) => [...services, ...resources].find((item) => item.id === id) ?? null;
  const failure = (kind: string, item: DashboardRecord, detail: unknown): Alert => ({
    key: `${kind}:${text(item.id) || text(item.name)}`,
    title: `${text(item.name) || "操作"} が失敗しました`,
    detail: alertDetail(detail),
    item,
  });
  const current = [
    ...services
      .filter((item) => item.state === "failed" || Boolean(item.lastError))
      .map((item) => failure("service", item, item.lastError)),
    ...resources
      .filter((item) => item.state === "failed" || Boolean(item.lastError))
      .map((item) => failure("resource", item, item.lastError)),
  ];
  const changes = array<DashboardRecord>(data.changes)
    .filter((item) => item.environmentId === environmentId && item.status === "partially_failed")
    .map((item): Alert => {
      const failed = array<DashboardRecord>(item.items).find((entry) => entry.error);
      return {
        key: `change:${text(item.id)}`,
        title: "変更の適用に失敗しました",
        detail: alertDetail(failed?.error || "再試行または内容の確認が必要です"),
        item:
          target(failed?.name) ??
          [...services, ...resources].find((candidate) => candidate.name === failed?.name) ??
          null,
      };
    });
  const jobs = array<DashboardRecord>(data.backups).filter(
    (item) => item.environmentId === environmentId || item.targetEnvironmentId === environmentId,
  );
  const backups = jobs
    .filter((item) => item.status === "failed" && !backupSucceededAfter(item, jobs))
    .map((item): Alert => ({
      key: `backup:${text(item.id)}`,
      title: `${item.kind === "restore" ? "復元" : "バックアップ"}に失敗しました`,
      detail: alertDetail(item.error),
      item: target(item.targetEnvironmentId === environmentId ? item.targetResourceId : item.resourceId),
    }));
  const system: Alert[] = syncError
    ? [
        {
          key: `sync:${environmentId || "none"}`,
          title: "Controlとの接続を確認しています",
          detail: syncError,
          item: null,
          system: true,
        },
      ]
    : data.agentOnline === false
      ? [
          {
            key: `agent:${environmentId || "none"}`,
            title: "Agentがオフラインです",
            detail: "新しいデプロイと操作が保留されることがあります",
            item: null,
            system: true,
          },
        ]
      : [];
  return [...system, ...dedupe(current), ...dedupe(changes), ...dedupe(backups)];
}

export function collectActivity({
  data,
  services,
  resources,
  environmentId,
}: {
  data: DashboardRecord;
  services: DashboardRecord[];
  resources: DashboardRecord[];
  environmentId: string | null;
}): ActivityRecord[] {
  const serviceFor = (id: unknown) => [...services, ...resources].find((item) => item.id === id);
  const events = array<DashboardRecord>(data.activityEvents)
    .filter((event) => event.environmentId === environmentId)
    .map((event): ActivityRecord => {
      const service = serviceFor(event.serviceId);
      const operation =
        ({ reconcile: "構成の同期", restart: "再起動", rollback: "ロールバック" } as Record<string, string>)[
          text(event.kind)
        ] ?? "操作";
      const result =
        (
          {
            succeeded: "完了",
            running: "進行中",
            queued: "待機中",
            cancelled: "中止",
            failed: "失敗",
          } as Record<string, string>
        )[text(event.state)] ?? stateName(event.state || event.desired);
      return {
        id: `event:${text(event.id)}`,
        kind: event.state === "failed" ? "failure" : "deployment",
        result: resultTone(event.state),
        serviceId: text(event.serviceId) || undefined,
        tone: text(service?.type || service?.kind),
        name: text(service?.name) || "サービス",
        title: `${operation}が${result}`,
        detail:
          event.state === "failed"
            ? "詳細はサービスのログを確認してください。"
            : `目標状態: ${stateName(event.desired)}`,
        at: number(event.updatedAt) || number(event.createdAt),
      };
    });
  const known = new Set(events.map((event) => event.serviceId));
  const current = services
    .filter((service) => !known.has(text(service.id)))
    .map((service): ActivityRecord => ({
      id: `current:${text(service.id)}`,
      kind: service.state === "failed" || Boolean(service.lastError) ? "failure" : "deployment",
      result: service.lastError ? "failure" : resultTone(service.state || service.desired, true),
      serviceId: text(service.id),
      tone: text(service.kind),
      name: text(service.name),
      title: stateName(service.state || service.desired),
      detail:
        text(service.lastError) ||
        text(array<string>(service.domains)[0]) ||
        `${service.kind === "bot" ? "Worker" : "Web service"} の現在の状態`,
      at: 0,
    }));
  const changes = array<DashboardRecord>(data.changes)
    .filter((change) => change.environmentId === environmentId)
    .map((change): ActivityRecord => ({
      id: `change:${text(change.id)}`,
      kind: change.status === "partially_failed" ? "failure" : "change",
      result: resultTone(change.status),
      name: "変更",
      title:
        change.status === "partially_failed"
          ? "変更の適用に失敗しました"
          : ((
              {
                applied: "変更を適用しました",
                approved: "変更を承認しました",
                awaiting_approval: "変更の承認待ち",
                validated: "変更を検証しました",
                discarded: "変更を破棄しました",
                rejected: "変更を却下しました",
              } as Record<string, string>
            )[text(change.status)] ?? "構成を変更しました"),
      detail:
        array<DashboardRecord>(change.items)
          .map((item) => `${text(item.action)} ${text(item.name)}`)
          .join(" · ") || "構成変更",
      at: number(change.updatedAt) || number(change.createdAt),
    }));
  const backups = array<DashboardRecord>(data.backups)
    .filter((job) => job.environmentId === environmentId || job.targetEnvironmentId === environmentId)
    .map((job): ActivityRecord => ({
      id: `backup:${text(job.id)}`,
      kind: job.status === "failed" ? "failure" : "change",
      result: resultTone(job.status),
      serviceId: text(job.resourceId) || undefined,
      name: job.kind === "restore" ? "復元" : "バックアップ",
      title: `${job.kind === "restore" ? "復元" : "バックアップ"}: ${stateName(job.status)}`,
      detail: text(job.error) || text(job.targetEnvironmentName) || "PostgreSQLリソース",
      at: number(job.completedAt) || number(job.createdAt),
    }));
  return [...events, ...changes, ...backups, ...current].sort(
    (left, right) => right.at - left.at || left.id.localeCompare(right.id),
  );
}
