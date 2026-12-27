import {
  type ComponentProps,
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link } from "@tanstack/react-router";
import { ApiError, api } from "./api";
import { Account } from "./Account";
import { Dialog } from "./Dialog";
import { ActivityPanel, ActivityReopenButton, useActivityOpen, useAlertCenter } from "./Activity";
import { Canvas } from "./Canvas";
import { Changes } from "./Changes";
import { GitModal, Inspector, ServiceModal } from "./Inspector";
import { Platform } from "./Platform";
import type { DashboardDraft, DashboardRecord } from "./dashboard-types";
import { StateRefreshCoordinator, type StateRefreshKind } from "./state-refresh";

export type DashboardProps = {
  onLogout: () => void;
  afterSetup: { adminDomain?: string } | null;
  platformTab: string | null;
  navigatePlatform: (tab: string | null) => void;
  requestedProject?: string;
  navigateProject: (id: string) => void;
  children?: ReactNode;
};
type ModalName =
  | "project"
  | "environment"
  | "resource"
  | "service"
  | "git"
  | "binding"
  | "create"
  | "preview"
  | "preview-database"
  | "network"
  | "variables"
  | "sync"
  | "compose"
  | null;
const list = <T,>(value: unknown) => (Array.isArray(value) ? (value as T[]) : []);
const record = (value: unknown): DashboardRecord =>
  value && typeof value === "object" ? (value as DashboardRecord) : {};
const text = (value: unknown) => (typeof value === "string" ? value : "");
const find = (items: DashboardRecord[], id: string | null) => items.find((item) => item.id === id) ?? null;
const name = (item: DashboardRecord | null) => text(item?.name) || "Unnamed";
const protectedEnvironment = (item: DashboardRecord | null) =>
  Boolean(item?.protected || ["production", "prod"].includes(text(item?.name).toLowerCase()));
type CanvasItem = ComponentProps<typeof Canvas>["services"][number];
const stringMap = (value: unknown) =>
  Object.fromEntries(
    Object.entries(record(value)).flatMap(([key, item]) => (typeof item === "string" ? [[key, item]] : [])),
  );
const canvasItem = (item: DashboardRecord): CanvasItem => ({
  id: text(item.id),
  name: name(item),
  kind: text(item.kind) || undefined,
  type: text(item.type) || undefined,
  state: text(item.state) || undefined,
  domains: list<unknown>(item.domains).filter((domain): domain is string => typeof domain === "string"),
  exposure: record(item.exposure),
  git: item.git,
  volumeName: text(item.volumeName) || undefined,
  bindings: stringMap(item.bindings),
  links: stringMap(item.links),
  rpcBindings: Object.fromEntries(
    Object.entries(record(item.rpcBindings)).map(([alias, binding]) => [
      alias,
      { service: text(record(binding).service) || undefined },
    ]),
  ),
});
const previewUrls = (services: DashboardRecord[], localHttpsPort: unknown) => {
  const port = typeof localHttpsPort === "number" && Number.isInteger(localHttpsPort) ? localHttpsPort : 8443;
  return services.flatMap((service) =>
    list<unknown>(service.domains).flatMap((domain) => {
      if (typeof domain !== "string" || !domain) return [];
      const localOnly = domain.endsWith(".localhost");
      return [{ serviceName: name(service), localOnly, url: `https://${domain}${localOnly ? `:${port}` : ""}` }];
    }),
  );
};

function Brand() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <path d="M4.5 4.5h3.2l4.6 5.5 3.7-4.1" />
      <path d="M4.5 15.5h3.2L12.3 10l3.7 4.1" />
      <circle cx="4.3" cy="4.5" r="1.1" />
      <circle cx="4.3" cy="15.5" r="1.1" />
      <circle cx="16.1" cy="5.9" r="1.1" />
      <circle cx="16.1" cy="14.1" r="1.1" />
    </svg>
  );
}
function Modal({ title, children, close }: { title: string; children: React.ReactNode; close: () => void }) {
  return (
    <Dialog
      title={title}
      onClose={close}
      className="modal"
      backdropClassName="modal-backdrop"
      backdropId="modal-backdrop"
      id="modal"
      showHeader={false}
      contentId="modal-content"
      contentClassName="modal-content"
    >
      <button id="modal-close" className="modal-close" type="button" aria-label="閉じる" onClick={close}>
        ×
      </button>
      {children}
    </Dialog>
  );
}
function Toast({ value }: { value: { message: string; error?: boolean } | null }) {
  return value ? (
    <div className={`toast${value.error ? " is-error" : ""}`} role="status">
      {value.message}
    </div>
  ) : null;
}

