import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { api } from "./api";
import type { PlatformItem } from "./platform-types";

type ObservabilityData = { metrics: string; events: PlatformItem[] };
type IngestionStats = { accepted?: number; aggregated?: number; sampled?: number; invalid?: number; rateLimited?: number; quotaExceeded?: number; queueFull?: number; lastSeenAt?: number | null; state?: "ok" | "waiting" | "partial" | "unavailable" };
type ObservabilityProject = { id: string; name: string; projectId: string; environmentId?: string | null; nativeServiceId?: string | null; retentionDays?: number; lastSeenAt?: number | null; stats?: IngestionStats };
type EventSample = { message?: string; exception?: { type?: string; value?: string; stack?: string | null }; frames?: Array<{ filename?: string; line?: number | null; column?: number | null; function?: string | null }> };
type NativeDeployment = { serviceId: string; environmentId: string; revisionId: string; commitSha?: string; commitUrl?: string };
type ObservabilityIssue = { id: string; status: "unresolved" | "resolved" | "ignored" | string; level?: string; fingerprint?: string; firstSeen?: number; lastSeen?: number; occurrenceCount?: number; representativeEvent?: EventSample | null; lastRelease?: string | null; githubIssue?: { number?: number; url?: string } | null; pullRequests?: Array<{ number: number; url?: string; title?: string; mergedAt?: number | null }>; nativeDeployment?: NativeDeployment };
type GitHubRepository = { installationId: number; repositoryId: number; repository: string };
type GitHubCandidate = { pullNumber: number; pullUrl: string; repository: string; merged: boolean; commitSha?: string | null };

function Card({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return <section className="platform-card"><h3>{title}</h3><p>{hint}</p>{children}</section>;
}
function Empty({ children }: { children: ReactNode }) { return <p className="platform-empty">{children}</p>; }
function when(value?: number | null) { return value ? new Date(value).toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" }) : "未受信"; }
function aggregateMetrics(raw: string) {
  const totals = new Map<string, number>();
  for (const line of raw.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{[^}]*\})?\s+(-?(?:\d+\.?\d*|\.\d+))$/.exec(line.trim());
    if (match) totals.set(match[1], (totals.get(match[1]) ?? 0) + Number(match[2]));
  }
  return [...totals].map(([name, value]) => ({ name, value }));
}
function metricName(name: string) { return ({ knotplane_services: "サービス", knotplane_operations: "操作", knotplane_resources: "リソース", knotplane_audit_events_total: "監査イベント" } as Record<string, string>)[name] ?? name; }
function ingestionState(project: ObservabilityProject) {
  if (project.stats?.state === "ok") return "受信中";
  if (project.stats?.state === "waiting") return "待機中";
  if (project.stats?.state === "partial") return "一部欠測";
  if (project.stats?.state === "unavailable") return "停止・取得不可";
  return project.lastSeenAt ? "状態未確認" : "未受信";
}
function droppedCount(stats: IngestionStats | undefined) {
  return (stats?.invalid ?? 0) + (stats?.rateLimited ?? 0) + (stats?.quotaExceeded ?? 0) + (stats?.queueFull ?? 0);
}
function sampleText(sample?: EventSample | null) { return sample?.exception?.value ?? sample?.exception?.type ?? sample?.message ?? "代表イベントはありません。"; }

