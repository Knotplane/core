import { type MouseEventHandler, useEffect, useMemo, useRef, useState } from "react";
import type { DashboardRecord } from "./dashboard-types";
import {
  collectActivity as collectActivityRecords,
  collectAlerts as collectAlertRecords,
} from "./activity-model";

type Alert = {
  key: string;
  title: string;
  detail: string;
  item: DashboardRecord | null;
  system?: boolean;
};

type ActivityRecord = {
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

const array = <T,>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const record = (value: unknown): DashboardRecord =>
  value && typeof value === "object" ? (value as DashboardRecord) : {};

function alertDetail(detail: unknown) {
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

function relativeTime(value: number) {
  if (!value) return "";
  const seconds = Math.max(0, Math.floor((Date.now() - value) / 1_000));
  if (seconds < 45) return "たった今";
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}分前`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}時間前`;
  return `${Math.floor(seconds / 86_400)}日前`;
}

function timestamp(value: number) {
  return value
    ? new Date(value).toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" })
    : "現在の状態";
}

function backupSucceededAfter(job: DashboardRecord, jobs: DashboardRecord[]) {
  const completed = number(job.completedAt) || number(job.createdAt);
  if (job.kind === "backup")
    return jobs.some(
      (candidate) =>
        candidate.kind === "backup" &&
        candidate.resourceId === job.resourceId &&
        candidate.status === "succeeded" &&
        (number(candidate.completedAt) || number(candidate.createdAt)) > completed,
    );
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

function Bell() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <path d="M6.1 14.1h7.8M7.1 14.1V9a2.9 2.9 0 0 1 5.8 0v5.1l1.3 1.3H5.8l1.3-1.3ZM8.6 16.3a1.5 1.5 0 0 0 2.8 0" />
    </svg>
  );
}

function Warning() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <path d="M10 3.2 17 16H3L10 3.2Z" />
      <path d="M10 7.5v4.3M10 14.2v.1" />
    </svg>
  );
}

function Close() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <path d="m5.5 5.5 9 9m0-9-9 9" />
    </svg>
  );
}

export function AlertButton({
  count,
  mobile = false,
  open,
  onClick,
}: {
  count: number;
  mobile?: boolean;
  open: boolean;
  onClick: MouseEventHandler<HTMLButtonElement>;
}) {
  const label = count ? `通知、要確認 ${count} 件` : "通知、要確認はありません";
  return (
    <button
      id={mobile ? "mobile-alerts-button" : "alerts-button"}
      className={`${mobile ? "mobile-alerts-button" : "alerts-button"}${count ? " has-alerts" : ""}`}
      type="button"
      aria-expanded={open}
      aria-controls="alerts-popover"
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <Bell />
      <span className="alerts-label">通知</span>
      <span id={mobile ? "mobile-alerts-count" : "alerts-count"} hidden={!count}>
        {count}
      </span>
    </button>
  );
}

export function AlertPopover({
  alerts,
  open,
  onClose,
  onSelect,
}: {
  alerts: Alert[];
  open: boolean;
  onClose: (restoreFocus?: boolean) => void;
  onSelect: (item: DashboardRecord) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    ref.current?.focus();
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose(true);
      }
    };
    const pointer = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      if (
        !event.target.closest(
          "#alerts-popover, #alerts-button, #mobile-alerts-button, #dashboard-notice-open",
        )
      )
        onClose();
    };
    document.addEventListener("keydown", keyboard);
    document.addEventListener("pointerdown", pointer);
    return () => {
      document.removeEventListener("keydown", keyboard);
      document.removeEventListener("pointerdown", pointer);
    };
  }, [onClose, open]);
  return (
    <aside
      ref={ref}
      id="alerts-popover"
      className="alerts-popover"
      aria-label="この環境の通知"
      tabIndex={-1}
      hidden={!open}
    >
      <header>
        <strong>通知</strong>
        <span>{alerts.length ? `${alerts.length}件の要確認` : "問題はありません"}</span>
      </header>
      {alerts.length ? (
        alerts.map((alert) =>
          alert.item ? (
            <button
              className="alert-row"
              type="button"
              key={alert.key}
              onClick={() => {
                onSelect(alert.item!);
                onClose();
              }}
            >
              <strong>{alert.title}</strong>
              <small>{alert.detail}</small>
            </button>
          ) : (
            <div className="alert-row alert-static" role="note" key={alert.key}>
              <strong>{alert.title}</strong>
              <small>{alert.detail}</small>
            </div>
          ),
        )
      ) : (
        <p className="empty-small">失敗した操作はありません。復旧すると自動的にこの一覧から消えます。</p>
      )}
    </aside>
  );
}