type ComposePlan = {
  fingerprint: string;
  projectName: string;
  environmentName: string;
  services: Array<{ name: string; spec: { kind: string; port?: number }; resourceNames: string[]; sourcePorts: string[] }>;
  resources: Array<{ name: string; type: string }>;
  warnings: string[];
  unsupported: string[];
  estimatedDowntime: string;
};
type ComposePublication = { exposure: "private" | "traefik" | "cloudflare" | "direct"; domain: string; hostPort: string };
function ComposeImportForm({ close, refresh, select, toast }: { close: () => void; refresh: () => Promise<void>; select: (projectId: string, environmentId: string) => void; toast: (message: string, error?: boolean) => void }) {
  const [compose, setCompose] = useState("");
  const [plan, setPlan] = useState<ComposePlan | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [publications, setPublications] = useState<Record<string, ComposePublication>>({});
  const review = async () => {
    setBusy(true); setError("");
    try {
      const next = await api<ComposePlan>("/compose-import/plan", { method: "POST", body: { compose } });
      setPlan(next);
      setPublications(Object.fromEntries(next.services.filter((item) => item.sourcePorts.length).map((item) => [item.name, { exposure: "private", domain: "", hostPort: "" }] )));
    }
    catch (reason) { setError(reason instanceof Error ? reason.message : "compose.yamlを確認できませんでした"); }
    finally { setBusy(false); }
  };
  const apply = async () => {
    if (!plan) return;
    setBusy(true); setError("");
    try {
      const targets: Record<string, unknown> = {};
      for (const [name, target] of Object.entries(publications)) {
        if (target.exposure === "private") continue;
        if (target.exposure === "direct") targets[name] = { exposure: { kind: "direct", hostPort: Number(target.hostPort), bindAddress: "127.0.0.1" } };
        else targets[name] = { ...(target.domain.trim() ? { domain: target.domain.trim() } : {}), exposure: { kind: target.exposure } };
      }
      const result = record(await api("/compose-import/apply", { method: "POST", body: { compose, fingerprint: plan.fingerprint, confirm: true, acceptUnsupported: plan.unsupported.length > 0, targets } }));
      await refresh(); select(text(result.projectId), text(result.environmentId)); close(); toast("Composeの取り込みを開始しました");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Composeを取り込めませんでした"); }
    finally { setBusy(false); }
  };
  return <section className="compose-import" aria-label="Docker Composeを取り込む">
    <p className="kicker">COMPOSE IMPORT</p><h2>compose.yamlを取り込む</h2>
    <p>解析だけを行い、Docker Composeや記載されたコマンドはこのホストで実行しません。</p>
    <label>compose.yaml<textarea value={compose} onChange={(event) => { setCompose(event.target.value); setPlan(null); }} rows={15} placeholder="services:\n  web:\n    image: nginx:1" spellCheck={false} /></label>
    {error ? <p className="form-error" role="alert">{error}</p> : null}
    {!plan ? <button type="button" className="button primary" disabled={busy || !compose.trim()} onClick={() => void review()}>取り込み内容を確認</button> : <>
      <section className="compose-import-plan"><strong>{plan.projectName} / {plan.environmentName}</strong><p>停止時間の見込み {plan.estimatedDowntime}</p>
        <p>サービス {plan.services.map((item) => `${item.name} (${item.spec.kind})`).join("、") || "なし"}</p><p>リソース {plan.resources.map((item) => `${item.name} (${item.type})`).join("、") || "なし"}</p>
        {plan.services.filter((item) => item.sourcePorts.length).map((item) => {
          const publication = publications[item.name] ?? { exposure: "private" as const, domain: "", hostPort: "" };
          const update = (next: Partial<ComposePublication>) => setPublications((current) => ({ ...current, [item.name]: { ...publication, ...next } }));
          return <fieldset key={item.name} className="compose-publication"><legend>{item.name} の公開</legend><p>Composeのport {item.sourcePorts.join("、")} は自動公開しません。</p>
            <label>公開方法<select value={publication.exposure} onChange={(event) => update({ exposure: event.target.value as ComposePublication["exposure"] })}><option value="private">内部ネットワークのみ</option><option value="traefik">Traefikのドメイン</option><option value="cloudflare">Cloudflare Tunnel</option><option value="direct">ホストのTCPポート</option></select></label>
            {(publication.exposure === "traefik" || publication.exposure === "cloudflare") ? <label>ドメイン<input value={publication.domain} onChange={(event) => update({ domain: event.target.value })} placeholder={publication.exposure === "cloudflare" ? "空欄でTunnelの自動ドメイン" : "app.example.com"} required={publication.exposure === "traefik"} /></label> : null}
            {publication.exposure === "direct" ? <label>ホストport<input type="number" min="1" max="65535" value={publication.hostPort} onChange={(event) => update({ hostPort: event.target.value })} required /></label> : null}
          </fieldset>;
        })}
        {plan.warnings.length ? <ul>{plan.warnings.map((item) => <li key={item}>{item}</li>)}</ul> : null}
        {plan.unsupported.length ? <><p className="form-error">次の項目は取り込まれません。内容を手動で設定してください。</p><ul>{plan.unsupported.map((item) => <li key={item}>{item}</li>)}</ul></> : null}
      </section>
      <button type="button" className="button primary" disabled={busy} onClick={() => void apply()}>確認して取り込む</button><button type="button" className="quiet" disabled={busy} onClick={() => setPlan(null)}>内容を修正</button>
    </>}
  </section>;
}

type CloudflareNetwork = {
  accountId: string;
  zoneId: string;
  zoneName: string;
  tunnelName: string;
  tunnelId: string | null;
  updatedAt: number;
  connection: null | {
    state: "healthy" | "degraded" | "unknown";
    connections: number | null;
    checkedAt: number;
  };
};

function cloudflareConnectionLabel(network: CloudflareNetwork) {
  if (!network.tunnelId || !network.connection) return "Tunnelの作成を待機中";
  if (network.connection.state === "healthy")
    return `${network.connection.connections ?? "—"}本の接続が稼働中`;
  if (network.connection.state === "degraded") return "接続の確認が必要です";
  return "接続状態を確認中";
}

function CloudflareNetworkPanel({ toast }: { toast: (message: string, error?: boolean) => void }) {
  const [network, setNetwork] = useState<CloudflareNetwork | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void api<CloudflareNetwork>("/networking/cloudflare")
      .then((value) => {
        if (active) setNetwork(value);
      })
      .catch((caught) => {
        if (!active) return;
        if (caught instanceof ApiError && caught.status === 404) return;
        setError(caught instanceof Error ? caught.message : "Cloudflare設定を読み込めませんでした。");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setSaving(true);
    setError("");
    try {
      const next = await api<CloudflareNetwork>("/networking/cloudflare", {
        method: "PUT",
        body: {
          accountId: String(values.get("accountId") ?? "").trim(),
          zoneId: String(values.get("zoneId") ?? "").trim(),
          zoneName: String(values.get("zoneName") ?? "").trim(),
          tunnelName: String(values.get("tunnelName") ?? "").trim(),
          apiToken: String(values.get("apiToken") ?? ""),
        },
      });
      setNetwork(next);
      toast("Cloudflare Tunnelの同期設定を保存しました");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Cloudflare設定を保存できませんでした。");
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <p className="kicker">NETWORKING</p>
      <h2>Cloudflare Tunnel</h2>
      <p>1台のKnotplaneホストに1つのTunnelを作成し、Webサービスの公開ドメインを同期します。</p>
      {loading ? <p className="network-copy">設定を読み込み中…</p> : null}
      {!loading && network ? (
        <div className="network-cloudflare-state" role="status">
          <span className={`network-state-dot ${network.connection?.state ?? (network.tunnelId ? "unknown" : "pending")}`} />
          <div>
            <strong>{network.tunnelName}</strong>
            <small>{network.zoneName} · {cloudflareConnectionLabel(network)}</small>
          </div>
        </div>
      ) : null}
      <form key={network?.updatedAt ?? "new"} onSubmit={(event) => void submit(event)}>
        <label>
          Cloudflare Account ID
          <input name="accountId" defaultValue={network?.accountId ?? ""} autoComplete="off" required />
        </label>
        <label>
          Zone ID
          <input name="zoneId" defaultValue={network?.zoneId ?? ""} autoComplete="off" required />
        </label>
        <label>
          Zone
          <input name="zoneName" defaultValue={network?.zoneName ?? ""} placeholder="example.com" required />
        </label>
        <label>
          Tunnel name
          <input name="tunnelName" defaultValue={network?.tunnelName ?? "knotplane"} placeholder="knotplane-home" required />
        </label>
        <label>
          Cloudflare API Token
          <input name="apiToken" type="password" autoComplete="new-password" required={!network} />
          <small>{network ? "空欄なら保存済みのトークンを保持します。" : "トークンは暗号化して保存され、保存後に再表示されません。"}</small>
        </label>
        {error ? <p className="form-error" role="alert">{error}</p> : null}
        <button className="button primary" disabled={saving}>{saving ? "保存中…" : "保存して同期する"}</button>
      </form>
    </>
  );
}

function SimpleForm({
  title,
  kicker,
  children,
  submitLabel,
  submit,
}: {
  title: string;
  kicker: string;
  children: ReactNode;
  submitLabel: string;
  submit: (form: FormData) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await submit(new FormData(event.currentTarget));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "保存できませんでした。もう一度お試しください。");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <p className="kicker">{kicker}</p>
      <h2>{title}</h2>
      <form onSubmit={(event) => void onSubmit(event)}>
        {children}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="button primary" disabled={busy}>
          {busy ? "保存中…" : submitLabel}
        </button>
      </form>
    </>
  );
}

function VariablesForm({
  initialScope,
  project,
  environment,
  toast,
  close,
}: {
  initialScope: "project" | "environment";
  project: DashboardRecord;
  environment: DashboardRecord;
  toast: (message: string, error?: boolean) => void;
  close: () => void;
}) {
  const [scope, setScope] = useState(initialScope);
  const [metadata, setMetadata] = useState<{ names: string[]; version: string } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const target = scope === "project" ? project : environment;
  useEffect(() => {
    let current = true;
    setMetadata(null);
    setError("");
    void api<{ names: string[]; version: string }>(
      `/${scope === "project" ? "projects" : "environments"}/${target.id}/variables`,
    )
      .then((value) => {
        if (current) setMetadata(value);
      })
      .catch((caught) => {
        if (current)
          setError(caught instanceof Error ? caught.message : "Shared variables を読み込めませんでした");
      });
    return () => {
      current = false;
    };
  }, [scope, target.id]);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!metadata) return;
    const form = new FormData(event.currentTarget);
    const key = String(form.get("name") ?? "").trim();
    const value = String(form.get("value") ?? "");
    const remove = String(form.get("remove") ?? "").trim();
    if (!key && !remove) {
      setError("変数名を入力してください");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const next = await api<{ names: string[]; version: string }>(
        `/${scope === "project" ? "projects" : "environments"}/${target.id}/variables`,
        {
          method: "POST",
          body: {
            version: metadata.version,
            set: key ? { [key]: value } : {},
            unset: remove ? [remove] : [],
          },
        },
      );
      setMetadata(next);
      (event.currentTarget.elements.namedItem("name") as HTMLInputElement).value = "";
      (event.currentTarget.elements.namedItem("value") as HTMLInputElement).value = "";
      (event.currentTarget.elements.namedItem("remove") as HTMLInputElement).value = "";
      toast("変数名を保存しました");
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "変数を保存できませんでした";
      setError(
        message.includes("changed") ? "ほかの変更がありました。最新の一覧を読み込みました。" : message,
      );
      if (message.includes("changed")) {
        try {
          setMetadata(
            await api(`/${scope === "project" ? "projects" : "environments"}/${target.id}/variables`),
          );
        } catch {
          /* The visible error remains actionable. */
        }
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <p className="kicker">SHARED VARIABLES</p>
      <h2>{scope === "project" ? "プロジェクト変数" : "環境変数"}</h2>
      <p>値は保存後に再表示されません。</p>
      <form id="shared-variable-form" onSubmit={(event) => void submit(event)}>
        <label>
          スコープ
          <select
            data-testid="shared-variable-scope"
            value={scope}
            onChange={(event) => setScope(event.target.value as "project" | "environment")}
          >
            <option value="environment">環境</option>
            <option value="project">プロジェクト</option>
          </select>
        </label>
        <div className="binding-summary">
          {metadata?.names.length
            ? metadata.names.map((item) => <span key={item}>{item}</span>)
            : metadata
              ? "変数はまだありません"
              : "読み込み中…"}
        </div>
        <label>
          変数名
          <input name="name" pattern="[A-Z][A-Z0-9_]{0,62}" autoComplete="off" />
        </label>
        <label>
          値<input name="value" type="password" autoComplete="new-password" />
        </label>
        <label>
          削除する変数名
          <input name="remove" pattern="[A-Z][A-Z0-9_]{0,62}" autoComplete="off" />
        </label>
        <output aria-live="polite">{error}</output>
        <button className="button primary" disabled={!metadata || busy}>
          {busy ? "保存中…" : "変更を保存"}
        </button>
      </form>
    </>
  );
}

function SyncForm({
  environment,
  environments,
  services,
  resources,
  refresh,
  toast,
  close,
}: {
  environment: DashboardRecord;
  environments: DashboardRecord[];
  services: DashboardRecord[];
  resources: DashboardRecord[];
  refresh: () => Promise<void>;
  toast: (message: string, error?: boolean) => void;
  close: () => void;
}) {
  const sources = environments.filter(
    (item) => item.id !== environment.id && !item.closedAt && !item.preview,
  );
  const [sourceId, setSourceId] = useState(text(sources[0]?.id));
  const [scope, setScope] = useState<"all" | "selected">("all");
  const [selectedServices, setSelectedServices] = useState<string[]>([]);
  const [selectedResources, setSelectedResources] = useState<string[]>([]);
  const [error, setError] = useState("");
  const sourceServices = list<DashboardRecord>(services).filter((item) => item.environmentId === sourceId);
  const sourceResources = list<DashboardRecord>(resources).filter((item) => item.environmentId === sourceId);
  const changeSource = (value: string) => {
    setSourceId(value);
    setSelectedServices([]);
    setSelectedResources([]);
    setError("");
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!sourceId) return;
    if (scope === "selected" && !selectedServices.length && !selectedResources.length) {
      setError("少なくとも1つのサービスまたはリソースを選択してください");
      return;
    }
    try {
      const body =
        scope === "selected"
          ? {
              environmentId: environment.id,
              sourceEnvironmentId: sourceId,
              selection: { services: selectedServices, resources: selectedResources },
            }
          : { environmentId: environment.id, sourceEnvironmentId: sourceId };
      await api(scope === "selected" ? "/changes/sync" : "/changes", { method: "POST", body });
      await refresh();
      close();
      toast("同期変更を作成しました");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "同期変更を作成できませんでした");
    }
  };
  const toggle = (kind: "service" | "resource", id: string) => {
    const set = kind === "service" ? setSelectedServices : setSelectedResources;
    set((items) => (items.includes(id) ? items.filter((item) => item !== id) : [...items, id]));
  };
  return (
    <>
      <p className="kicker">ENVIRONMENT SYNC</p>
      <h2>環境を同期</h2>
      <form id="sync-form" onSubmit={(event) => void submit(event)}>
        <label>
          コピー元
          <select
            name="sourceEnvironmentId"
            value={sourceId}
            onChange={(event) => changeSource(event.target.value)}
          >
            {sources.map((item) => (
              <option key={text(item.id)} value={text(item.id)}>
                {name(item)}
              </option>
            ))}
          </select>
        </label>
        <label className="check">
          <input
            name="scope"
            type="radio"
            value="all"
            checked={scope === "all"}
            onChange={() => setScope("all")}
          />
          すべてを同期
        </label>
        <label className="check">
          <input
            name="scope"
            type="radio"
            value="selected"
            checked={scope === "selected"}
            onChange={() => setScope("selected")}
          />
          選択して同期
        </label>
        {scope === "selected" && (
          <fieldset>
            <legend>選択する構成</legend>
            {sourceServices.map((item) => (
              <label className="check" key={text(item.id)}>
                <input
                  name="services"
                  type="checkbox"
                  value={name(item)}
                  checked={selectedServices.includes(name(item))}
                  onChange={() => toggle("service", name(item))}
                />
                {name(item)}
              </label>
            ))}
            {sourceResources.map((item) => (
              <label className="check" key={text(item.id)}>
                <input
                  name="resources"
                  type="checkbox"
                  value={name(item)}
                  checked={selectedResources.includes(name(item))}
                  onChange={() => toggle("resource", name(item))}
                />
                {name(item)}
              </label>
            ))}
            <button
              type="button"
              className="tiny"
              onClick={() => {
                setSelectedServices([]);
                setSelectedResources([]);
              }}
            >
              選択をクリア
            </button>
          </fieldset>
        )}
        <output id="sync-error" aria-live="polite">
          {error}
        </output>
        <button className="button primary" disabled={!sourceId}>
          変更を作成
        </button>
      </form>
    </>
  );
}

