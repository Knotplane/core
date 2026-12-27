import { useState } from "react";
import type { ReactNode } from "react";
import type { PlatformItem } from "./platform-types";

type ObservabilityData = { metrics: string; events: PlatformItem[] };

function Card({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return <section className="platform-card"><h3>{title}</h3><p>{hint}</p>{children}</section>;
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="platform-empty">{children}</p>;
}

function when(value?: number | null) {
  return value
    ? new Date(value).toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" })
    : "未受信";
}

function aggregateMetrics(raw: string) {
  const totals = new Map<string, number>();
  for (const line of raw.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{[^}]*\})?\s+(-?(?:\d+\.?\d*|\.\d+))$/.exec(line.trim());
    if (match) totals.set(match[1], (totals.get(match[1]) ?? 0) + Number(match[2]));
  }
  return [...totals].map(([name, value]) => ({ name, value }));
}

function metricName(name: string) {
  return ({
    knotplane_services: "サービス",
    knotplane_operations: "操作",
    knotplane_resources: "リソース",
    knotplane_audit_events_total: "監査イベント",
  } as Record<string, string>)[name] ?? name;
}

export function ObservabilityPanel({ data, error, exportMetrics }: {
  data: ObservabilityData | null;
  error: string;
  exportMetrics: () => Promise<void>;
}) {
  const [exportError, setExportError] = useState("");
  const [exporting, setExporting] = useState(false);
  const metrics = aggregateMetrics(data?.metrics ?? "");
  return <div className="platform-grid">
    <Card title="Controlのメトリクス" hint="値・ログ・リクエスト本文は含まない集計値です。Prometheus形式でも取得できます。">
      {error ? <p className="platform-inline-error">{error}</p> : metrics.length ? <dl className="platform-metering-values">{metrics.map((metric) => <div key={metric.name}><dt>{metricName(metric.name)}</dt><dd>{metric.value}</dd></div>)}</dl> : <Empty>まだ集計できるメトリクスはありません。</Empty>}
      {!error ? <div className="platform-actions"><a className="quiet" href="/api/v1/observability/metrics" target="_blank" rel="noreferrer">Prometheusを開く</a><button type="button" className="button primary" disabled={exporting} onClick={() => { setExporting(true); setExportError(""); void exportMetrics().catch((reason) => setExportError(reason instanceof Error ? reason.message : "送信できませんでした")).finally(() => setExporting(false)); }}>{exporting ? "送信中…" : "Collectorへ送信"}</button></div> : null}
      {exportError ? <p className="platform-inline-error">{exportError}</p> : null}
    </Card>
    <Card title="監査イベント" hint="最新の操作メタデータだけを表示します。対象IDや入力値は表示しません。">
      {error ? <p className="platform-inline-error">Owner権限が必要です。</p> : data?.events.length ? <ul className="platform-list">{data.events.map((event) => <li key={String(event.id)}><div><strong>{String(event.action ?? "操作")}</strong><small>{when(Number(event.createdAt))}</small></div></li>)}</ul> : <Empty>まだ監査イベントはありません。</Empty>}
    </Card>
  </div>;
}