export function NoticeBanner({
  notice,
  dismiss,
  openAlerts,
}: {
  notice: Alert | null;
  dismiss: () => void;
  openAlerts: () => void;
}) {
  if (!notice) return null;
  return (
    <section id="dashboard-notice" className="dashboard-notice" role="status" aria-live="polite">
      <div className="dashboard-notice-inner">
        <span className="dashboard-notice-icon">
          <Warning />
        </span>
        <button
          type="button"
          id="dashboard-notice-open"
          className="dashboard-notice-copy"
          aria-controls="alerts-popover"
          data-testid="dashboard-notice-open-alerts"
          onClick={openAlerts}
        >
          <strong id="dashboard-notice-title">{notice.title}</strong>
          <span id="dashboard-notice-detail">詳細を見る</span>
        </button>
        <button
          type="button"
          id="dashboard-notice-dismiss"
          className="dashboard-notice-dismiss"
          aria-label="この通知を閉じる"
          data-testid="dashboard-notice-dismiss"
          onClick={dismiss}
        >
          <Close />
        </button>
      </div>
    </section>
  );
}

export function useAlertCenter(input: {
  data: DashboardRecord;
  services: DashboardRecord[];
  resources: DashboardRecord[];
  environmentId: string | null;
  syncError?: string;
  onSelect: (item: DashboardRecord) => void;
}) {
  const alerts = useMemo(
    () => collectAlertRecords(input),
    [input.data, input.services, input.resources, input.environmentId, input.syncError],
  );
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const first = alerts[0] ?? null;
  const noticeKey = first ? `${input.environmentId || "none"}:${first.key}:${first.detail}` : null;
  useEffect(() => {
    if (!noticeKey) setDismissed(null);
  }, [noticeKey]);
  const close = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => trigger.current?.focus());
  };
  const openAlerts = (source?: HTMLButtonElement | null) => {
    trigger.current = source ?? trigger.current;
    setOpen(true);
  };
  const notice = first && dismissed !== noticeKey ? first : null;
  const select = (item: DashboardRecord) => {
    input.onSelect(item);
    close();
  };
  return {
    alerts,
    open,
    setOpen,
    alertOpen: open,
    setAlertOpen: setOpen,
    notice,
    dismissNotice: () => noticeKey && setDismissed(noticeKey),
    openAlerts,
    closeAlerts: close,
    banner: (
      <NoticeBanner
        notice={notice}
        dismiss={() => noticeKey && setDismissed(noticeKey)}
        openAlerts={() =>
          openAlerts(document.getElementById("dashboard-notice-open") as HTMLButtonElement | null)
        }
      />
    ),
    desktopControl: (
      <AlertButton count={alerts.length} open={open} onClick={(event) => openAlerts(event.currentTarget)} />
    ),
    mobileControl: (
      <AlertButton
        count={alerts.length}
        mobile
        open={open}
        onClick={(event) => openAlerts(event.currentTarget)}
      />
    ),
    popover: <AlertPopover alerts={alerts} open={open} onClose={close} onSelect={select} />,
  };
}