function BindingForm({
  source,
  target,
  services,
  resources,
  drafts,
  onDrafts,
  close,
  toast,
}: {
  source: DashboardRecord;
  target: DashboardRecord;
  services: DashboardRecord[];
  resources: DashboardRecord[];
  drafts: Record<string, DashboardDraft>;
  onDrafts: (value: Record<string, DashboardDraft>) => void;
  close: () => void;
  toast: (message: string, error?: boolean) => void;
}) {
  const resource = resources.some((item) => item.id === target.id);
  const targetName = name(target);
  const suggested = resource
    ? ["postgresql", "mysql", "mariadb"].includes(text(target.type))
      ? "DATABASE_URL"
      : "REDIS_URL"
    : `${targetName
        .replace(/[^a-z0-9]+/gi, "_")
        .replace(/^_+|_+$/g, "")
        .toUpperCase()}_URL`;
  const initial = drafts[text(source.id)] ?? {
    bindings: record(source.bindings) as Record<string, string>,
    links: record(source.links) as Record<string, string>,
    rpcBindings: record(source.rpcBindings),
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const alias = text(form.get("alias")).trim();
    if (!/^[A-Z][A-Z0-9_]{0,62}$/.test(alias)) {
      toast("環境変数名を確認してください", true);
      return;
    }
    const next = { ...initial, bindings: { ...initial.bindings }, links: { ...initial.links } };
    const existing = resource ? next.bindings[alias] : next.links[alias];
    const destination = resource ? text(target.id) : targetName;
    if (existing && existing !== destination) {
      toast(`${alias} は別の接続に使われています`, true);
      return;
    }
    if (resource) next.bindings[alias] = destination;
    else next.links[alias] = destination;
    const all = { ...drafts, [text(source.id)]: next };
    if (!resource && form.get("reciprocal") === "on") {
      const reverseAlias = `${name(source)
        .replace(/[^a-z0-9]+/gi, "_")
        .toUpperCase()}_URL`;
      const current = all[text(target.id)] ?? {
        bindings: record(target.bindings) as Record<string, string>,
        links: record(target.links) as Record<string, string>,
        rpcBindings: record(target.rpcBindings),
      };
      if (current.links[reverseAlias] && current.links[reverseAlias] !== name(source)) {
        toast(`${reverseAlias} は別の接続に使われています`, true);
        return;
      }
      all[text(target.id)] = { ...current, links: { ...current.links, [reverseAlias]: name(source) } };
    }
    onDrafts(all);
    close();
    toast("Bindingを下書きに追加しました");
  };
  return (
    <>
      <p className="kicker">OPTIONAL BINDING</p>
      <h2>{name(source)} に接続先を渡す</h2>
      <p>
        {resource
          ? "アプリが読む環境変数名を決めます。接続URLとパスワードは画面やGitには保存されません。"
          : "サービスは同じプライベートネットワークにいます。この操作で接続URLを環境変数として渡します。"}
      </p>
      <form onSubmit={submit}>
        <label>
          環境変数名
          <input name="alias" defaultValue={suggested} pattern="[A-Z][A-Z0-9_]{0,62}" required autoFocus />
        </label>
        {!resource && (
          <label className="check">
            <input name="reciprocal" type="checkbox" />
            双方にBindingを追加 <span>両方のアプリにURLを渡します</span>
          </label>
        )}
        <button className="button primary">下書きに追加</button>
      </form>
    </>
  );
}