function ProjectSetup({ projectId, environmentId, onCreated }: { projectId: string; environmentId: string | null; onCreated: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [nativeServiceId, setNativeServiceId] = useState("");
  const [retentionDays, setRetentionDays] = useState("30");
  const [secret, setSecret] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const [browser, setBrowser] = useState(false);
  const [allowedOrigins, setAllowedOrigins] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const create = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault(); setBusy(true); setError(""); setSecret(""); setPublicKey("");
    try {
      const created = await api<ObservabilityProject>("/observability/projects", { method: "POST", body: { name: name.trim(), projectId, environmentId, nativeServiceId: nativeServiceId.trim() || null, retentionDays: Number(retentionDays) } });
      const origins = allowedOrigins.split("\n").map((origin) => origin.trim()).filter(Boolean);
      const key = await api<{ key?: { publicKey?: string; secret?: string } }>(`/observability/projects/${encodeURIComponent(created.id)}/keys`, { method: "POST", body: browser ? { browser: true, allowedOrigins: origins } : {} });
      setSecret(key.key?.secret ?? ""); setPublicKey(key.key?.publicKey ?? ""); setName(""); setNativeServiceId(""); await onCreated();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "監視プロジェクトを作成できませんでした"); }
    finally { setBusy(false); }
  };
  return <Card title="アプリを監視する" hint="外部アプリはデプロイなしで登録できます。ネイティブサービスはサービスIDを指定してリリースと関連付けます。">
    <form className="platform-form" onSubmit={create}>
      <label>名前<input required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} placeholder="例: Storefront API" /></label>
      <label>ネイティブサービスID <input value={nativeServiceId} onChange={(event) => setNativeServiceId(event.target.value)} placeholder="外部アプリでは空欄" /></label>
      <label>イベント保持日数 <input required type="number" min="1" max="90" value={retentionDays} onChange={(event) => setRetentionDays(event.target.value)} /></label>
      <label><input type="checkbox" checked={browser} onChange={(event) => setBrowser(event.target.checked)} /> ブラウザから直接送信する</label>
      {browser ? <label>許可するOrigin <textarea required value={allowedOrigins} onChange={(event) => setAllowedOrigins(event.target.value)} placeholder={"https://app.example.com\nhttps://preview.example.com"} /><small className="platform-form-note">1行に1つ。公開キーはOriginの許可リスト内でだけ利用できます。</small></label> : null}
      <button className="button primary" type="submit" disabled={busy}>{busy ? "作成中…" : "監視プロジェクトを作成"}</button>
    </form>
    {secret ? <div className="platform-inline-notice" role="status"><strong>サーバー用の受信キー</strong><code>{secret}</code><p>このキーは一度だけ表示します。アプリの環境変数に保存してください。</p></div> : null}
    {publicKey && browser ? <div className="platform-inline-notice" role="status"><strong>ブラウザ用の公開キー</strong><code>{publicKey}</code><p>許可したOriginだけで使える公開識別子です。管理APIの権限はありません。</p></div> : null}
    {error ? <p className="platform-inline-error" role="alert">{error}</p> : null}
  </Card>;
}

