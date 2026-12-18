import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { api, ApiError } from "./api";
import { PasskeyPanel } from "./Account";
import "./projects-home.css";

type Project = { id: string; name: string };
type ProjectsState = {
  projects: Project[];
  environments: { id: string; projectId: string; closedAt?: number | null }[];
  services: { environmentId: string }[];
  projectCreationAllowed?: boolean;
};

export function ProjectsHome({
  onLogout,
  afterSetup,
  clearAfterSetup,
  passkeysAvailable,
  refreshSession,
}: {
  onLogout: () => Promise<void>;
  afterSetup: { adminDomain?: string } | null;
  clearAfterSetup: () => void;
  passkeysAvailable: boolean;
  refreshSession: () => Promise<void>;
}) {
  const navigate = useNavigate();
  const [data, setData] = useState<ProjectsState | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [createError, setCreateError] = useState("");
  const [logoutError, setLogoutError] = useState(false);
  const [passkeysOpen, setPasskeysOpen] = useState(false);
  const submitInFlight = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(false);
    void api<ProjectsState>("state", { signal: controller.signal }).then(
      (state) => { if (!controller.signal.aborted) setData(state); },
      () => { if (!controller.signal.aborted) setLoadError(true); },
    );
    return () => controller.abort();
  }, [retry]);

  const projects = data?.projects ?? [];
  const allowCreate = data?.projectCreationAllowed === true;
  const filtered = projects.filter((project) => project.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const environmentsByProject = new Map<string, { environments: number; services: number }>();
  const projectByEnvironment = new Map<string, { environments: number; services: number }>();
  for (const environment of data?.environments ?? []) {
    if (environment.closedAt) continue;
    const counts = environmentsByProject.get(environment.projectId) ?? { environments: 0, services: 0 };
    counts.environments++;
    environmentsByProject.set(environment.projectId, counts);
    projectByEnvironment.set(environment.id, counts);
  }
  for (const service of data?.services ?? []) {
    const counts = projectByEnvironment.get(service.environmentId);
    if (counts) counts.services++;
  }

  return (
    <div className="projects-home">
      <header className="projects-header">
        <div className="projects-shell projects-header-inner">
          <Link to="/" className="brand" aria-label="Knotplane home">
            <i aria-hidden="true">K</i> knotplane
          </Link>
          <nav className="projects-nav" aria-label="Control">
            <Link to="/platform/$tab" params={{ tab: "overview" }}>運用</Link>
            {allowCreate && passkeysAvailable ? (
              <button type="button" id="passkey-open" className="quiet" aria-expanded={passkeysOpen} onClick={() => setPasskeysOpen(!passkeysOpen)}>
                パスキー
              </button>
            ) : null}
            <button type="button" className="quiet" onClick={() => {
              setLogoutError(false);
              void onLogout().catch(() => setLogoutError(true));
            }}>ログアウト</button>
          </nav>
        </div>
      </header>
      {allowCreate && passkeysAvailable && passkeysOpen ? (
        <PasskeyPanel onClose={() => setPasskeysOpen(false)} onRefresh={() => void refreshSession()} />
      ) : null}
      <main className="projects-shell projects-main">
        {logoutError ? <p role="alert" className="projects-notice">ログアウトできませんでした。もう一度試してください。</p> : null}
        {afterSetup ? (
          <div className="projects-notice" role="status">
            {afterSetup.adminDomain
              ? <>管理者を登録しました。{afterSetup.adminDomain} のDNSをこのサーバーへ向けて、証明書の発行状況を確認してください。</>
              : "管理者を登録しました。"}
            <button type="button" className="quiet" aria-label="通知を閉じる" onClick={clearAfterSetup}>閉じる</button>
          </div>
        ) : null}
        <div className="projects-intro">
          <p className="kicker">KNOTPLANE CONTROL</p>
          <h1>プロジェクト</h1>
          <p>アプリ、データベース、環境をプロジェクトごとにまとめて管理します。</p>
        </div>
        <div className="projects-tools">
          {projects.length ? (
            <label className="projects-search">
              <span className="projects-sr">プロジェクトを検索</span>
              <svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="8.5" cy="8.5" r="4.5" /><path d="m12 12 4 4" /></svg>
              <input type="search" placeholder="プロジェクトを検索…" value={query} onChange={(event) => setQuery(event.target.value)} />
            </label>
          ) : null}
          {allowCreate ? (
            <button className="button primary projects-add" type="button" onClick={() => {
              setCreateError("");
              dialog.current?.showModal();
            }}>
              <span aria-hidden="true">＋</span> 新規プロジェクト
            </button>
          ) : null}
        </div>
        {loadError ? (
          <div className="projects-empty">
            <p role="alert">プロジェクトを読み込めませんでした。</p>
            <button className="button" type="button" onClick={() => setRetry(retry + 1)}>再試行</button>
          </div>
        ) : !data ? (
          <p className="projects-empty" role="status">プロジェクトを読み込み中…</p>
        ) : projects.length === 0 ? (
          <div className="projects-empty">
            <h2>まだプロジェクトがありません</h2>
            <p>{allowCreate ? "新規プロジェクトを作成して、最初のアプリを追加しましょう。" : "アクセスできるプロジェクトが割り当てられていません。"}</p>
          </div>
        ) : filtered.length === 0 ? (
          <p className="projects-empty" role="status">検索条件に一致するプロジェクトがありません。</p>
        ) : (
          <ul className="projects-grid" aria-label="プロジェクト一覧">
            {filtered.map((project) => {
              const counts = environmentsByProject.get(project.id);
              return (
                <li key={project.id}>
                  <Link to="/canvas" search={{ project: project.id }} className="project-card">
                    <span className="project-card-icon" aria-hidden="true">
                      <svg viewBox="0 0 20 20"><rect x="3.5" y="4.5" width="13" height="11" rx="2" /><path d="M4 8h12" /></svg>
                    </span>
                    <strong>{project.name}</strong>
                    <span className="project-card-arrow" aria-hidden="true">↗</span>
                    <span className="project-card-meta">環境 {counts?.environments ?? 0} <span aria-hidden="true">·</span> サービス {counts?.services ?? 0}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </main>
      <dialog ref={dialog} className="projects-dialog" aria-labelledby="create-project-title" onCancel={(event) => {
        if (submitInFlight.current) event.preventDefault();
      }} onClose={() => dialog.current?.querySelector("form")?.reset()}>
        <h2 id="create-project-title">プロジェクトを作成</h2>
        <p>プロジェクトを作成したら、Canvasで環境とアプリを追加できます。</p>
        <form onSubmit={async (event) => {
          event.preventDefault();
          if (!allowCreate || submitInFlight.current) return;
          const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
          if (!name) {
            setCreateError("プロジェクト名を入力してください。");
            return;
          }
          submitInFlight.current = true;
          setSaving(true);
          setCreateError("");
          try {
            const created = await api<Project>("/projects", { body: { name } });
            dialog.current?.close();
            await navigate({ to: "/canvas", search: { project: created.id } });
          } catch (error) {
            setCreateError(error instanceof ApiError && error.status === 409
              ? "同じ名前のプロジェクトが既にあります。"
              : error instanceof ApiError && error.status === 403
                ? "プロジェクトを作成できるのはオーナーのみです。"
                : "プロジェクトを作成できませんでした。名前を確認して、もう一度試してください。");
          } finally {
            submitInFlight.current = false;
            setSaving(false);
          }
        }}>
          <label>
            プロジェクト名
            <input name="name" required maxLength={80} autoFocus aria-describedby={createError ? "create-project-error" : undefined} />
          </label>
          {createError ? <p id="create-project-error" role="alert">{createError}</p> : null}
          <div className="projects-dialog-actions">
            <button type="button" className="button" disabled={saving} onClick={() => dialog.current?.close()}>キャンセル</button>
            <button className="button primary" type="submit" disabled={saving}>{saving ? "作成中…" : "作成"}</button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