export function Dashboard({ onLogout, afterSetup, platformTab, navigatePlatform, requestedProject, navigateProject, children }: DashboardProps) {
  const [data, setData] = useState<DashboardRecord>({});
  const [loadedState, setLoadedState] = useState(false);
  const [environmentId, setEnvironmentId] = useState<string | null>(null);
  const [selected, setSelected] = useState<DashboardRecord | null>(null);
  const [pendingNativeServiceId, setPendingNativeServiceId] = useState<string | null>(null);
  const [editingService, setEditingService] = useState<DashboardRecord | undefined>();
  const [serviceSource, setServiceSource] = useState<"git" | "image">("image");
  const [connectFrom, setConnectFrom] = useState<DashboardRecord | null>(null);
  const [bindingTarget, setBindingTarget] = useState<DashboardRecord | null>(null);
  const [inspectorTab, setInspectorTab] = useState<"overview" | "network" | "rpc" | "git">("overview");
  const [rpcEdge, setRpcEdge] = useState<{ sourceId: string; alias: string } | null>(null);
  const [drafts, setDrafts] = useState<Record<string, DashboardDraft>>({});
  const [modal, setModal] = useState<ModalName>(null);
  const [activityOpen, setActivityOpen] = useActivityOpen();
  const [mobileMenu, setMobileMenu] = useState(false);
  const [importRequest, setImportRequest] = useState<{
    environmentId: string;
    protected: boolean;
    usedNames: string[];
    requestId: number;
  } | null>(null);
  const [connectionRequest, setConnectionRequest] = useState<{
    serviceId: string;
    repositoryUrl?: string;
    requestId: number;
  } | null>(null);
  const [newResourceType, setNewResourceType] = useState<"postgresql" | "mysql" | "mariadb" | "valkey">("postgresql");
  const [notice, setNotice] = useState<{ message: string; error?: boolean } | null>(
    afterSetup
      ? {
        message: afterSetup.adminDomain
          ? `管理者を登録しました。${afterSetup.adminDomain} のDNSをこのサーバーへ向けて、証明書の発行状況を確認してください。`
          : "管理者を登録しました",
      }
      : null,
  );
  const [syncError, setSyncError] = useState("");
  const [variableScope, setVariableScope] = useState<"project" | "environment">("environment");
  const stateRefresh = useRef(new StateRefreshCoordinator());
  const toast = useCallback((message: string, error = false) => setNotice({ message, error }), []);
  const copyPreviewUrl = useCallback(async (url: string) => {
    if (!navigator.clipboard?.writeText) {
      toast("このブラウザではPreview URLをコピーできません", true);
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      toast("Preview URLをコピーしました");
    } catch {
      toast("Preview URLをコピーできませんでした", true);
    }
  }, [toast]);
  const refresh = useCallback(async (kind: StateRefreshKind = "manual") => {
    const coordinator = stateRefresh.current;
    const token = coordinator.begin(kind);
    if (!token) return;
    try {
      const next = record(await api("/state"));
      if (coordinator.canCommit(token)) {
        setData(next);
        setLoadedState(true);
        setSyncError("");
      }
    } catch (error) {
      if (coordinator.canCommit(token))
        setSyncError(error instanceof Error ? error.message : "Controlとの同期に失敗しました");
    } finally {
      coordinator.finish(token);
    }
  }, []);
  useEffect(() => {
    const coordinator = new StateRefreshCoordinator();
    stateRefresh.current = coordinator;
    void refresh();
    const interval = window.setInterval(() => void refresh("poll"), 4000);
    return () => {
      window.clearInterval(interval);
      coordinator.dispose();
    };
  }, [refresh]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 3600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const projects = list<DashboardRecord>(data.projects);
  const project = requestedProject ? find(projects, requestedProject) : projects[0] ?? null;
  const environments = useMemo(
    () =>
      list<DashboardRecord>(data.environments).filter(
        (item) => item.projectId === project?.id && !item.closedAt,
      ),
    [data.environments, project?.id],
  );
  const environment =
    find(environments, environmentId) ??
    environments.find((item) => item.name === "production") ??
    environments[0] ??
    null;
  const services = useMemo(
    () => list<DashboardRecord>(data.services).filter((item) => item.environmentId === environment?.id),
    [data.services, environment?.id],
  );
  const resources = useMemo(
    () => list<DashboardRecord>(data.resources).filter((item) => item.environmentId === environment?.id),
    [data.resources, environment?.id],
  );
  const projectResources = useMemo(() => {
    const projectEnvironmentIds = new Set(list<DashboardRecord>(data.environments)
      .filter((item) => item.projectId === project?.id)
      .map((item) => text(item.id)));
    return list<DashboardRecord>(data.resources).filter((item) => projectEnvironmentIds.has(text(item.environmentId)));
  }, [data.environments, data.resources, project?.id]);
  const previewDatabaseBranches = useMemo(
    () => list<DashboardRecord>(data.previewDatabaseBranches).filter((item) => item.previewEnvironmentId === environment?.id),
    [data.previewDatabaseBranches, environment?.id],
  );
  const canvasServices = useMemo(() => services.map(canvasItem), [services]);
  const availablePreviewUrls = useMemo(
    () => environment?.preview ? previewUrls(services, data.localHttpsPort) : [],
    [data.localHttpsPort, environment?.preview, services],
  );
  const canvasResources = useMemo(() => resources.map(canvasItem), [resources]);
  const changes = list<DashboardRecord>(data.changes);
  const selectItem = useCallback((item: DashboardRecord) => {
    setInspectorTab("overview");
    setSelected(item);
  }, []);
  const activity = useAlertCenter({
    data,
    services,
    resources,
    environmentId: environment?.id ? text(environment.id) : null,
    syncError,
    onSelect: selectItem,
  });
  useEffect(() => {
    if (environment?.id !== environmentId) setEnvironmentId(environment?.id ? text(environment.id) : null);
  }, [environment?.id, environmentId]);
  useEffect(() => {
    setSelected(null);
    setConnectFrom(null);
    setRpcEdge(null);
    setImportRequest(null);
    setConnectionRequest(null);
  }, [environmentId]);
  useEffect(() => {
    if (!pendingNativeServiceId) return;
    const service = services.find((item) => text(item.id) === pendingNativeServiceId);
    if (!service) return;
    setInspectorTab("overview");
    setSelected(service);
    setPendingNativeServiceId(null);
  }, [pendingNativeServiceId, services]);
  useEffect(() => {
    if (!selected?.id) return;
    const current = [...services, ...resources].find((item) => item.id === selected.id) ?? null;
    if (!current) setSelected(null);
    else if (current !== selected) setSelected(current);
  }, [resources, selected, services]);
  useEffect(() => {
    document.body.classList.toggle("has-activity-panel", activityOpen);
    return () => document.body.classList.remove("has-activity-panel");
  }, [activityOpen]);
  const clearBindingSelection = () => {
    setConnectFrom(null);
    setBindingTarget(null);
  };
  const closeModal = () => {
    setModal(null);
    clearBindingSelection();
  };
  const create = () => {
    setEditingService(undefined);
    setModal(project ? (environment ? "create" : "environment") : "project");
  };
  const openManualGit = () => {
    setEditingService(undefined);
    setServiceSource("git");
    setModal("service");
  };
  useEffect(() => {
    if (requestedProject && !project) return;
    const keydown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        create();
        return;
      }
      if (event.key !== "Escape") return;
      if (activity.open) {
        activity.closeAlerts(true);
        return;
      }
      if (modal) {
        closeModal();
        return;
      }
      if (connectFrom) {
        clearBindingSelection();
        setSelected(null);
        toast("Bindingの選択を取り消しました");
      }
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [activity, closeModal, connectFrom, create, modal, project, requestedProject, toast]);
  const choose = (id: string | null) => {
    const item = [...services, ...resources].find((candidate) => candidate.id === id) ?? null;
    if (connectFrom && item && item.id !== connectFrom.id) {
      setBindingTarget(item);
      setModal("binding");
      return;
    }
    setRpcEdge(null);
    setInspectorTab("overview");
    setSelected(item);
  };
  const openBinding = (sourceId: string, targetId: string) => {
    const source = services.find((item) => item.id === sourceId);
    const target = [...services, ...resources].find((item) => item.id === targetId);
    if (!source || !target) return;
    setConnectFrom(source);
    setBindingTarget(target);
    setModal("binding");
  };
  const setDraft = (id: string, value: DashboardDraft | null) =>
    setDrafts((current) => {
      const next = { ...current };
      if (value) next[id] = value;
      else delete next[id];
      return next;
    });

  if (requestedProject && !project) {
    return (
      <main className="projects-shell projects-main">
        <div className="projects-empty">
          {!loadedState && !syncError ? <p role="status">プロジェクトを読み込み中…</p> : (
            <>
              <h1>{!loadedState ? "プロジェクトを読み込めませんでした" : "プロジェクトを開けません"}</h1>
              <p>{!loadedState ? "接続を確認して、もう一度試してください。" : "存在しないか、アクセスできないプロジェクトです。"}</p>
              {!loadedState ? <button className="button" type="button" onClick={() => void refresh()}>再試行</button> : null}
            </>
          )}
          <p><Link to="/">プロジェクト一覧へ戻る</Link></p>
        </div>
      </main>
    );
  }

  return (
    <section id="dashboard-view" className={`dashboard${activity.notice ? " has-notice" : ""}`}>
      {activity.banner}
      <aside className="app-rail" aria-label="Knotplane navigation">
        <Link className="rail-brand" to="/" aria-label="Knotplane home">
          <Brand />
        </Link>
        <div className="rail-actions">
          <button
            type="button"
            className="rail-action active"
            title="Canvas"
            aria-label="Canvas"
            onClick={() => navigatePlatform(null)}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="5" cy="5" r="1.5" />
              <circle cx="15" cy="5" r="1.5" />
              <circle cx="5" cy="15" r="1.5" />
              <circle cx="15" cy="15" r="1.5" />
              <path d="M7.5 5h5M5 7.5v5m10-5v5M7.5 15h5" />
            </svg>
          </button>
          <button
            type="button"
            className="rail-action"
            title="Private network"
            aria-label="Private network"
            onClick={() => setModal("network")}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="4" cy="10" r="2" />
              <circle cx="16" cy="5" r="2" />
              <circle cx="16" cy="15" r="2" />
              <path d="m5.8 9 8.4-3.1M5.8 11l8.4 3.1" />
            </svg>
          </button>
          <button
            type="button"
            className="rail-action"
            title="運用"
            aria-label="運用"
            onClick={() => navigatePlatform("overview")}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <rect x="4" y="3.5" width="12" height="13" rx="2" />
              <path d="M7 7.5h6M7 10h6M7 12.5h3.5" />
            </svg>
          </button>
        </div>
        <button
          type="button"
          className="rail-action rail-activity"
          title="Activity"
          aria-label="Activity"
          onClick={() => setActivityOpen(!activityOpen)}
        >
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="M4 10h2.4l1.7-4.2 3.1 8.4 1.7-4.2H16" />
            <circle cx="10" cy="10" r="7" />
          </svg>
        </button>
      </aside>
      <main className="workspace">
        <header className="workspace-head">
          <div className="workspace-identity">
            <Link className="rail-brand" to="/" aria-label="Knotplane home">
              <Brand />
            </Link>
            <div className="project-picker">
              <select
                aria-label="プロジェクト"
                value={project?.id ? text(project.id) : ""}
                onChange={(event) => {
                  navigateProject(event.target.value);
                  setEnvironmentId(null);
                }}
                disabled={!projects.length}
              >
                {projects.map((item) => (
                  <option key={text(item.id)} value={text(item.id)}>
                    {name(item)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="icon-button"
                title="プロジェクトを追加"
                aria-label="プロジェクトを追加"
                onClick={() => setModal("project")}
              >
                +
              </button>
            </div>
            <span className="header-divider" />
            <nav className="environment-tabs" aria-label="環境">
              {environments.map((item) => (
                <span className="environment-tab-group" key={text(item.id)}>
                  <button
                    type="button"
                    className={`environment-tab ${item.id === environment?.id ? "active" : ""}`}
                    onClick={() => setEnvironmentId(text(item.id))}
                  >
                    {Boolean(item.preview) ? "↗ " : ""}
                    {name(item)}
                  </button>
                  {Boolean(item.preview) && (
                    <button
                      type="button"
                      className="environment-preview-close"
                      aria-label={`${name(item)}を閉じる`}
                      title="Previewを閉じる"
                      onClick={() =>
                        void api(`/previews/${text(item.id)}/close`, { method: "POST", body: {} })
                          .then(async () => {
                            await refresh();
                            if (item.id === environment?.id) setEnvironmentId(null);
                            toast("Previewを閉じました");
                          })
                          .catch((error: unknown) =>
                            toast(
                              error instanceof Error ? error.message : "Previewを閉じられませんでした",
                              true,
                            ),
                          )
                      }
                    >
                      ×
                    </button>
                  )}
                </span>
              ))}
              <button
                type="button"
                className="environment-tab add"
                title="環境を追加"
                onClick={() => setModal("environment")}
              >
                +
              </button>
            </nav>
          </div>
          <div className="head-actions">
            {activity.desktopControl}
            <button
              type="button"
              className="quiet"
              data-testid="shared-variables-button"
              onClick={() => {
                setVariableScope("environment");
                setModal("variables");
              }}
              disabled={!environment}
            >
              Vars
            </button>
            <button
              type="button"
              className="quiet"
              data-testid="sync-environment-button"
              onClick={() => setModal("sync")}
              disabled={!environment}
            >
              Sync
            </button>
            <button type="button" className="quiet" data-p-open onClick={() => navigatePlatform("overview")}>
              運用
            </button>
            <button
              type="button"
              className="quiet"
              onClick={() => setModal("preview")}
              disabled={!environment}
            >
              Preview
            </button>
            <button
              type="button"
              className="quiet"
              onClick={() => setModal("preview-database")}
              disabled={!project}
            >
              Preview DB
            </button>
            <button id="new-service-button" type="button" className="button primary" onClick={create}>
              ＋ 作成 <kbd>⌘K</kbd>
            </button>
          </div>
          <div className="workspace-account">
            <ActivityReopenButton open={activityOpen} onOpen={() => setActivityOpen(true)} />
            <span className={`connection ${data.agentOnline === false ? "offline" : ""}`}>
              {data.agentOnline === false ? "Agent offline" : "Agent online"}
            </span>
            <Account
              projectId={project?.id ? text(project.id) : null}
              environmentId={environment?.id ? text(environment.id) : null}
              afterSetup={Boolean(afterSetup)}
              onRefresh={refresh}
              onManualGit={openManualGit}
              openImportRequest={importRequest}
              openConnectionRequest={connectionRequest}
              onGitHubClose={() => {
                setImportRequest(null);
                setConnectionRequest(null);
              }}
              toast={toast}
            />
            <button id="logout-button" type="button" className="quiet" onClick={onLogout}>
              ログアウト
            </button>
          </div>
          <button
            id="mobile-menu"
            type="button"
            className="mobile-menu"
            aria-label="メニュー"
            onClick={() => setMobileMenu(!mobileMenu)}
          >
            •••
          </button>
          {activity.mobileControl}
        </header>
        {mobileMenu && (
          <nav className="mobile-menu-popover" aria-label="モバイルメニュー">
            <button
              type="button"
              data-mobile-action="alerts"
              onClick={() => {
                activity.openAlerts();
                setMobileMenu(false);
              }}
            >
              通知
            </button>
            <button
              type="button"
              data-mobile-action="network"
              onClick={() => {
                setModal("network");
                setMobileMenu(false);
              }}
            >
              内部ネットワーク
            </button>
            <button
              type="button"
              data-mobile-action="variables"
              onClick={() => {
                setVariableScope("environment");
                setModal("variables");
                setMobileMenu(false);
              }}
            >
              環境変数
            </button>
            <button
              type="button"
              data-mobile-action="sync"
              onClick={() => {
                setModal("sync");
                setMobileMenu(false);
              }}
            >
              Sync
            </button>
            <button
              type="button"
              data-mobile-action="platform"
              onClick={() => {
                navigatePlatform("overview");
                setMobileMenu(false);
              }}
            >
              運用
            </button>
            <button
              type="button"
              data-mobile-action="preview"
              onClick={() => {
                setModal("preview");
                setMobileMenu(false);
              }}
            >
              Previewを作成
            </button>
            <button
              type="button"
              data-mobile-action="github"
              onClick={() => {
                document.getElementById("github-app-open")?.click();
                setMobileMenu(false);
              }}
            >
              GitHub App
            </button>
            <button
              type="button"
              data-mobile-action="passkeys"
              onClick={() => {
                document.getElementById("passkey-open")?.click();
                setMobileMenu(false);
              }}
            >
              パスキーの管理
            </button>
            <button
              type="button"
              data-mobile-action="host-update"
              onClick={() => {
                document.getElementById("host-update-open")?.click();
                setMobileMenu(false);
              }}
            >
              本体の更新
            </button>
            <button
              type="button"
              data-mobile-action="logout"
              onClick={() => {
                setMobileMenu(false);
                onLogout();
              }}
            >
              ログアウト
            </button>
          </nav>
        )}
        <section className="environment-strip">
          <div>
            <strong id="environment-title">{environment ? name(environment) : "環境を作成"}</strong>
            <span id="environment-note">
              {environment
                ? [
                    protectedEnvironment(environment) ? "保護された環境" : "プライベートネットワーク",
                    environment.preview ? "Preview" : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : ""}
            </span>
          </div>
        </section>
        {Boolean(environment?.preview) && (
          <section className="environment-strip" aria-label="Preview URL">
            <div>
              <strong>Preview URL</strong>
              {availablePreviewUrls.length ? <span id="environment-note">{availablePreviewUrls.map((preview) => <span key={preview.url}>{preview.serviceName} · {preview.localOnly ? <><a href={preview.url} target="_blank" rel="noreferrer">{preview.url}</a> <small>このKnotplaneホストから開けます</small></> : <><a href={preview.url} target="_blank" rel="noreferrer">{preview.url}</a> <small>外部共有できます</small></>} <button type="button" className="quiet" onClick={() => void copyPreviewUrl(preview.url)}>コピー</button></span>)}</span> : <span id="environment-note">公開URLはまだ構成されていません。localhostのPreview URLはサービスが起動すると表示されます。</span>}
            </div>
          </section>
        )}
        {Boolean(environment?.preview) && previewDatabaseBranches.length > 0 && (
          <section className="environment-strip" aria-label="Preview database status">
            <div>
              <strong>Preview database</strong>
              <span id="environment-note">
                {previewDatabaseBranches.map((branch) => {
                  const state = text(branch.state);
                  const label = state === "ready" ? "検証データを準備済み" : state === "failed" ? "復元に失敗" : state === "closed" ? "閉鎖済み" : "検証データを準備中";
                  return `${label}${text(branch.error) ? ` · ${text(branch.error)}` : ""}`;
                }).join(" / ")}
              </span>
            </div>
          </section>
        )}
        {platformTab ? (
          <Platform
            projectId={project?.id ? text(project.id) : null}
            environmentId={environment?.id ? text(environment.id) : null}
            tab={platformTab}
            onTab={navigatePlatform}
            onRefresh={refresh}
            toast={toast}
            onOpenNativeService={(serviceId, targetEnvironmentId) => {
              const service = list<DashboardRecord>(data.services).find((item) => text(item.id) === serviceId);
              if (!service) {
                toast("関連するネイティブサービスを現在の権限では開けません", true);
                return;
              }
              setEnvironmentId(targetEnvironmentId);
              setPendingNativeServiceId(serviceId);
              navigatePlatform(null);
            }}
          />
        ) : (
          (children ?? (
            <section className="canvas-wrap">
              {services.length || resources.length ? (
                <Canvas
                  environmentId={environment?.id ? text(environment.id) : null}
                  services={canvasServices}
                  resources={canvasResources}
                  selectedId={selected?.id ? text(selected.id) : null}
                  connectFromId={connectFrom?.id ? text(connectFrom.id) : null}
                  draftedIds={Object.keys(drafts)}
                  sourceEnvironmentId={text(environment?.sourceEnvironmentId) || null}
                  onSelect={choose}
                  onConnect={openBinding}
                  onCreate={create}
                  onEdge={(source, target, edge) => {
                    if (edge.type === "rpc") {
                      setInspectorTab("rpc");
                      setRpcEdge({ sourceId: source, alias: edge.alias });
                      setSelected(services.find((item) => item.id === source) ?? null);
                    } else openBinding(source, target);
                  }}
                  onError={(message) => toast(message, true)}
                />
              ) : (
                <div className="canvas-empty">
                  <p className="kicker">EMPTY PROJECT</p>
                  <h2>最初のサービスを置こう</h2>
                  <p>同じ環境のサービスは、すべて名前で到達できます。線はBindingsを渡した記録です。</p>
                  <button className="button primary" type="button" onClick={create}>
                    ＋ 作成
                  </button>
                </div>
              )}
            </section>
          ))
        )}
        <Changes
          changes={changes}
          services={services}
          resources={resources}
          environment={environment}
          drafts={drafts}
          setDrafts={setDrafts}
          refresh={refresh}
          toast={toast}
        />
      </main>
      <ActivityPanel
        data={data}
        services={services}
        resources={resources}
        environmentId={environment?.id ? text(environment.id) : null}
        open={activityOpen}
        setOpen={setActivityOpen}
        onSelect={selectItem}
      />
      <Inspector
        item={selected}
        services={services}
        resources={resources}
        environment={environment}
        data={data}
        drafts={drafts}
        api={api}
        refresh={refresh}
        toast={toast}
        onClose={() => setSelected(null)}
        onConnect={(service) => {
          setConnectFrom(service);
          setBindingTarget(null);
        }}
        onOpenService={(service) => {
          setEditingService(service ?? undefined);
          setServiceSource("image");
          setModal("service");
        }}
        onOpenResource={() => {
          setNewResourceType("postgresql");
          setModal("resource");
        }}
        onOpenGit={(service) => {
          const git = record(service.git);
          setImportRequest(null);
          setConnectionRequest({
            serviceId: text(service.id),
            repositoryUrl: text(git.url) || text(git.repositoryUrl) || undefined,
            requestId: Date.now(),
          });
        }}
        onSelectEnvironment={setEnvironmentId}
        onDraftChange={setDraft}
        initialTab={inspectorTab}
        initialRpcAlias={rpcEdge?.sourceId === selected?.id ? (rpcEdge?.alias ?? null) : null}
      />
      {activity.popover}
      {modal && (
        <Modal
          close={closeModal}
          title={{
            project: "プロジェクトを作成",
            environment: "環境を作成",
            resource: "リソースを追加",
            service: "サービスを追加",
            git: "Git連携",
            binding: "接続を追加",
            create: "新しい項目を作成",
            preview: "Previewを作成",
            "preview-database": "Preview用DBテンプレート",
            network: "ネットワーク設定",
            variables: "変数を設定",
            sync: "同期を設定",
            compose: "Docker Composeを取り込む",
          }[modal]}
        >
          {modal === "project" && (
            <SimpleForm
              title="プロジェクトを作成"
              kicker="NEW PROJECT"
              submitLabel="プロジェクトを作成"
              submit={async (form) => {
                const created = record(
                  await api("/projects", { method: "POST", body: { name: form.get("name") } }),
                );
                closeModal();
                await refresh();
                navigateProject(text(created.id));
                setEnvironmentId(null);
                toast("プロジェクトを作成しました");
              }}
            >
              {
                <label>
                  名前
                  <input name="name" required maxLength={80} autoFocus />
                </label>
              }
            </SimpleForm>
          )}
          {modal === "environment" && project && (
            <SimpleForm
              title="環境を作成"
              kicker="NEW ENVIRONMENT"
              submitLabel="環境を作成"
              submit={async (form) => {
                const created = record(
                  await api("/environments", {
                    method: "POST",
                    body: {
                      projectId: project.id,
                      name: form.get("name"),
                      protected: form.get("protected") === "on",
                    },
                  }),
                );
                closeModal();
                await refresh();
                setEnvironmentId(text(created.id));
                toast("環境を作成しました");
              }}
            >
              {
                <>
                  <label>
                    名前
                    <input name="name" defaultValue="production" required autoFocus />
                  </label>
                  <label className="check">
                    <input name="protected" type="checkbox" />
                    変更に承認を必要にする
                  </label>
                </>
              }
            </SimpleForm>
          )}
          {modal === "resource" && environment && (
            <SimpleForm
              title="リソースを追加"
              kicker="NEW RESOURCE"
              submitLabel="リソースを追加"
              submit={async (form) => {
                if (protectedEnvironment(environment)) {
                  await api("/changes", {
                    method: "POST",
                    body: {
                      environmentId: environment.id,
                      resources: [{
                        name: form.get("name"),
                        type: form.get("type"),
                        ...(form.get("type") === "postgresql" && form.get("pool") === "on" ? { pool: "pgbouncer" } : {}),
                      }],
                    },
                  });
                } else {
                  await api("/resources", {
                    method: "POST",
                    body: {
                      environmentId: environment.id,
                      name: form.get("name"),
                      type: form.get("type"),
                      ...(form.get("type") === "postgresql" && form.get("pool") === "on" ? { pool: "pgbouncer" } : {}),
                    },
                  });
                }
                closeModal();
                await refresh();
                toast(
                  protectedEnvironment(environment)
                    ? "リソースの変更をステージしました"
                    : "リソースを追加しました",
                );
              }}
            >
              {
                <>
                  <label>
                    名前
                    <input name="name" pattern="[a-z][a-z0-9-]{0,62}" required autoFocus />
                  </label>
                  <label>
                    種類
                    <select
                      name="type"
                      value={newResourceType}
                      onChange={(event) => setNewResourceType(event.target.value as "postgresql" | "mysql" | "mariadb" | "valkey")}
                    >
                      <option value="postgresql">PostgreSQL</option>
                      <option value="mysql">MySQL</option>
                      <option value="mariadb">MariaDB</option>
                      <option value="valkey">Redis互換（Valkey）</option>
                    </select>
                  </label>
                  {newResourceType === "postgresql" ? (
                    <label className="check">
                      <input name="pool" type="checkbox" />
                      PgBouncerを経由して接続プールを使う
                    </label>
                  ) : null}
                </>
              }
            </SimpleForm>
          )}
          {modal === "service" && environment && (
            <ServiceModal
              environment={environment}
              resources={resources}
              service={editingService}
              draft={editingService?.id ? drafts[text(editingService.id)] : undefined}
              initialSource={serviceSource}
              open
              close={closeModal}
              onRefresh={refresh}
              onToast={toast}
            />
          )}
          {modal === "create" && (
            <>
              <p className="kicker">CREATE</p>
              <h2>何を置きますか</h2>
              <div className="create-menu">
                <button
                  type="button"
                  data-create="git"
                  onClick={() => {
                    if (environment) setConnectionRequest(null);
                    if (environment)
                      setImportRequest({
                        environmentId: text(environment.id),
                        protected: protectedEnvironment(environment),
                        usedNames: services.map(name),
                        requestId: Date.now(),
                      });
                    closeModal();
                  }}
                >
                  <span>GitHub repository</span>
                  <small>pushでデプロイ</small>
                </button>
                <button type="button" data-create="compose" onClick={() => setModal("compose")}>
                  <span>Docker Compose</span>
                  <small>構成を確認して取り込む</small>
                </button>
                <button
                  type="button"
                  data-create="image"
                  onClick={() => {
                    setEditingService(undefined);
                    setServiceSource("image");
                    setModal("service");
                  }}
                >
                  <span>Docker image</span>
                  <small>イメージから実行</small>
                </button>
                <button
                  type="button"
                  data-create="postgresql"
                  onClick={() => {
                    setNewResourceType("postgresql");
                    setModal("resource");
                  }}
                >
                  <span>PostgreSQL</span>
                  <small>永続データベース</small>
                </button>
                <button
                  type="button"
                  data-create="valkey"
                  onClick={() => {
                    setNewResourceType("valkey");
                    setModal("resource");
                  }}
                >
                  <span>Redis互換（Valkey）</span>
                  <small>キャッシュとキュー</small>
                </button>
                <button
                  type="button"
                  data-create="mysql"
                  onClick={() => {
                    setNewResourceType("mysql");
                    setModal("resource");
                  }}
                >
                  <span>MySQL</span>
                  <small>永続リレーショナルDB</small>
                </button>
                <button
                  type="button"
                  data-create="mariadb"
                  onClick={() => {
                    setNewResourceType("mariadb");
                    setModal("resource");
                  }}
                >
                  <span>MariaDB</span>
                  <small>永続リレーショナルDB</small>
                </button>
              </div>
            </>
          )}
          {modal === "git" && selected && (
            <GitModal service={selected} close={closeModal} refresh={refresh} toast={toast} />
          )}
          {modal === "compose" && (
            <ComposeImportForm close={closeModal} refresh={refresh} select={(nextProjectId, nextEnvironmentId) => { navigateProject(nextProjectId); setEnvironmentId(nextEnvironmentId); }} toast={toast} />
          )}
          {modal === "binding" && connectFrom && bindingTarget && (
            <BindingForm
              source={connectFrom}
              target={bindingTarget}
              services={services}
              resources={resources}
              drafts={drafts}
              onDrafts={setDrafts}
              close={closeModal}
              toast={toast}
            />
          )}
          {modal === "preview" && environment && (
            <SimpleForm
              title="Previewを作成"
              kicker="PREVIEW ENVIRONMENT"
              submitLabel="Previewを作成"
              submit={async (form) => {
                const result = record(
                  await api("/previews", {
                    method: "POST",
                    body: {
                      sourceEnvironmentId: environment.id,
                      name: form.get("name"),
                      ttlHours: Number(form.get("ttlHours")),
                    },
                  }),
                );
                closeModal();
                await refresh();
                setEnvironmentId(text(record(result.environment).id));
              }}
            >
              {
                <>
                  <label>
                    名前
                    <input name="name" defaultValue={`preview-${Date.now().toString().slice(-5)}`} required />
                  </label>
                  <label>
                    有効時間
                    <select name="ttlHours">
                      <option value="24">24時間</option>
                      <option value="72">3日間</option>
                      <option value="168">7日間</option>
                    </select>
                  </label>
                </>
              }
            </SimpleForm>
          )}
          {modal === "preview-database" && project && (
            <SimpleForm
              title="Preview用DBテンプレート"
              kicker="SANITIZED POSTGRESQL"
              submitLabel="テンプレートを保存"
              submit={async (form) => {
                await api("/preview-databases/templates", {
                  method: "POST",
                  body: {
                    sourceResourceId: form.get("sourceResourceId"),
                    templateResourceId: form.get("templateResourceId"),
                    sanitized: form.get("sanitized") === "on",
                  },
                });
                closeModal();
                toast("Previewで使う検証データベースを保存しました");
              }}
            >
              <>
                <p>Previewには、ここで選んだ検証データベースだけをコピーします。</p>
                <label>
                  元になるアプリDB
                  <select name="sourceResourceId" required defaultValue="">
                    <option value="" disabled>選択してください</option>
                    {projectResources.filter((item) => item.type === "postgresql" && !Boolean(find(list<DashboardRecord>(data.environments), text(item.environmentId))?.preview)).map((item) => (
                      <option key={text(item.id)} value={text(item.id)}>{name(item)}</option>
                    ))}
                  </select>
                </label>
                <label>
                  検証用テンプレートDB
                  <select name="templateResourceId" required defaultValue="">
                    <option value="" disabled>選択してください</option>
                    {projectResources.filter((item) => {
                      const itemEnvironment = find(list<DashboardRecord>(data.environments), text(item.environmentId));
                      return item.type === "postgresql" && !Boolean(itemEnvironment?.preview) && !protectedEnvironment(itemEnvironment);
                    }).map((item) => (
                      <option key={text(item.id)} value={text(item.id)}>{name(item)}</option>
                    ))}
                  </select>
                </label>
                <label>
                  <input name="sanitized" type="checkbox" required />
                  本番データや個人情報を含まない検証用データです
                </label>
              </>
            </SimpleForm>
          )}
          {modal === "variables" && project && environment && (
            <VariablesForm
              initialScope={variableScope}
              project={project}
              environment={environment}
              toast={toast}
              close={closeModal}
            />
          )}
          {modal === "sync" && environment && (
            <SyncForm
              environment={environment}
              environments={environments}
              services={list<DashboardRecord>(data.services)}
              resources={list<DashboardRecord>(data.resources)}
              refresh={refresh}
              toast={toast}
              close={closeModal}
            />
          )}
          {modal === "network" && (
            <>
              <p className="kicker">PRIVATE NETWORK</p>
              <h2>{name(environment)}</h2>
              <p>同じ環境のサービスは、サービス名で到達できます。</p>
              {services.map((service) => (
                <p key={text(service.id)}>
                  <strong>{name(service)}</strong>{" "}
                  <code>
                    {name(service)}.knotplane.internal{text(service.port) ? `:${service.port}` : ""}
                  </code>
                </p>
              ))}
              <section className="network-cloudflare-setup" aria-label="Cloudflare Tunnelの設定">
                <CloudflareNetworkPanel toast={toast} />
              </section>
            </>
          )}
        </Modal>
      )}
      <Toast value={notice} />
    </section>
  );
}