function IssueList({ project, onOpenNativeService }: { project: ObservabilityProject; onOpenNativeService?: (serviceId: string, environmentId: string) => void }) {
  const [issues, setIssues] = useState<ObservabilityIssue[]>([]);
  const [status, setStatus] = useState("unresolved");
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<ObservabilityIssue | null>(null);
  const [repositories, setRepositories] = useState<GitHubRepository[]>([]);
  const [repositoryId, setRepositoryId] = useState("");
  const [confirmGitHub, setConfirmGitHub] = useState(false);
  const [candidates, setCandidates] = useState<GitHubCandidate[]>([]);
  const reload = async () => {
    setLoading(true); setError("");
    try {
      const search = new URLSearchParams({ limit: "50" });
      if (status) search.set("status", status);
      if (query.trim()) search.set("query", query.trim());
      const result = await api<{ issues?: ObservabilityIssue[] }>(`/observability/projects/${encodeURIComponent(project.id)}/issues?${search}`);
      setIssues(result.issues ?? []); setSelected((current) => current ? (result.issues ?? []).find((issue) => issue.id === current.id) ?? null : null);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Issueを読み込めませんでした"); }
    finally { setLoading(false); }
  };
  useEffect(() => { void reload(); }, [project.id, status]);
  useEffect(() => {
    void api<{ repositories?: GitHubRepository[] }>(`/observability/projects/${encodeURIComponent(project.id)}/github-repositories`)
      .then((result) => setRepositories(result.repositories ?? []))
      .catch(() => setRepositories([]));
  }, [project.id]);
  useEffect(() => {
    if (!selected) { setCandidates([]); return; }
    void api<{ candidates?: GitHubCandidate[] }>(`/observability/issues/${encodeURIComponent(selected.id)}/github-candidates`)
      .then((result) => setCandidates(result.candidates ?? []))
      .catch(() => setCandidates([]));
  }, [selected?.id]);
  const action = async (actionName: "resolve" | "ignore" | "reopen") => {
    if (!selected) return;
    try { await api(`/observability/projects/${encodeURIComponent(project.id)}/issues/${encodeURIComponent(selected.id)}/actions`, { method: "POST", body: { action: actionName } }); await reload(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Issueを更新できませんでした"); }
  };
  const createGitHubIssue = async () => {
    if (!selected) return;
    const repository = repositories.find((item) => String(item.repositoryId) === repositoryId);
    if (!repository) { setError("GitHub Issueの作成先リポジトリを選択してください"); return; }
    try { await api(`/observability/issues/${encodeURIComponent(selected.id)}/github-issue`, { method: "POST", body: { installationId: repository.installationId, repositoryId: repository.repositoryId } }); await reload(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "GitHub Issueを作成できませんでした"); }
  };
  return <Card title={project.name} hint={`${project.nativeServiceId ? "ネイティブサービス" : "外部アプリ"} · ${ingestionState(project)} · 最終受信 ${when(project.lastSeenAt)}`}>
    <dl className="platform-metering-values"><div><dt>受理</dt><dd>{project.stats?.accepted ?? 0}</dd></div><div><dt>集約</dt><dd>{project.stats?.aggregated ?? 0}</dd></div><div><dt>サンプル外</dt><dd>{project.stats?.sampled ?? 0}</dd></div><div><dt>拒否・欠測</dt><dd>{droppedCount(project.stats)}</dd></div></dl>
    {droppedCount(project.stats) ? <p className="platform-form-note">不正 {project.stats?.invalid ?? 0} · 速度制限 {project.stats?.rateLimited ?? 0} · 上限超過 {project.stats?.quotaExceeded ?? 0} · キュー満杯 {project.stats?.queueFull ?? 0}</p> : null}
    <div className="platform-form"><label>状態<select value={status} onChange={(event) => setStatus(event.target.value)}><option value="unresolved">未解決</option><option value="resolved">解決済み</option><option value="ignored">無視</option><option value="">すべて</option></select></label><label>検索<input value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void reload(); }} placeholder="メッセージ、release、fingerprint" /></label><button type="button" className="button" onClick={() => void reload()} disabled={loading}>更新</button></div>
    {error ? <p className="platform-inline-error" role="alert">{error}</p> : null}
    {loading ? <Empty>読み込み中…</Empty> : issues.length ? <ul className="platform-list">{issues.map((issue) => <li key={issue.id}><button type="button" className="platform-list-button" onClick={() => setSelected(issue)}><strong>{issue.level?.toUpperCase() ?? "ERROR"} · {sampleText(issue.representativeEvent)}</strong><small>{issue.occurrenceCount ?? 0}件 · 最終 {when(issue.lastSeen)} · {issue.status}</small></button></li>)}</ul> : <Empty>この条件に一致するIssueはありません。</Empty>}
    {selected ? <section className="platform-issue-detail" aria-live="polite"><h4>{sampleText(selected.representativeEvent)}</h4><p>{selected.occurrenceCount ?? 0}回 · 初回 {when(selected.firstSeen)} · 最終 {when(selected.lastSeen)}</p><p>release: {selected.lastRelease ?? "未指定"} · fingerprint: {selected.fingerprint ?? "未生成"}</p>{selected.nativeDeployment ? <p className="platform-form-note">ネイティブのRevision {selected.nativeDeployment.revisionId.slice(0, 8)}{selected.nativeDeployment.commitUrl ? <> · <a href={selected.nativeDeployment.commitUrl} target="_blank" rel="noreferrer">commit {selected.nativeDeployment.commitSha?.slice(0, 12)}</a></> : null} {onOpenNativeService ? <button type="button" className="quiet" onClick={() => onOpenNativeService(selected.nativeDeployment!.serviceId, selected.nativeDeployment!.environmentId)}>サービスのデプロイ画面を開く</button> : null}</p> : null}{selected.representativeEvent?.exception?.stack ? <pre className="platform-observability-stack">{selected.representativeEvent.exception.stack}</pre> : null}{selected.githubIssue?.url ? <p><a href={selected.githubIssue.url} target="_blank" rel="noreferrer">GitHub Issue #{selected.githubIssue.number}</a></p> : repositories.length ? <div className="platform-form"><label>GitHub Issueの作成先<select value={repositoryId} onChange={(event) => { setRepositoryId(event.target.value); setConfirmGitHub(false); }}><option value="">リポジトリを選択</option>{repositories.map((repository) => <option key={repository.repositoryId} value={repository.repositoryId}>{repository.repository}</option>)}</select></label>{confirmGitHub ? <div className="platform-inline-notice"><strong>GitHub Issueの内容</strong><p>[Knotplane] {sampleText(selected.representativeEvent)}</p><p>Fingerprint: {selected.fingerprint ?? "未生成"}<br />Release: {selected.lastRelease ?? "未指定"}</p><button className="button primary" type="button" onClick={() => void createGitHubIssue()}>この内容でGitHub Issueを作成</button></div> : <button className="button" type="button" disabled={!repositoryId} onClick={() => setConfirmGitHub(true)}>Issue案を確認</button>}</div> : <p className="platform-form-note">所有者がこの監視プロジェクトでGitHubリポジトリを有効にすると、Issueを作成できます。</p>}{candidates.length ? <ul className="platform-list">{candidates.map((pull) => <li key={`${pull.repository}-${pull.pullNumber}`}><a href={pull.pullUrl} target="_blank" rel="noreferrer">PR #{pull.pullNumber}</a>{pull.merged ? <small>マージ済み。解決候補です。</small> : <small>確認中</small>}</li>)}</ul> : null}<div className="platform-actions">{selected.status !== "resolved" ? <button className="button primary" type="button" onClick={() => void action("resolve")}>解決</button> : <button className="button" type="button" onClick={() => void action("reopen")}>再オープン</button>}{selected.status !== "ignored" ? <button className="button" type="button" onClick={() => void action("ignore")}>無視</button> : null}</div></section> : null}
  </Card>;
}

function AlertSettings({ project }: { project: ObservabilityProject }) {
  const [endpoint, setEndpoint] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [configured, setConfigured] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void api<{ configured?: boolean; enabled?: boolean }>(`/observability/projects/${encodeURIComponent(project.id)}/alerts`)
      .then((result) => { setConfigured(result.configured === true); setEnabled(result.enabled !== false); })
      .catch((reason) => setError(reason instanceof Error ? reason.message : "通知設定を読み込めませんでした"));
  }, [project.id]);
  const save = async () => {
    setBusy(true); setError("");
    try {
      await api(`/observability/projects/${encodeURIComponent(project.id)}/alerts`, { method: "PUT", body: { endpoint: endpoint.trim(), enabled } });
      setConfigured(true); setEndpoint("");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "通知設定を保存できませんでした"); }
    finally { setBusy(false); }
  };
  const remove = async () => {
    setBusy(true); setError("");
    try { await api(`/observability/projects/${encodeURIComponent(project.id)}/alerts`, { method: "DELETE", body: {} }); setConfigured(false); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "通知設定を解除できませんでした"); }
    finally { setBusy(false); }
  };
  return <Card title={`${project.name} の通知`} hint="新しいIssueのWebhook通知は、送信先を明示して有効にした場合だけ配送します。">
    <div className="platform-form"><label>Webhook URL <input type="url" value={endpoint} onChange={(event) => setEndpoint(event.target.value)} placeholder={configured ? "変更するURLを入力" : "https://hooks.example.com/knotplane"} /></label><label><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} /> 通知を有効にする</label><div className="platform-actions"><button type="button" className="button primary" disabled={busy || !endpoint.trim()} onClick={() => void save()}>{busy ? "保存中…" : configured ? "通知先を更新" : "通知先を追加"}</button>{configured ? <button type="button" className="button" disabled={busy} onClick={() => void remove()}>通知先を解除</button> : null}</div></div>{error ? <p className="platform-inline-error" role="alert">{error}</p> : null}
  </Card>;
}