function ActivityMark({ record }: { record: ActivityRecord }) {
  const path =
    record.result === "failure" ? (
      <>
        <circle cx="10" cy="10" r="6.7" />
        <path d="M10 6.5v4M10 13.3v.1" />
      </>
    ) : record.result === "success" ? (
      <>
        <circle cx="10" cy="10" r="6.7" />
        <path d="m6.9 10.2 2.1 2.1 4.2-4.5" />
      </>
    ) : record.result === "progress" ? (
      <>
        <circle cx="10" cy="10" r="6.7" />
        <path d="M10 6v4l2.8 1.8" />
      </>
    ) : record.kind === "change" ? (
      <>
        <path d="M5 5h10v10H5zM7.5 10h5M10 7.5v5" />
      </>
    ) : (
      <>
        <circle cx="10" cy="10" r="6.7" />
        <path d="M10 6.2v3.9l2.5 1.6" />
      </>
    );
  return (
    <span className={`activity-mark tone-${record.tone || "neutral"}`} aria-hidden="true">
      <svg viewBox="0 0 20 20">{path}</svg>
    </span>
  );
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
}) {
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

export function ActivityPanel({
  data,
  services,
  resources,
  environmentId,
  open,
  setOpen,
  onSelect,
}: {
  data: DashboardRecord;
  services: DashboardRecord[];
  resources: DashboardRecord[];
  environmentId: string | null;
  open: boolean;
  setOpen: (open: boolean) => void;
  onSelect: (item: DashboardRecord) => void;
}) {
  const [kind, setKind] = useState("all");
  const [serviceId, setServiceId] = useState("all");
  const [selected, setSelected] = useState<string | null>(null);
  const records = useMemo(
    () => collectActivityRecords({ data, services, resources, environmentId }),
    [data, services, resources, environmentId],
  );
  const filtered = records.filter(
    (item) => (kind === "all" || item.kind === kind) && (serviceId === "all" || item.serviceId === serviceId),
  );
  const detail = filtered.find((item) => item.id === selected) ?? null;
  useEffect(() => {
    setSelected(null);
    if (!services.some((item) => item.id === serviceId)) setServiceId("all");
  }, [environmentId, serviceId, services]);
  return (
    <aside id="activity-panel" className="activity-panel" aria-label="Activity" hidden={!open}>
      <header>
        <div>
          <h2>Activity</h2>
        </div>
        <button
          id="activity-close"
          className="quiet"
          type="button"
          aria-label="Activityを閉じる"
          onClick={() => setOpen(false)}
        >
          ×
        </button>
      </header>
      <div className="activity-filters">
        <select
          id="activity-kind"
          aria-label="種類"
          value={kind}
          onChange={(event) => {
            setKind(event.target.value);
            setSelected(null);
          }}
        >
          <option value="all">すべて</option>
          <option value="deployment">デプロイ</option>
          <option value="change">変更</option>
          <option value="failure">失敗</option>
        </select>
        <select
          id="activity-service"
          aria-label="サービス"
          value={serviceId}
          onChange={(event) => {
            setServiceId(event.target.value);
            setSelected(null);
          }}
        >
          <option value="all">すべてのサービス</option>
          {services.map((item) => (
            <option key={text(item.id)} value={text(item.id)}>
              {text(item.name)}
            </option>
          ))}
        </select>
      </div>
      <div id="activity-list" className="activity-list">
        {filtered.length ? (
          filtered.map((item) => (
            <button
              type="button"
              className={`activity-row ${item.kind} result-${item.result}${selected === item.id ? " selected" : ""}`}
              key={item.id}
              onClick={() => {
                setSelected(item.id);
                const target = [...services, ...resources].find(
                  (candidate) => candidate.id === item.serviceId,
                );
                if (target) onSelect(target);
              }}
            >
              <ActivityMark record={item} />
              <span>
                <strong>{item.name}</strong>
                <b>{item.title}</b>
                {item.at ? <small title={timestamp(item.at)}>{relativeTime(item.at)}</small> : null}
              </span>
            </button>
          ))
        ) : (
          <p className="activity-empty">この条件の実行・変更・失敗履歴はありません。</p>
        )}
      </div>
      <div id="activity-detail" className="activity-detail" hidden={!detail}>
        {detail ? (
          <>
            <strong>{detail.title}</strong>
            <p>{detail.detail}</p>
            {detail.at ? <small>{timestamp(detail.at)}</small> : null}
          </>
        ) : null}
      </div>
    </aside>
  );
}

export function ActivityReopenButton({ open, onOpen }: { open: boolean; onOpen: () => void }) {
  return (
    <button id="activity-reopen" className="quiet" type="button" hidden={open} onClick={onOpen}>
      Activity
    </button>
  );
}

export function useActivityOpen() {
  const [open, setOpen] = useState(() =>
    typeof window === "undefined" ? true : !window.matchMedia("(max-width: 900px)").matches,
  );
  useEffect(() => {
    const query = window.matchMedia("(max-width: 900px)");
    const closeForCompactCanvas = (event: MediaQueryListEvent) => {
      if (event.matches) setOpen(false);
    };
    query.addEventListener("change", closeForCompactCanvas);
    return () => query.removeEventListener("change", closeForCompactCanvas);
  }, []);
  return [open, setOpen] as const;
}

export type { Alert };
