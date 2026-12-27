import type { ButtonHTMLAttributes, ReactNode } from "react";
import type { PlatformItem } from "./platform-types";

export type TrafficBucket = {
  minute: number;
  requests: number;
  status2xx: number;
  status3xx: number;
  status4xx: number;
  status5xx: number;
  responses403: number;
  responses429: number;
  bytes: number;
  durationMs: number;
};

export type TrafficEvent = {
  minute: number;
  kind: "request_spike" | "many_403" | "many_429" | "many_5xx";
  count: number;
};

export type TrafficData = {
  serviceId: string;
  from: number;
  until: number;
  lastCollectedAt: number | null;
  state: "waiting" | "ok" | "partial" | "unavailable";
  buckets: TrafficBucket[];
  events: TrafficEvent[];
};

function when(value?: number | null) {
  return value
    ? new Date(value).toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" })
    : "期限なし";
}

function Card({ title, hint, children, className = "" }: {
  title: string;
  hint: string;
  children: ReactNode;
  className?: string;
}) {
  return <section className={`platform-card ${className}`.trim()}><h3>{title}</h3><p>{hint}</p>{children}</section>;
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="platform-empty">{children}</p>;
}

function Button({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" className="quiet" {...props}>{children}</button>;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label>{label}{children}</label>;
}

export function TrafficAnalytics({
  services,
  serviceId,
  minutes,
  data,
  error,
  loading,
  setServiceId,
  setMinutes,
  retry,
}: {
  services: PlatformItem[];
  serviceId: string;
  minutes: 60 | 1440;
  data: TrafficData | null;
  error: string;
  loading: boolean;
  setServiceId: (value: string) => void;
  setMinutes: (value: 60 | 1440) => void;
  retry: () => void;
}) {
  const totals = data?.buckets.reduce(
    (summary, bucket) => ({
      requests: summary.requests + bucket.requests,
      status2xx: summary.status2xx + bucket.status2xx,
      status3xx: summary.status3xx + bucket.status3xx,
      status4xx: summary.status4xx + bucket.status4xx,
      status5xx: summary.status5xx + bucket.status5xx,
      bytes: summary.bytes + bucket.bytes,
      durationMs: summary.durationMs + bucket.durationMs,
    }),
    { requests: 0, status2xx: 0, status3xx: 0, status4xx: 0, status5xx: 0, bytes: 0, durationMs: 0 },
  );
  const chart = trafficChart(data?.buckets ?? [], data?.from ?? 0, data?.until ?? 0);
  const collection = trafficCollectionText(data);
  const visibleEvents = [...(data?.events ?? [])]
    .sort((left, right) => right.minute - left.minute)
    .slice(0, 20);
  const hasRetainedTraffic = Boolean(data && (
    data.buckets.length || data.lastCollectedAt !== null
  ));
  return (
    <div className="platform-grid">
      <Card
        title="アクセス解析"
        hint="公開入口で集計した件数・応答だけを表示します。URL、IPアドレス、リクエスト本文は保存しません。"
        className="platform-traffic-card"
      >
        <div className="platform-form platform-traffic-controls">
          <Field label="サービス">
            <select
              value={serviceId}
              disabled={!services.length}
              onChange={(event) => setServiceId(event.target.value)}
            >
              {services.map((service) => (
                <option key={String(service.id)} value={String(service.id)}>
                  {String(service.name ?? service.id)}
                </option>
              ))}
            </select>
          </Field>
          <div aria-label="集計期間" className="platform-traffic-period">
            <button
              type="button"
              className={minutes === 60 ? "active" : ""}
              aria-pressed={minutes === 60}
              onClick={() => setMinutes(60)}
            >
              1時間
            </button>
            <button
              type="button"
              className={minutes === 1440 ? "active" : ""}
              aria-pressed={minutes === 1440}
              onClick={() => setMinutes(1440)}
            >
              24時間
            </button>
          </div>
          <Button onClick={retry} disabled={loading || !serviceId}>再取得</Button>
        </div>
        {!services.length
          ? <Empty>この環境にはアクセス解析の対象となるサービスがありません。</Empty>
          : null}
        {error ? <p className="platform-inline-error">{error}</p> : null}
        {!error && loading ? <Empty>アクセス解析を読み込んでいます…</Empty> : null}
        {!error && !loading && data?.state === "unavailable" && !hasRetainedTraffic
          ? <Empty>このホストではアクセス解析を利用できません。</Empty>
          : null}
        {!error && !loading && data && (data.state !== "unavailable" || hasRetainedTraffic)
          ? (
            <>
              <dl className="platform-metrics platform-traffic-metrics platform-traffic-values">
                <div><dt>リクエスト</dt><dd>{number(totals?.requests ?? 0)}</dd></div>
                <div><dt>転送量</dt><dd>{bytes(totals?.bytes ?? 0)}</dd></div>
                <div><dt>平均応答時間</dt><dd>{averageDuration(totals?.durationMs ?? 0, totals?.requests ?? 0)}</dd></div>
                <div><dt>検知</dt><dd>{number(data.events.length)}件</dd></div>
              </dl>
              {data.buckets.length
                ? (
                  <>
                    <div
                      className="extension-bars platform-traffic-chart"
                      role="img"
                      aria-label={`${minutes === 60 ? "1時間" : "24時間"}のリクエスト推移`}
                    >
                      {chart.map((point, index) => (
                        <span
                          key={`${point.minute}:${index}`}
                          className={point.requests ? "" : "empty"}
                          title={`${when(point.minute)} ${number(point.requests)}件`}
                          style={{ height: `${point.requests ? Math.max(3, point.ratio * 100) : 2}%` }}
                        />
                      ))}
                    </div>
                    <div className="platform-traffic-chart-labels" aria-hidden="true">
                      <span>{when(data.from)}</span><span>{when(data.until)}</span>
                    </div>
                  </>
                )
                : <Empty>まだこの期間のリクエストはありません。</Empty>}
              <dl className="platform-metering-values platform-traffic-statuses">
                <div><dt>2xx</dt><dd>{number(totals?.status2xx ?? 0)}</dd></div>
                <div><dt>3xx</dt><dd>{number(totals?.status3xx ?? 0)}</dd></div>
                <div><dt>4xx</dt><dd>{number(totals?.status4xx ?? 0)}</dd></div>
                <div><dt>5xx</dt><dd>{number(totals?.status5xx ?? 0)}</dd></div>
              </dl>
              <p className="platform-metering-note">{collection}</p>
            </>
          )
          : null}
      </Card>
      <Card
        title="セキュリティイベント"
        hint="1分あたり100件以上、403・429が各20件以上、5xxが10件以上で表示します。403・429は攻撃やWAFによる遮断を確定するものではありません。"
        className="platform-traffic-card"
      >
        {error || loading || !data || (data.state === "unavailable" && !hasRetainedTraffic)
          ? <Empty>アクセス解析が取得できると、検知結果を表示します。</Empty>
          : visibleEvents.length
          ? (
            <ul className="platform-list platform-traffic-events">
              {visibleEvents.map((event, index) => (
                <li key={`${event.minute}:${event.kind}:${index}`}>
                  <div>
                    <strong>{trafficEventText(event.kind)}</strong>
                    <small>{when(event.minute)}</small>
                  </div>
                  <span>{number(event.count)}件</span>
                </li>
              ))}
            </ul>
          )
          : <Empty>この期間に検知したイベントはありません。</Empty>}
        {data && data.events.length > visibleEvents.length
          ? <p className="platform-metering-note">最新20件を表示しています。</p>
          : null}
      </Card>
    </div>
  );
}

function trafficChart(buckets: TrafficBucket[], from: number, until: number) {
  const duration = Math.max(0, until - from);
  const pointsCount = Math.min(48, Math.max(1, Math.ceil(duration / 60_000)));
  const points: Array<{ minute: number; requests: number; ratio: number }> = Array.from(
    { length: pointsCount },
    (_, index) => ({ minute: from + Math.floor(duration * index / pointsCount), requests: 0, ratio: 0 }),
  );
  for (const bucket of buckets) {
    if (bucket.minute < from || bucket.minute >= until) continue;
    const index = Math.min(
      pointsCount - 1,
      Math.floor((bucket.minute - from) * pointsCount / duration),
    );
    points[index].requests += bucket.requests;
  }
  const maximum = Math.max(1, ...points.map((point) => point.requests));
  return points.map((point) => ({ ...point, ratio: point.requests / maximum }));
}

function trafficCollectionText(data: TrafficData | null) {
  if (!data) return "";
  if (data.state === "unavailable") {
    return data.lastCollectedAt
      ? `収集は停止しています。最終取得 ${when(data.lastCollectedAt)} 時点の保存済み集計を表示しています。`
      : "収集は停止しています。";
  }
  if (data.state === "waiting") return "収集を開始しました。最初の集計が利用できるまで待機中です。";
  if (data.state === "partial") return "一部の時間帯の集計が欠けています。表示値は完全なアクセス履歴ではありません。";
  return data.lastCollectedAt
    ? `最終収集 ${when(data.lastCollectedAt)}`
    : "収集時刻はまだありません。";
}

function trafficEventText(kind: TrafficEvent["kind"]) {
  return ({
    request_spike: "1分のリクエストが100件以上",
    many_403: "1分の403応答が20件以上",
    many_429: "1分の429応答が20件以上",
    many_5xx: "1分の5xx応答が10件以上",
  } as Record<TrafficEvent["kind"], string>)[kind];
}

function number(value: number) {
  return new Intl.NumberFormat("ja-JP").format(value);
}

function bytes(value: number) {
  if (value < 1024) return `${number(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function averageDuration(totalMs: number, requests: number) {
  if (!requests) return "—";
  const value = totalMs / requests;
  return value >= 1000 ? `${(value / 1000).toFixed(1)} 秒` : `${Math.round(value)} ms`;
}