function GitHubSettings({ project }: { project: ObservabilityProject }) {
  const [installed, setInstalled] = useState<GitHubRepository[]>([]);
  const [enabled, setEnabled] = useState<GitHubRepository[]>([]);
  const [repositoryId, setRepositoryId] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const reload = async () => {
    try {
      const [available, selected] = await Promise.all([
        api<{ repositories?: GitHubRepository[] }>("/github-app/repositories"),
        api<{ repositories?: GitHubRepository[] }>(`/observability/projects/${encodeURIComponent(project.id)}/github-repositories`),
      ]);
      setInstalled(available.repositories ?? []); setEnabled(selected.repositories ?? []); setError("");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "GitHub連携を読み込めませんでした"); }
  };
  useEffect(() => { void reload(); }, [project.id]);
  const enable = async () => {
    const repository = installed.find((item) => String(item.repositoryId) === repositoryId);
    if (!repository) return;
    setBusy(true); setError("");
    try { await api(`/observability/projects/${encodeURIComponent(project.id)}/github-repositories`, { method: "PUT", body: { installationId: repository.installationId, repositoryId: repository.repositoryId } }); await reload(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "GitHubリポジトリを有効にできませんでした"); }
    finally { setBusy(false); }
  };
  const disable = async (repository: GitHubRepository) => {
    setBusy(true); setError("");
    try { await api(`/observability/projects/${encodeURIComponent(project.id)}/github-repositories/${encodeURIComponent(String(repository.repositoryId))}`, { method: "DELETE", body: {} }); await reload(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "GitHubリポジトリを解除できませんでした"); }
    finally { setBusy(false); }
  };
  const available = installed.filter((repository) => !enabled.some((item) => item.repositoryId === repository.repositoryId));
  return <Card title={`${project.name} のGitHub連携`} hint="この監視プロジェクトでIssueを作成できるリポジトリを、所有者が明示して選びます。">
    {available.length ? <div className="platform-form"><label>有効にするリポジトリ<select value={repositoryId} onChange={(event) => setRepositoryId(event.target.value)}><option value="">リポジトリを選択</option>{available.map((repository) => <option key={repository.repositoryId} value={repository.repositoryId}>{repository.repository}</option>)}</select></label><button type="button" className="button" disabled={busy || !repositoryId} onClick={() => void enable()}>この監視プロジェクトで有効にする</button></div> : <p className="platform-form-note">GitHub Appが未接続か、すべての接続済みリポジトリを有効にしています。</p>}
    {enabled.length ? <ul className="platform-list">{enabled.map((repository) => <li key={repository.repositoryId}><strong>{repository.repository}</strong><button type="button" className="button" disabled={busy} onClick={() => void disable(repository)}>解除</button></li>)}</ul> : null}
    {error ? <p className="platform-inline-error" role="alert">{error}</p> : null}
  </Card>;
}

export function ObservabilityPanel({ data, error, exportMetrics, projectId, environmentId, onOpenNativeService }: { data: ObservabilityData | null; error: string; exportMetrics: () => Promise<void>; projectId: string | null; environmentId: string | null; onOpenNativeService?: (serviceId: string, environmentId: string) => void }) {
  const [projects, setProjects] = useState<ObservabilityProject[]>([]);
  const [projectsError, setProjectsError] = useState("");
  const [exportError, setExportError] = useState("");
  const [exporting, setExporting] = useState(false);
  const metrics = aggregateMetrics(data?.metrics ?? "");
  const reloadProjects = async () => {
    if (!projectId) return;
    try { const result = await api<{ projects?: ObservabilityProject[] }>(`/observability/projects?projectId=${encodeURIComponent(projectId)}`); setProjects(result.projects ?? []); setProjectsError(""); }
    catch (reason) { setProjects([]); setProjectsError(reason instanceof Error ? reason.message : "監視プロジェクトを読み込めませんでした"); }
  };
  useEffect(() => { void reloadProjects(); }, [projectId]);
  const scoped = useMemo(() => projects.filter((project) => !environmentId || !project.environmentId || project.environmentId === environmentId), [environmentId, projects]);
  return <><div className="platform-grid">
    <Card title="Controlのメトリクス" hint="値・ログ・リクエスト本文は含まない集計値です。Prometheus形式でも取得できます。">
      {error ? <p className="platform-inline-error">{error}</p> : metrics.length ? <dl className="platform-metering-values">{metrics.map((metric) => <div key={metric.name}><dt>{metricName(metric.name)}</dt><dd>{metric.value}</dd></div>)}</dl> : <Empty>まだ集計できるメトリクスはありません。</Empty>}
      {!error ? <div className="platform-actions"><a className="quiet" href="/api/v1/observability/metrics" target="_blank" rel="noreferrer">Prometheusを開く</a><button type="button" className="button primary" disabled={exporting} onClick={() => { setExporting(true); setExportError(""); void exportMetrics().catch((reason) => setExportError(reason instanceof Error ? reason.message : "送信できませんでした")).finally(() => setExporting(false)); }}>{exporting ? "送信中…" : "Collectorへ送信"}</button></div> : null}
      {exportError ? <p className="platform-inline-error">{exportError}</p> : null}
    </Card>
    <Card title="監査イベント" hint="最新の操作メタデータだけを表示します。対象IDや入力値は表示しません。">{error ? <p className="platform-inline-error">Owner権限が必要です。</p> : data?.events.length ? <ul className="platform-list">{data.events.map((event) => <li key={String(event.id)}><div><strong>{String(event.action ?? "操作")}</strong><small>{when(Number(event.createdAt))}</small></div></li>)}</ul> : <Empty>まだ監査イベントはありません。</Empty>}</Card>
  </div>{projectId ? <div className="platform-grid platform-observability-projects"><ProjectSetup projectId={projectId} environmentId={environmentId} onCreated={reloadProjects} />{projectsError ? <p className="platform-inline-error" role="alert">{projectsError}</p> : null}{scoped.map((project) => <div key={project.id}><IssueList project={project} onOpenNativeService={onOpenNativeService} /><AlertSettings project={project} /><GitHubSettings project={project} /></div>)}</div> : null}</>;
}
