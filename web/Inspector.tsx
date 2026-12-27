import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { ApiError, api } from "./api";
import { Dialog } from "./Dialog";
import { resourceBindingNames, validateGitWatchPaths } from "./inspector/logic";
import type { DashboardRecord, InspectorProps as DashboardInspectorProps } from "./dashboard-types";
import type {
  Backup,
  DashboardState,
  Environment,
  GitSource,
  Json,
  Resource,
  RpcBinding,
  RpcConfig,
  Service,
  ServiceExposure,
  ServiceDraft,
  ServiceVolume,
} from "./inspector/types";

export type {
  Backup,
  DashboardState,
  Environment,
  Resource,
  RpcBinding,
  RpcConfig,
  Service,
  ServiceDraft,
} from "./inspector/types";

type Toast = (message: string, error?: boolean) => void;

interface RichInspectorProps {
  data: DashboardState;
  environment: Environment | null;
  selected: Service | Resource | null;
  drafts: Record<string, ServiceDraft>;
  onDraftsChange: (drafts: Record<string, ServiceDraft>) => void;
  onClose: () => void;
  onRefresh: () => Promise<void> | void;
  onSelectEnvironment?: (environmentId: string) => void;
  onToast: Toast;
  onConnectMode?: (service: Service | null) => void;
  onOpenGitHubApp?: (service: Service) => void;
  onOpenService?: (service: Service) => void;
  initialTab?: "overview" | "network" | "rpc" | "git";
  initialRpcAlias?: string | null;
}

export interface ServiceEditorProps {
  environment: Environment | null;
  service?: Service;
  resources: Resource[];
  draft?: ServiceDraft;
  initialSource?: "git" | "image";
  open: boolean;
  onClose: () => void;
  onRefresh: () => Promise<void> | void;
  onToast: Toast;
  embedded?: boolean;
}

interface ModalProps {
  title: string;
  children: ReactNode;
  onClose: () => void;
}

function Modal({ title, children, onClose }: ModalProps) {
  return (
    <Dialog
      title={title}
      onClose={onClose}
      className="modal"
      backdropClassName="modal-backdrop"
      backdropId="modal-backdrop"
      id="modal"
      closeClassName="quiet modal-close"
      contentId="modal-content"
      contentClassName="modal-content"
    >
      {children}
    </Dialog>
  );
}

function message(error: unknown, fallback = "操作を完了できませんでした") {
  return error instanceof Error && error.message ? error.message : fallback;
}

type ExposureChoice = "private" | "traefik" | "cloudflare" | "direct";

function exposureChoice(exposure: ServiceExposure | undefined, domains: string[] | undefined): ExposureChoice {
  if (exposure?.kind === "cloudflare" || exposure?.kind === "direct" || exposure?.kind === "traefik")
    return exposure.kind;
  return domains?.length ? "traefik" : "private";
}

function directExposure(values: FormData, current: ServiceExposure | undefined) {
  const hostPort = Number(String(values.get("hostPort") ?? "").trim());
  if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65_535)
    throw new Error("公開するホストポートは1〜65535で入力してください。");
  const bindAddress = String(values.get("bindAddress") ?? "").trim();
  if (!isIPv4Address(bindAddress)) throw new Error("バインド先は有効なIPv4アドレスで入力してください。");
  return {
    kind: "direct" as const,
    hostPort,
    ...(bindAddress !== "127.0.0.1" || current?.kind === "direct" && current.bindAddress ? { bindAddress } : {}),
  };
}

function isIPv4Address(value: string) {
  const octets = value.split(".");
  return octets.length === 4 && octets.every((octet) => /^(0|[1-9][0-9]{0,2})$/.test(octet) && Number(octet) <= 255);
}

function domainsFrom(values: FormData) {
  return String(values.get("domains") ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function validatedVolumes(volumes: ServiceVolume[]) {
  if (volumes.length > 16) throw new Error("Volumeは16個まで追加できます。");
  const names = new Set<string>();
  const paths = new Set<string>();
  return volumes.map((volume, index) => {
    const name = volume.name.trim();
    const mountPath = volume.mountPath.trim();
    if (!/^[a-z][a-z0-9-]{0,62}$/.test(name))
      throw new Error(`Volume ${index + 1} の名前は小文字の英数字とハイフンで入力してください。`);
    if (
      !mountPath.startsWith("/") ||
      mountPath === "/" ||
      mountPath.includes("//") ||
      mountPath.split("/").includes("..")
    )
      throw new Error(`Volume ${index + 1} のMount pathは / 以外の安全な絶対パスで入力してください。`);
    if (names.has(name)) throw new Error(`Volume名 ${name} が重複しています。`);
    if (paths.has(mountPath)) throw new Error(`Mount path ${mountPath} が重複しています。`);
    names.add(name);
    paths.add(mountPath);
    return { name, mountPath, ...(volume.readOnly ? { readOnly: true } : {}) };
  });
}

function protectedEnvironment(environment: Environment | null) {
  return Boolean(
    environment?.protected || environment?.name === "production" || environment?.name === "prod",
  );
}

function resourceLabel(type: string) {
  return type === "postgresql"
    ? "PostgreSQL"
    : type === "mysql"
      ? "MySQL"
      : type === "mariadb"
        ? "MariaDB"
        : type === "valkey"
          ? "Redis互換（Valkey）"
          : type;
}

function rpcCapable(service: Service) {
  return service.kind === "web" || service.kind === "bot";
}
function serviceStateLabel(service: Service) {
  return service.kind === "job" && service.state === "stopped" ? "完了" : service.state;
}
function versions(service: Service) {
  return Object.entries(service.rpc?.versions ?? {}).filter(
    ([, value]) => value && typeof value === "object",
  );
}
function methods(service: Service, version: string) {
  return Object.entries(service.rpc?.versions?.[version] ?? {});
}
function privateDnsName(value: string) {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
}

function draftFor(service: Service, drafts: Record<string, ServiceDraft>): ServiceDraft {
  return (
    drafts[service.id] ?? {
      bindings: { ...(service.bindings ?? {}) },
      links: { ...(service.links ?? {}) },
      rpcBindings: { ...(service.rpcBindings ?? {}) },
    }
  );
}

function schemaChoice(value: Json | undefined) {
  if (["string", "number", "boolean", "null"].includes(String(value))) return String(value);
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as { array?: string }).array === "string"
  )
    return "stringArray";
  return "object";
}

function schemaFromChoice(choice: string): Json {
  if (choice === "object") return { object: {} };
  if (choice === "stringArray") return { array: "string" };
  return choice;
}

function logicalService(service: Service, data: DashboardState, draft: ServiceDraft) {
  const resourceNames = resourceBindingNames(draft.bindings, data.resources);
  return {
    name: service.name,
    kind: service.kind,
    ...(service.git ? { git: service.git } : { image: service.image }),
    ...(service.kind === "web" && service.port
      ? {
          port: service.port,
          domains: service.domains ?? [],
          ...(service.exposure ? { exposure: service.exposure } : {}),
        }
      : {}),
    bindings: resourceNames,
    links: draft.links,
    limits: service.limits ?? {},
    ...(service.rpc ? { rpc: service.rpc } : {}),
    ...(Object.keys(draft.rpcBindings).length ? { rpcBindings: draft.rpcBindings } : {}),
    ...(service.preDeploy ? { preDeploy: service.preDeploy } : {}),
    ...(service.command ? { command: service.command } : {}),
    ...(service.volumes ? { volumes: service.volumes } : {}),
  };
}

async function applyOrStage(environment: Environment, payload: unknown, endpoint: string, body: unknown) {
  if (protectedEnvironment(environment)) {
    await api("/changes", { method: "POST", body: payload });
    return true;
  }
  await api(endpoint, { method: "POST", body });
  return false;
}

function BackupPanel({
  resource,
  backups,
  projectId,
  environment,
  onRefresh,
  onToast,
  onSelectEnvironment,
}: {
  resource: Resource;
  backups: Backup[];
  projectId: string;
  environment: Environment;
  onRefresh: RichInspectorProps["onRefresh"];
  onToast: Toast;
  onSelectEnvironment?: (id: string) => void;
}) {
  const [restoring, setRestoring] = useState<Backup | null>(null);
  const [busy, setBusy] = useState(false);
  const rows = backups
    .filter((item) => item.resourceId === resource.id || item.targetResourceId === resource.id)
    .sort((a, b) => Number(b.completedAt ?? b.createdAt) - Number(a.completedAt ?? a.createdAt));
  const status = (item: Backup) =>
    item.status === "succeeded"
      ? "完了"
      : item.status === "failed"
        ? "失敗"
        : item.status === "running"
          ? "実行中"
          : "待機中";
  const create = async () => {
    setBusy(true);
    try {
      await api("/backups", { method: "POST", body: { resourceId: resource.id } });
      onToast("バックアップを開始しました");
      await onRefresh();
    } catch (error) {
      onToast(message(error), true);
    } finally {
      setBusy(false);
    }
  };
  const restore = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!restoring) return;
    const environmentName = String(new FormData(event.currentTarget).get("environmentName") ?? "").trim();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(environmentName)) {
      onToast("環境名は小文字の英数字とハイフンで入力してください", true);
      return;
    }
    setBusy(true);
    try {
      await api(`/backups/${restoring.id}/restore`, { method: "POST", body: { environmentName } });
      setRestoring(null);
      onToast("別環境への復元を開始しました");
      await onRefresh();
    } catch (error) {
      onToast(message(error), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="backup-panel">
      <div className="backup-heading">
        <div>
          <p className="kicker">RECOVERY</p>
          <h3>バックアップ</h3>
        </div>
        <button
          type="button"
          id="create-backup"
          className="tiny primary"
          disabled={busy}
          onClick={() => void create()}
        >
          今すぐ作成
        </button>
      </div>
      <p className="backup-note">
        このDBの内容を暗号化してローカル保存領域へ保管します。復元は新しい独立環境で実行し、現在のDBは変更しません。
      </p>
      <div className="backup-history">
        {rows.length ? (
          rows.slice(0, 6).map((item) => (
            <article key={item.id} className={`backup-row status-${item.status}`}>
              <div>
                <strong>
                  {item.kind === "restore" ? "復元" : "スナップショット"} · {status(item)}
                </strong>
                <small>
                  {new Date(Number(item.completedAt ?? item.createdAt)).toLocaleString("ja-JP")}
                  {item.bytes ? ` · ${(item.bytes / 1024 / 1024).toFixed(1)} MB` : ""}
                  {item.error ? ` · ${item.error}` : ""}
                </small>
              </div>
              <div>
                {item.kind === "backup" && item.status === "succeeded" && (
                  <button type="button" className="tiny" onClick={() => setRestoring(item)}>
                    別環境へ復元
                  </button>
                )}
                {item.status === "failed" && (
                  <button type="button" className="tiny" onClick={() => void create()}>
                    もう一度
                  </button>
                )}
                {item.kind === "restore" && item.status === "succeeded" && item.targetEnvironmentId && (
                  <button
                    type="button"
                    className="tiny"
                    onClick={() => onSelectEnvironment?.(item.targetEnvironmentId!)}
                  >
                    環境を開く
                  </button>
                )}
              </div>
            </article>
          ))
        ) : (
          <span className="empty-small">まだバックアップはありません。</span>
        )}
      </div>
      {restoring && (
        <Modal title={`${resource.name} を別環境へ復元`} onClose={() => setRestoring(null)}>
          <p>新しい環境と新しいPostgreSQLだけを作成します。現在の環境とデータは変更しません。</p>
          <form onSubmit={restore}>
            <label>
              新しい環境名
              <input
                name="environmentName"
                defaultValue={`${resource.name}-restore`}
                pattern="[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
                required
              />
            </label>
            <button className="button primary" disabled={busy}>
              新しい環境へ復元
            </button>
          </form>
        </Modal>
      )}
    </section>
  );
}

function RpcPanel({
  service,
  environment,
  draft,
  environmentServices,
  onRefresh,
  onToast,
  onDraft,
  initialRpcAlias,
}: {
  service: Service;
  environment: Environment;
  draft: ServiceDraft;
  environmentServices: Service[];
  onRefresh: RichInspectorProps["onRefresh"];
  onToast: Toast;
  onDraft: (draft: ServiceDraft) => void;
  initialRpcAlias?: string | null;
}) {
  const [mode, setMode] = useState<"provider" | "binding" | null>(null);
  const [editing, setEditing] = useState<{ version: string; name: string } | null>(null);
  const [bindingAlias, setBindingAlias] = useState<string | null>(null);
  const openedScopedAlias = useRef<string | null>(null);
  const [usage, setUsage] = useState<{
    items?: Array<{
      method: string;
      caller: string;
      target: string;
      version: string;
      outcome: string;
      count: number;
      durationMs: number;
    }>;
    error?: string;
  } | null>(null);
  useEffect(() => {
    if (
      initialRpcAlias &&
      draft.rpcBindings[initialRpcAlias] &&
      openedScopedAlias.current !== initialRpcAlias
    ) {
      openedScopedAlias.current = initialRpcAlias;
      setBindingAlias(initialRpcAlias);
      setMode("binding");
    }
    if (!initialRpcAlias) openedScopedAlias.current = null;
  }, [initialRpcAlias, draft.rpcBindings]);
  const saveRpc = async (patch: Record<string, unknown>, label: string) => {
    try {
      const result = await api<{ change?: { id: string; specHash: string }; id?: string; specHash?: string }>(
        `/services/${service.id}/rpc/plan`,
        { method: "POST", body: patch },
      );
      const change = result.change ?? result;
      if (!change.id || !change.specHash) throw new Error("RPC変更を作成できませんでした");
      if (!protectedEnvironment(environment))
        await api(`/changes/${change.id}/apply`, { method: "POST", body: { specHash: change.specHash } });
      onToast(
        protectedEnvironment(environment)
          ? `${label}をステージしました。変更を確認してください。`
          : `${label}を適用しました`,
      );
      setMode(null);
      await onRefresh();
    } catch (error) {
      onToast(message(error), true);
    }
  };
  const loadUsage = async () => {
    try {
      setUsage({ items: (await api<{ items?: [] }>(`/services/${service.id}/rpc/usage`)).items as never[] });
    } catch (error) {
      setUsage({ error: message(error) });
    }
  };
  return (
    <div className="inspector-tab rpc-tab">
      <p className="rpc-intro">
        同じ環境内だけで呼び出せる関数の契約です。Private URL と通常の Binding はそのまま使えます。
      </p>
      <section className="rpc-section">
        <div className="rpc-section-heading">
          <div>
            <p className="rpc-section-label">PROVIDER</p>
            <h3>公開メソッド</h3>
          </div>
          <button type="button" className="button soft" onClick={() => setMode("provider")}>
            {versions(service).length ? "公開設定を編集" : "公開する"}
          </button>
        </div>
        {versions(service).length ? (
          <div className="rpc-contract-list">
            {versions(service).map(([version, available]) => (
              <div className="rpc-contract-card" key={version}>
                <strong>{version}</strong>
                <small>公開メソッド</small>
                {Object.entries(available).map(([name, definition]) => (
                  <div className="rpc-method-row" key={name}>
                    <span>
                      {name}
                      {definition.mutation ? " · 更新系" : ""}
                    </span>
                    <button
                      type="button"
                      className="tiny"
                      onClick={() => {
                        setEditing({ version, name });
                        setMode("provider");
                      }}
                    >
                      編集
                    </button>
                    <button
                      type="button"
                      className="tiny"
                      onClick={() => {
                        const rpc: RpcConfig = {
                          ...(service.rpc ?? {}),
                          versions: { ...(service.rpc?.versions ?? {}) },
                        };
                        const versionMethods = { ...(rpc.versions?.[version] ?? {}) };
                        delete versionMethods[name];
                        if (Object.keys(versionMethods).length) rpc.versions![version] = versionMethods;
                        else delete rpc.versions![version];
                        void saveRpc(
                          { rpc: Object.keys(rpc.versions ?? {}).length ? rpc : null },
                          "RPCメソッドの削除",
                        );
                      }}
                    >
                      削除
                    </button>
                  </div>
                ))}
              </div>
            ))}
          </div>
        ) : (
          <p className="rpc-empty">公開中のメソッドはありません。</p>
        )}
      </section>
      <section className="rpc-section">
        <div className="rpc-section-heading">
          <div>
            <p className="rpc-section-label">CLIENT</p>
            <h3>呼び出し先</h3>
          </div>
          <button
            type="button"
            className="button soft"
            onClick={() => {
              setBindingAlias(null);
              setMode("binding");
            }}
          >
            呼び出し先を追加
          </button>
        </div>
        {Object.entries(draft.rpcBindings).length ? (
          <div className="rpc-binding-list">
            {Object.entries(draft.rpcBindings).map(([alias, binding]) => (
              <div className="rpc-binding-row" key={alias}>
                <div>
                  <strong>{alias}</strong>
                  <span>
                    呼び出し先: {binding.service} · {binding.version}
                  </span>
                  <small>{binding.methods.join(", ")}</small>
                </div>
                <button
                  type="button"
                  className="tiny"
                  onClick={() => {
                    setBindingAlias(alias);
                    setMode("binding");
                  }}
                >
                  設定
                </button>
                <button
                  type="button"
                  className="tiny"
                  onClick={() => {
                    const next = { ...draft.rpcBindings };
                    delete next[alias];
                    onDraft({ ...draft, rpcBindings: next });
                  }}
                >
                  削除
                </button>
              </div>
            ))}
          </div>
        ) : (
          <p className="rpc-empty">呼び出し先はまだありません。</p>
        )}
      </section>
      <section className="rpc-section">
        <div className="rpc-section-heading">
          <div>
            <p className="rpc-section-label">ACTIVITY</p>
            <h3>呼び出し履歴</h3>
          </div>
          <button type="button" className="tiny" onClick={() => void loadUsage()}>
            履歴を更新
          </button>
        </div>
        {usage?.error ? (
          <p className="rpc-empty rpc-error">{usage.error}</p>
        ) : usage?.items?.length ? (
          <div className="rpc-usage-table">
            {usage.items.map((item, index) => (
              <div key={`${item.method}-${index}`}>
                <strong>{item.method}</strong>
                <span>
                  呼び出し元: {item.caller} → {item.target}
                </span>
                <small>
                  {item.version} · {item.outcome} · {item.count}回 · {item.durationMs}ms
                </small>
              </div>
            ))}
          </div>
        ) : (
          <p className="rpc-empty">まだ読み込んでいません。</p>
        )}
      </section>
      {mode === "provider" && (
        <RpcProviderDialog
          service={service}
          editing={editing}
          onClose={() => {
            setMode(null);
            setEditing(null);
          }}
          onSave={saveRpc}
        />
      )}
      {mode === "binding" && (
        <RpcBindingDialog
          service={service}
          environmentServices={environmentServices}
          draft={draft}
          requestedAlias={bindingAlias}
          onClose={() => {
            setMode(null);
            setBindingAlias(null);
          }}
          onSave={(next) => {
            onDraft({ ...draft, rpcBindings: next });
            setMode(null);
            setBindingAlias(null);
          }}
        />
      )}
    </div>
  );
}

function RpcProviderDialog({
  service,
  editing,
  onClose,
  onSave,
}: {
  service: Service;
  editing: { version: string; name: string } | null;
  onClose: () => void;
  onSave: (patch: Record<string, unknown>, label: string) => Promise<void>;
}) {
  const existing = editing?.version ?? versions(service)[0]?.[0] ?? "v1";
  const [version, setVersion] = useState(existing);
  const [method, setMethod] = useState(editing?.name ?? "");
  const [formError, setFormError] = useState("");
  const existingMethod = editing ? service.rpc?.versions?.[editing.version]?.[editing.name] : undefined;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError("");
    const values = new FormData(event.currentTarget);
    try {
      const inputDetail = String(values.get("inputDetail") ?? "").trim();
      const outputDetail = String(values.get("outputDetail") ?? "").trim();
      const input = inputDetail
        ? JSON.parse(inputDetail)
        : values.get("inputSchema") === "none"
          ? []
          : [schemaFromChoice(String(values.get("inputSchema")))];
      const output = outputDetail
        ? JSON.parse(outputDetail)
        : schemaFromChoice(String(values.get("outputSchema")));
      if (!Array.isArray(input)) throw new Error("入力schemaの詳細は配列で入力してください");
      const mutation = values.get("mutation") === "on";
      const idempotency = values.get("idempotency") === "on";
      const routing = values.getAll("routing").map(String);
      if (!method.trim()) throw new Error("メソッド名を入力してください");
      if (mutation && !idempotency) throw new Error("更新系メソッドにはIdempotency keyを必須にしてください");
      if (mutation && routing.includes("broadcast"))
        throw new Error("更新系メソッドではbroadcastを選べません");
      const rpc: RpcConfig = {
        ...(service.rpc ?? {}),
        port: Number(values.get("port")),
        versions: { ...(service.rpc?.versions ?? {}) },
      };
      if (editing && (editing.version !== version || editing.name !== method.trim())) {
        const prior = { ...(rpc.versions?.[editing.version] ?? {}) };
        delete prior[editing.name];
        if (Object.keys(prior).length) rpc.versions![editing.version] = prior;
        else delete rpc.versions![editing.version];
      }
      rpc.versions![version] = {
        ...(rpc.versions?.[version] ?? {}),
        [method.trim()]: {
          input,
          output,
          timeoutMs: Number(values.get("timeoutMs")),
          maxConcurrent: Number(values.get("maxConcurrent")),
          ...(mutation ? { mutation: true } : {}),
          ...(idempotency ? { idempotency: "required" as const } : {}),
          ...(routing.length ? { routing } : {}),
        },
      };
      void onSave({ rpc }, "RPC契約の変更");
    } catch (error) {
      setFormError(message(error));
    }
  };
  return (
    <Modal title={`${service.name} の公開メソッド`} onClose={onClose}>
      <p>同じ環境のサービスに、呼び出しを許可するメソッドを設定します。</p>
      <form onSubmit={submit}>
        <label>
          待受ポート
          <input
            name="port"
            type="number"
            min="1024"
            max="65535"
            defaultValue={service.rpc?.port ?? (service.kind === "web" ? (service.port ?? 3000) + 1 : 3001)}
            required
          />
        </label>
        <label>
          契約バージョン
          <input
            value={version}
            onChange={(event) => setVersion(event.target.value)}
            pattern="v[1-9][0-9]{0,5}"
            required
          />
        </label>
        <label>
          メソッド名
          <input
            value={method}
            onChange={(event) => setMethod(event.target.value)}
            pattern="[a-z][A-Za-z0-9_]{0,62}"
            required
          />
        </label>
        <div className="limit-grid">
          <label>
            入力の型
            <select
              name="inputSchema"
              defaultValue={existingMethod?.input?.length ? schemaChoice(existingMethod.input[0]) : "none"}
            >
              <option value="none">なし</option>
              <option value="string">文字列</option>
              <option value="number">数値</option>
              <option value="boolean">真偽値</option>
              <option value="null">null</option>
              <option value="stringArray">文字列の配列</option>
              <option value="object">オブジェクト</option>
            </select>
          </label>
          <label>
            戻り値の型
            <select name="outputSchema" defaultValue={schemaChoice(existingMethod?.output)}>
              <option value="string">文字列</option>
              <option value="number">数値</option>
              <option value="boolean">真偽値</option>
              <option value="null">null</option>
              <option value="stringArray">文字列の配列</option>
              <option value="object">オブジェクト</option>
            </select>
          </label>
        </div>
        <label>
          入力スキーマの詳細
          <textarea
            name="inputDetail"
            rows={3}
            defaultValue={
              existingMethod?.input &&
              (existingMethod.input.length > 1 || typeof existingMethod.input[0] === "object")
                ? JSON.stringify(existingMethod.input)
                : ""
            }
            placeholder='[{"object":{"id":"string"}}]'
          />
        </label>
        <label>
          戻り値スキーマの詳細
          <textarea
            name="outputDetail"
            rows={3}
            defaultValue={
              existingMethod?.output && typeof existingMethod.output === "object"
                ? JSON.stringify(existingMethod.output)
                : ""
            }
            placeholder='{"object":{"name":"string"}}'
          />
        </label>
        <div className="limit-grid">
          <label>
            タイムアウト (ms)
            <input
              name="timeoutMs"
              type="number"
              min="10"
              max="30000"
              defaultValue={existingMethod?.timeoutMs ?? 5000}
            />
          </label>
          <label>
            同時実行数
            <input
              name="maxConcurrent"
              type="number"
              min="1"
              max="100"
              defaultValue={existingMethod?.maxConcurrent ?? 8}
            />
          </label>
        </div>
        <label className="check">
          <input name="mutation" type="checkbox" defaultChecked={existingMethod?.mutation} />
          更新を行うメソッド
        </label>
        <label className="check">
          <input
            name="idempotency"
            type="checkbox"
            defaultChecked={existingMethod?.idempotency === "required"}
          />
          Idempotency key を必須にする
        </label>
        <fieldset>
          <legend>対応する呼び出し</legend>
          {["shard", "route", "broadcast"].map((item) => (
            <label className="check" key={item}>
              <input
                name="routing"
                type="checkbox"
                value={item}
                defaultChecked={existingMethod?.routing?.includes(item)}
              />
              {item}
            </label>
          ))}
        </fieldset>
        <output className="rpc-error" hidden={!formError} aria-live="polite">
          {formError}
        </output>
        <button className="button primary">下書きに追加</button>
      </form>
    </Modal>
  );
}

function RpcBindingDialog({
  service,
  environmentServices,
  draft,
  onClose,
  onSave,
  requestedAlias,
}: {
  service: Service;
  environmentServices: Service[];
  draft: ServiceDraft;
  onClose: () => void;
  onSave: (next: Record<string, RpcBinding>) => void;
  requestedAlias?: string | null;
}) {
  const candidates = environmentServices.filter(
    (item) => item.id !== service.id && rpcCapable(item) && versions(item).length,
  );
  const existing = requestedAlias ? draft.rpcBindings[requestedAlias] : undefined;
  const options = candidates.flatMap((item) => versions(item).map(([version]) => ({ item, version })));
  const initial =
    options.find((item) => item.item.name === existing?.service && item.version === existing.version) ??
    options[0];
  const [target, setTarget] = useState(initial ? `${initial.item.id}:${initial.version}` : "");
  const [alias, setAlias] = useState(
    requestedAlias ?? (initial ? `${initial.item.name.replace(/[^a-z0-9]+/gi, "_").toUpperCase()}_RPC` : ""),
  );
  const [selectedMethods, setSelectedMethods] = useState<string[]>(existing?.methods ?? []);
  const [formError, setFormError] = useState("");
  const selection = options.find((item) => `${item.item.id}:${item.version}` === target);
  useEffect(
    () =>
      setSelectedMethods(
        existing && existing.service === selection?.item.name && existing.version === selection?.version
          ? existing.methods
          : [],
      ),
    [existing, selection?.item.name, selection?.version, target],
  );
  return (
    <Modal title={`${service.name} の呼び出し先`} onClose={onClose}>
      {candidates.length ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            setFormError("");
            const bindingName = alias.trim();
            if (!selection || !selectedMethods.length) {
              setFormError("呼び出し先と少なくとも1つのメソッドを選択してください");
              return;
            }
            if (!/^[A-Z][A-Z0-9_]{0,62}$/.test(bindingName)) {
              setFormError("Binding名は英大文字、数字、_ で入力してください");
              return;
            }
            if (
              draft.bindings[bindingName] ||
              draft.links[bindingName] ||
              (draft.rpcBindings[bindingName] && bindingName !== requestedAlias)
            ) {
              setFormError("同じBinding名がすでに使われています");
              return;
            }
            const next = { ...draft.rpcBindings };
            if (requestedAlias && requestedAlias !== bindingName) delete next[requestedAlias];
            next[bindingName] = {
              service: selection.item.name,
              version: selection.version,
              methods: selectedMethods,
            };
            onSave(next);
          }}
        >
          <label>
            呼び出し先
            <select value={target} onChange={(event) => setTarget(event.target.value)}>
              {candidates.flatMap((item) =>
                versions(item).map(([version]) => (
                  <option key={`${item.id}:${version}`} value={`${item.id}:${version}`}>
                    {item.name} / {version}
                  </option>
                )),
              )}
            </select>
          </label>
          <label>
            Binding 名
            <input
              value={alias}
              onChange={(event) => setAlias(event.target.value)}
              pattern="[A-Z][A-Z0-9_]{0,62}"
              required
            />
          </label>
          <fieldset>
            <legend>許可する公開メソッド</legend>
            {selection &&
              methods(selection.item, selection.version).map(([name, definition]) => (
                <label className="check" key={name}>
                  <input
                    type="checkbox"
                    checked={selectedMethods.includes(name)}
                    onChange={(event) =>
                      setSelectedMethods((items) =>
                        event.target.checked ? [...items, name] : items.filter((item) => item !== name),
                      )
                    }
                  />
                  {name}
                  <span>{definition.mutation ? "更新系 · key 必須" : "読み取り"}</span>
                </label>
              ))}
          </fieldset>
          <output className="rpc-error" hidden={!formError} aria-live="polite">
            {formError}
          </output>
          <button className="button primary" disabled={!selectedMethods.length}>
            下書きに追加
          </button>
        </form>
      ) : (
        <p>同じ環境でRPC契約を公開しているWebまたはBotサービスがありません。</p>
      )}
    </Modal>
  );
}

function ServiceGit({
  service,
  data,
  onToast,
  onRefresh,
  onOpenGitHubApp,
}: {
  service: Service;
  data: DashboardState;
  onToast: Toast;
  onRefresh: RichInspectorProps["onRefresh"];
  onOpenGitHubApp?: (service: Service) => void;
}) {
  const connection = data.gitConnections?.find((item) => item.serviceId === service.id);
  const [open, setOpen] = useState(false);
  const [watchPaths, setWatchPaths] = useState(() => connection?.watchPaths?.join("\n") ?? "");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [draftConnectionId, setDraftConnectionId] = useState<string | null>(null);
  const activeConnectionId = useRef<string | null>(null);
  activeConnectionId.current = connection?.id ?? null;
  useEffect(() => {
    // A polling refresh must never discard text while the user is editing the
    // same connection. A connection switch deliberately starts a new draft.
    if (connection?.id !== draftConnectionId) {
      setDraftConnectionId(connection?.id ?? null);
      setWatchPaths(connection?.watchPaths?.join("\n") ?? "");
      setError("");
    }
  }, [connection?.id, connection?.watchPaths]);
  const save = async (value = watchPaths) => {
    if (!connection) return;
    const parsed = validateGitWatchPaths(value);
    if ("error" in parsed) {
      setError(parsed.error);
      return;
    }
    const connectionId = connection.id;
    setSaving(true);
    setError("");
    try {
      await api(`/git/connections/${encodeURIComponent(connectionId)}/watch-paths`, {
        method: "POST",
        body: { watchPaths: parsed.paths },
      });
      // The selected service could change while a request is in flight. In
      // that case the refresh still updates server state without writing into
      // the new service's draft.
      if (activeConnectionId.current === connectionId) {
        setWatchPaths(parsed.paths.join("\n"));
        setError("");
      }
      onToast(parsed.paths.length ? "監視パスを保存しました" : "すべての変更でpushデプロイします");
      await onRefresh();
    } catch (error) {
      const value = message(error, "監視パスを保存できませんでした");
      if (activeConnectionId.current === connectionId) setError(value);
      onToast(value, true);
    } finally {
      setSaving(false);
    }
  };
  if (!service.git)
    return <p className="network-copy">GitHubリポジトリを選ぶと、pushを自動デプロイできます。</p>;
  return (
    <div>
      <p className="network-copy">{service.git.url}</p>
      <button type="button" className="button soft" onClick={() => setOpen(true)}>
        GitHub連携を設定
      </button>
      {open && (
        <Modal title={`${service.name} を連携`} onClose={() => setOpen(false)}>
          <p>mainへのpushを固定されたcommitでデプロイします。PRごとにPreview環境も作れます。</p>
          {onOpenGitHubApp && (
            <button
              type="button"
              className="button soft"
              onClick={() => {
                setOpen(false);
                onOpenGitHubApp(service);
              }}
            >
              GitHub Appから選ぶ
            </button>
          )}
        </Modal>
      )}
      <section className="git-watch-settings" data-testid="git-watch-settings">
        <div className="git-watch-heading">
          <div>
            <p className="kicker">GIT DEPLOY</p>
            <h3>監視パス</h3>
          </div>
        </div>
        {!connection ? (
          <p className="git-watch-note">
            GitHub連携を保存すると、monorepoでもサービスごとに監視するパスを選べます。
          </p>
        ) : (
          <>
            <p className="git-watch-summary">
              {connection.watchPaths?.length
                ? `${connection.watchPaths.length}個のパスの変更でpushデプロイします`
                : "すべての変更でpushデプロイします"}
            </p>
            <form
              className="git-watch-form"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <label>
                監視するリポジトリ内パス
                <textarea
                  name="watchPaths"
                  data-testid="git-watch-input"
                  value={watchPaths}
                  onChange={(event) => {
                    setWatchPaths(event.target.value);
                    setError("");
                  }}
                  rows={Math.min(7, Math.max(3, watchPaths.split("\n").length))}
                  placeholder={"apps/web\npackages/shared\npackage-lock.json"}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <p className="git-watch-note">
                1行に1つ。完全一致またはその配下の変更だけを対象にします。PR Previewには適用されません。
              </p>
              <output className="git-watch-error" data-testid="git-watch-error" hidden={!error}>
                {error}
              </output>
              <div className="git-watch-actions">
                <button type="submit" className="tiny primary" data-testid="git-watch-save" disabled={saving}>
                  {saving ? "保存中…" : "保存"}
                </button>
                <button
                  type="button"
                  className="tiny"
                  data-testid="git-watch-all"
                  disabled={saving || (!watchPaths && !connection.watchPaths?.length)}
                  onClick={() => void save("")}
                >
                  すべての変更に戻す
                </button>
              </div>
            </form>
          </>
        )}
      </section>
    </div>
  );
}

function InspectorView({
  data,
  environment,
  selected,
  drafts,
  onDraftsChange,
  onClose,
  onRefresh,
  onSelectEnvironment,
  onToast,
  onConnectMode,
  onOpenGitHubApp,
  onOpenService,
  initialTab,
  initialRpcAlias,
}: RichInspectorProps) {
  const [tab, setTab] = useState<"overview" | "network" | "rpc" | "git" | "logs" | "console">(initialTab ?? "overview");
  useEffect(() => setTab(initialTab ?? "overview"), [selected?.id, initialTab]);
  if (!selected || !environment) return null;
  const service = data.services.find((item) => item.id === selected.id);
  if (!service) {
    const resource = selected as Resource;
    const users = data.services.filter((item) => Object.values(item.bindings ?? {}).includes(resource.id));
    return (
      <aside id="inspector" className="inspector" aria-live="polite">
        <button id="close-inspector" type="button" className="quiet" onClick={onClose}>
          ×
        </button>
        <div id="inspector-content" className="inspector-body">
          <p className="kicker">RESOURCE</p>
          <h2>{resource.name}</h2>
          <p className="type-pill">
            {resourceLabel(resource.type)} · {resource.state}
          </p>
          <p>接続中のサービス</p>
          <div className="binding-summary">
            {users.length ? users.map((item) => item.name).join(" · ") : "まだ接続されていません"}
          </div>
          <button
            type="button"
            id="inspect-resource-add"
            className="button soft"
            onClick={() => onConnectMode?.(users[0] ?? data.services[0] ?? null)}
          >
            サービスをつなぐ
          </button>
          {resource.type === "postgresql" && (
            <BackupPanel
              resource={resource}
              backups={data.backups ?? []}
              projectId={environment.projectId}
              environment={environment}
              onRefresh={onRefresh}
              onToast={onToast}
              onSelectEnvironment={onSelectEnvironment}
            />
          )}
        </div>
      </aside>
    );
  }
  const draft = draftFor(service, drafts);
  const updateDraft = (next: ServiceDraft) => onDraftsChange({ ...drafts, [service.id]: next });
  const resources = Object.entries(draft.bindings)
    .map(([alias, id]) => [alias, data.resources.find((item) => item.id === id)] as const)
    .filter((entry): entry is readonly [string, Resource] => Boolean(entry[1]));
  const links = Object.entries(draft.links)
    .map(
      ([alias, name]) =>
        [
          alias,
          data.services.find((item) => item.environmentId === service.environmentId && item.name === name),
        ] as const,
    )
    .filter((entry): entry is readonly [string, Service] => Boolean(entry[1]));
  const run = async (action: "start" | "stop" | "restart" | "rollback" | "redeploy") => {
    try {
      if (action === "restart" || protectedEnvironment(environment)) {
        const change = await api<{ id: string; specHash: string }>("/changes", {
          method: "POST",
          body: { environmentId: environment.id, actions: [{ serviceId: service.id, action }] },
        });
        if (!protectedEnvironment(environment))
          await api(`/changes/${change.id}/apply`, { method: "POST", body: { specHash: change.specHash } });
      } else if (action === "rollback")
        await api(`/services/${service.id}/rollback`, { method: "POST", body: {} });
      else if (action === "redeploy")
        await api(`/services/${service.id}/deploy`, {
          method: "POST",
          body: logicalService(service, data, draft),
        });
      else
        await api(`/services/${service.id}/desired`, {
          method: "POST",
          body: { desired: action === "start" ? "running" : "stopped" },
        });
      onToast(
        action === "rollback"
          ? "ロールバックを開始しました"
          : action === "redeploy"
            ? "再デプロイを開始しました"
            : "操作を開始しました",
      );
      await onRefresh();
    } catch (error) {
      onToast(message(error), true);
    }
  };
  const privateUrl =
    service.kind === "web" && service.port && privateDnsName(service.name)
      ? `http://${service.name}.knotplane.internal:${service.port}`
      : null;
  const exposure = exposureChoice(service.exposure, service.domains);
  const directUrl =
    service.exposure?.kind === "direct" && service.exposure.hostPort
      ? `http://${service.exposure.bindAddress ?? "127.0.0.1"}:${service.exposure.hostPort}`
      : null;
  return (
    <aside id="inspector" className="inspector" aria-live="polite">
      <button id="close-inspector" type="button" className="quiet" onClick={onClose}>
        ×
      </button>
      <div id="inspector-content" className="inspector-body">
        <p className="kicker">{service.git ? "GIT SERVICE" : "SERVICE"}</p>
        <h2>{service.name}</h2>
        <p className="type-pill">
          <span className={`node-state ${service.state}`} />
          {service.kind} · {serviceStateLabel(service)}
        </p>
        <div className="inspector-tabs">
          <button
            type="button"
            data-inspector-tab="overview"
            className={tab === "overview" ? "active" : ""}
            onClick={() => setTab("overview")}
          >
            概要
          </button>
          <button
            type="button"
            data-inspector-tab="network"
            className={tab === "network" ? "active" : ""}
            onClick={() => setTab("network")}
          >
            Network
          </button>
          {rpcCapable(service) && (
            <button
              type="button"
              data-inspector-tab="rpc"
              className={tab === "rpc" ? "active" : ""}
              onClick={() => setTab("rpc")}
            >
              RPC
            </button>
          )}
          <button
            type="button"
            data-inspector-tab="git"
            className={tab === "git" ? "active" : ""}
            onClick={() => setTab("git")}
          >
            Git
          </button>
          {(service.kind === "web" || service.kind === "bot") && (
            <button
              type="button"
              data-inspector-tab="console"
              className={tab === "console" ? "active" : ""}
              onClick={() => setTab("console")}
            >
              Console
            </button>
          )}
        </div>
        {tab === "overview" && (
          <div className="inspector-tab">
            <dl>
              <dt>ソース</dt>
              <dd>{service.git?.url ?? service.image ?? "未設定"}</dd>
              <dt>環境変数</dt>
              <dd>{service.variableNames?.length ? service.variableNames.join(" · ") : "なし"}</dd>
              {service.kind === "job" ? (
                <>
                  <dt>実行コマンド</dt>
                  <dd>{service.command?.length ? service.command.join(" ") : "未設定"}</dd>
                </>
              ) : null}
              {service.domains?.length ? (
                <>
                  <dt>公開URL</dt>
                  <dd>
                    {service.domains.map((domain) => (
                      <a
                        key={domain}
                        href={`https://${domain}${domain.endsWith(".localhost") ? `:${data.localHttpsPort ?? 8443}` : ""}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {domain}
                      </a>
                    ))}
                  </dd>
                </>
              ) : null}
            </dl>
            <div className="inspector-actions">
              <button
                type="button"
                id="connect-mode"
                className="button soft"
                onClick={() => onConnectMode?.(service)}
              >
                Bindingを追加
              </button>
              <button
                type="button"
                id="edit-service"
                className="quiet"
                onClick={() => onOpenService?.(service)}
              >
                設定
              </button>
              <button type="button" id="logs-service" className="quiet" onClick={() => setTab("logs")}>
                ログ
              </button>
            </div>
            {service.kind === "job" ? (
              <p className="webhook-note">Jobは一度だけ実行します。再実行するには設定を変更して新しいRevisionを作成してください。</p>
            ) : (
              <div className="service-operations">
                <button
                  type="button"
                  id="service-toggle"
                  className="tiny"
                  onClick={() => void run(service.desired === "running" ? "stop" : "start")}
                >
                  {service.desired === "running" ? "停止" : "起動"}
                </button>
                <button type="button" id="service-restart" className="tiny" onClick={() => void run("restart")}>
                  再起動
                </button>
                {!protectedEnvironment(environment) && (
                  <button
                    type="button"
                    id="service-redeploy"
                    className="tiny"
                    onClick={() => void run("redeploy")}
                  >
                    再デプロイ
                  </button>
                )}
                <button
                  type="button"
                  id="service-rollback"
                  className="tiny"
                  onClick={() => void run("rollback")}
                >
                  ロールバック
                </button>
              </div>
            )}
            <h3>Bindings</h3>
            <div className="binding-summary">
              {resources.map(([alias, item]) => (
                <button
                  type="button"
                  key={alias}
                  data-unbind={alias}
                  onClick={() => {
                    const bindings = { ...draft.bindings };
                    delete bindings[alias];
                    updateDraft({ ...draft, bindings });
                  }}
                >
                  {alias}
                  <span> · {item.name}</span> ×
                </button>
              ))}
              {links.map(([alias, item]) => (
                <button
                  type="button"
                  key={alias}
                  data-unlink={alias}
                  onClick={() => {
                    const next = { ...draft.links };
                    delete next[alias];
                    updateDraft({ ...draft, links: next });
                  }}
                >
                  {alias}
                  <span> · {item.name}</span> ×
                </button>
              ))}
              {!resources.length && !links.length && "Bindingはまだありません"}
            </div>
          </div>
        )}
        {tab === "network" && (
          <div className="inspector-tab">
            <p className="network-copy">
              同じ環境のすべてのサービスは、常にこのプライベートネットワークにいます。Bindingや線は接続先をアプリに渡すための便利機能です。
            </p>
            {privateUrl && (
              <label>
                Private URL
                <div className="copy-field">
                  <code>{privateUrl}</code>
                  <button
                    type="button"
                    id="copy-private-url"
                    className="tiny"
                    onClick={() =>
                      void navigator.clipboard
                        .writeText(privateUrl)
                        .then(() => onToast("Private URLをコピーしました"))
                        .catch(() => onToast("コピーできませんでした", true))
                    }
                  >
                    コピー
                  </button>
                </div>
              </label>
            )}
            {service.kind === "web" && (
              <section className="network-exposure" aria-label="公開設定">
                <strong>公開設定</strong>
                <p>
                  {exposure === "cloudflare"
                    ? "Cloudflare Tunnel"
                    : exposure === "traefik"
                      ? "Traefik 経由のドメイン公開"
                      : exposure === "direct"
                        ? "ホストの指定ポート"
                        : "プライベートネットワークのみ"}
                </p>
                {service.domains?.length ? (
                  <ul className="network-domains">
                    {service.domains.map((domain) => <li key={domain}>{domain}</li>)}
                  </ul>
                ) : null}
                {directUrl ? <code>{directUrl}</code> : null}
                {exposure === "cloudflare" ? (
                  <small>DNSとTunnelの同期結果はデプロイ操作の状態に表示されます。</small>
                ) : null}
              </section>
            )}
          </div>
        )}
        {tab === "rpc" && rpcCapable(service) && (
          <RpcPanel
            service={service}
            environment={environment}
            draft={draft}
            environmentServices={data.services.filter((item) => item.environmentId === service.environmentId)}
            onRefresh={onRefresh}
            onToast={onToast}
            onDraft={updateDraft}
            initialRpcAlias={initialRpcAlias}
          />
        )}
        {tab === "git" && (
          <div className="inspector-tab">
            <ServiceGit
              service={service}
              data={data}
              onToast={onToast}
              onRefresh={onRefresh}
              onOpenGitHubApp={onOpenGitHubApp}
            />
          </div>
        )}
        {tab === "console" && (service.kind === "web" || service.kind === "bot") && <ServiceConsole service={service} />}
        {tab === "logs" && <Logs service={service} />}
      </div>
    </aside>
  );
}

function ServiceConsole({ service }: { service: Service }) {
  const [command, setCommand] = useState('["pwd"]');
  const [output, setOutput] = useState<"" | { exitCode: number; output: string; truncated?: boolean }>("");
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  const execute = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    setOutput("");
    try {
      const parsed: unknown = JSON.parse(command);
      if (!Array.isArray(parsed) || !parsed.length || parsed.length > 64 || parsed.some((part) => typeof part !== "string" || !part || part.length > 1024))
        throw new Error("コマンドは実行ファイルと引数の文字列配列で入力してください");
      setRunning(true);
      const result = await api<{ exitCode: number; output: string; truncated?: boolean }>(`/services/${service.id}/console`, {
        method: "POST",
        body: { command: parsed },
      });
      setOutput(result);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Consoleを実行できませんでした");
    } finally {
      setRunning(false);
    }
  };
  return (
    <div className="inspector-tab">
      <p className="network-copy">実行中のWeb/Botだけで一回限りのコマンドを実行できます。環境変数などの機密情報を出力するコマンドは避けてください。</p>
      <form className="service-console-form" onSubmit={execute}>
        <label>
          コマンド (argv)
          <textarea value={command} rows={3} onChange={(event) => setCommand(event.target.value)} spellCheck={false} />
        </label>
        <button className="button soft" disabled={running}>{running ? "実行中…" : "実行"}</button>
      </form>
      {error ? <p className="service-console-error" role="alert">{error}</p> : null}
      {output ? (
        <section className="service-console-output" aria-live="polite">
          <strong>exit {output.exitCode}{output.truncated ? " · 出力を省略しました" : ""}</strong>
          <pre>{output.output || "（出力はありません）"}</pre>
        </section>
      ) : null}
      <section className="service-console-tunnel">
        <strong>ローカルトンネル</strong>
        <p>トンネルはCLI専用です。短命の接続トークンをブラウザへ渡さず、CLIが表示するlocalhostのポートへ接続してください。</p>
      </section>
    </div>
  );
}

type DeploymentLog = {
  operationId: string;
  revisionId: string;
  stage: "pre-deploy" | "startup";
  attempt: number;
  createdAt: number;
  logs: string;
};

function Logs({ service }: { service: Service }) {
  const [result, setResult] = useState<{ id: string; value: string }>();
  const [history, setHistory] = useState<{ id: string; items: DeploymentLog[]; error?: string }>();
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    void api<{ logs?: string }>(`/services/${service.id}/logs?tail=100`)
      .then((result) => {
        if (active) setResult({ id: service.id, value: result.logs || "ログはありません。" });
      })
      .catch((error) => {
        if (active) setResult({ id: service.id, value: message(error) });
      });
    void api<{ diagnostics: DeploymentLog[] }>(`/services/${service.id}/deploy-diagnostics`)
      .then(({ diagnostics }) => {
        if (active) setHistory({ id: service.id, items: diagnostics });
      })
      .catch((error) => {
        if (active) setHistory({ id: service.id, items: [], error: message(error) });
      });
    return () => {
      active = false;
    };
  }, [service.id, service.state, reload]);
  const currentHistory = history?.id === service.id ? history : undefined;
  return (
    <div className="inspector-tab">
      <button type="button" className="button soft" onClick={() => setReload((value) => value + 1)}>ログを更新</button>
      <section aria-label="デプロイ失敗ログ">
        <p className="kicker">デプロイ失敗ログ</p>
        {!currentHistory ? <p>読み込み中…</p> : currentHistory.error ? <p role="alert">{currentHistory.error}</p> :
          !currentHistory.items.length ? <p>保存された失敗ログはありません。</p> :
          currentHistory.items.map((item, index) => (
            <details key={`${item.operationId}:${item.attempt}`} open={index === 0 || undefined}>
              <summary>
                {item.stage === "pre-deploy" ? "事前処理" : "起動"}失敗 · {item.revisionId.slice(0, 8)} · 試行 {item.attempt} · {new Date(item.createdAt).toLocaleString()}
              </summary>
              <pre>{item.logs}</pre>
            </details>
          ))}
      </section>
      <p className="kicker">サービスログ（最新）</p>
      <pre id="logs">{result?.id === service.id ? result.value : "読み込み中…"}</pre>
    </div>
  );
}

export function ServiceEditorDialog({
  environment,
  service,
  resources,
  draft,
  initialSource,
  open,
  onClose,
  onRefresh,
  onToast,
  embedded = false,
}: ServiceEditorProps) {
  const sourceFor = () => (service ? (service.git ? "git" : "image") : (initialSource ?? "image"));
  const [source, setSource] = useState<"git" | "image">(sourceFor);
  const [serviceKind, setServiceKind] = useState<"web" | "bot" | "job">(
    service?.kind === "job" ? "job" : service?.kind === "bot" ? "bot" : "web",
  );
  const [exposureKind, setExposureKind] = useState<ExposureChoice>(() => exposureChoice(service?.exposure, service?.domains));
  const [volumeRows, setVolumeRows] = useState<ServiceVolume[]>(() => service?.volumes ?? []);
  useEffect(() => setSource(sourceFor()), [service?.id, service?.git, initialSource]);
  useEffect(
    () => setServiceKind(service?.kind === "job" ? "job" : service?.kind === "bot" ? "bot" : "web"),
    [service?.id, service?.kind],
  );
  useEffect(() => setVolumeRows(service?.volumes ?? []), [service?.id]);
  useEffect(() => setExposureKind(exposureChoice(service?.exposure, service?.domains)), [service?.id, service?.exposure, service?.domains]);
  useEffect(() => {
    if (service || serviceKind !== "web") return;
    let active = true;
    void api("/networking/cloudflare")
      .then(() => {
        if (active) setExposureKind((current) => current === "private" ? "cloudflare" : current);
      })
      .catch((error) => {
        if (!(error instanceof ApiError && error.status === 404)) return;
      });
    return () => {
      active = false;
    };
  }, [service?.id, serviceKind]);
  if (!open || !environment) return null;
  const defaultDraft = draft ?? {
    bindings: service?.bindings ?? {},
    links: service?.links ?? {},
    rpcBindings: service?.rpcBindings ?? {},
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    try {
      const name = String(values.get("name") ?? "").trim();
      const kind = serviceKind;
      const isWeb = kind === "web";
      const isJob = kind === "job";
      if (isWeb && !privateDnsName(name))
        throw new Error("Webサービス名は小文字の英数字とハイフンで入力してください。");
      const gitInput = String(values.get("gitUrl") ?? "")
        .trim()
        .replace(/^git@github\.com:/, "https://github.com/");
      const git =
        source === "git"
          ? normalizeGitHub(
              gitInput,
              String(values.get("gitRef") ?? ""),
              String(values.get("gitSubdirectory") ?? ""),
            )
          : null;
      if (source === "git" && !git)
        throw new Error(
          "GitHub repositoryは owner/repo または https://github.com/owner/repo で入力してください。",
        );
      const variablesText = String(values.get("variables") ?? "");
      const replaceVariables = values.get("replaceVariables") === "on";
      const clearVariables = values.get("clearVariables") === "on";
      if (replaceVariables && clearVariables) throw new Error("変数の置換と削除を同時には選べません");
      const variables = replaceVariables ? parseVariables(variablesText) : clearVariables ? {} : undefined;
      const preDeploy = isJob ? undefined : parsePreDeploy(String(values.get("preDeploy") ?? ""), Boolean(service));
      const command = isJob ? parseJobCommand(String(values.get("command") ?? "")) : undefined;
      const volumes = volumeRows.length ? validatedVolumes(volumeRows) : service ? [] : undefined;
      const domains = isWeb ? domainsFrom(values) : [];
      const exposure = isWeb && exposureKind !== "private"
        ? exposureKind === "direct"
          ? directExposure(values, service?.exposure)
          : { kind: exposureKind }
        : undefined;
      if (isWeb && exposureKind === "traefik" && !domains.length)
        throw new Error("Traefikで公開するには少なくとも1つのドメインを入力してください。");
      if (isWeb && exposureKind === "direct" && domains.length)
        throw new Error("指定ポート公開ではドメインを設定できません。");
      const spec = {
        name,
        kind,
        ...(isWeb
          ? {
              port: Number(values.get("port")),
              domains: exposureKind === "private" || exposureKind === "direct" ? [] : domains,
              ...(exposure ? { exposure } : {}),
            }
          : {}),
        ...(git ? { git } : { image: String(values.get("image") ?? "") }),
        bindings: defaultDraft.bindings,
        ...(!isJob ? {
          links: defaultDraft.links,
          ...(service?.rpc ? { rpc: service.rpc } : {}),
          ...(Object.keys(defaultDraft.rpcBindings).length ? { rpcBindings: defaultDraft.rpcBindings } : {}),
        } : {}),
        limits: compact({ cpu: numeric(values.get("cpu")), memoryMB: numeric(values.get("memoryMB")) }),
        ...(variables !== undefined ? { variables } : {}),
        ...(isJob ? { command } : preDeploy !== undefined ? { preDeploy } : {}),
        ...(volumes !== undefined ? { volumes } : {}),
      };
      if (protectedEnvironment(environment)) {
        await api("/changes", {
          method: "POST",
          body: { environmentId: environment.id, services: [logicalSpec(spec, resources)] },
        });
        onToast("変更をステージしました。確認してから適用できます。");
      } else if (service) {
        await api(`/services/${service.id}/deploy`, { method: "POST", body: spec });
        onToast("再デプロイを開始しました");
      } else {
        await api("/services", { method: "POST", body: { ...spec, environmentId: environment.id } });
        onToast("デプロイを開始しました");
      }
      onClose();
      await onRefresh();
    } catch (error) {
      onToast(message(error), true);
    }
  };
  const form = (
    <form id="service-form" onSubmit={submit}>
      <label>
        ソース
        <select
          name="source"
          value={source}
          onChange={(event) => setSource(event.target.value === "git" ? "git" : "image")}
        >
          <option value="image">Docker image</option>
          <option value="git">GitHub repository</option>
        </select>
      </label>
      <label>
        名前
        <input name="name" defaultValue={service?.name ?? ""} required />
      </label>
      <label>
        種類
        <select name="kind" value={serviceKind} onChange={(event) => setServiceKind(event.target.value as "web" | "bot" | "job")}>
          <option value="web">Web / API</option>
          <option value="bot">Bot / Worker</option>
          <option value="job">Job（一回だけ実行）</option>
        </select>
      </label>
      {source === "git" ? (
        <>
          <label>
            GitHub repository
            <input
              name="gitUrl"
              defaultValue={service?.git?.url ?? ""}
              placeholder="owner/repository"
              required
            />
          </label>
          <div className="limit-grid">
            <label>
              Branch
              <input name="gitRef" defaultValue={service?.git?.ref ?? "main"} />
            </label>
            <label>
              Subdirectory
              <input name="gitSubdirectory" defaultValue={service?.git?.subdirectory ?? ""} />
            </label>
          </div>
        </>
      ) : (
        <label>
          Docker image
          <input name="image" defaultValue={service?.image ?? ""} required />
        </label>
      )}
      {serviceKind === "web" ? (
        <>
          <label>
            Container port
            <input name="port" type="number" min="1" max="65535" defaultValue={service?.port ?? 3000} />
          </label>
          <fieldset className="service-exposure">
            <legend>公開方法</legend>
            <label className="exposure-choice">
              <input type="radio" name="exposureKind" checked={exposureKind === "private"} onChange={() => setExposureKind("private")} />
              <span><strong>公開しない</strong><small>同じ環境のサービスからのみ接続できます。</small></span>
            </label>
            <label className="exposure-choice">
              <input type="radio" name="exposureKind" checked={exposureKind === "cloudflare"} onChange={() => setExposureKind("cloudflare")} />
              <span><strong>Cloudflare Tunnel</strong><small>設定済みなら新規サービスにサブドメインを自動発行します。</small></span>
            </label>
            <label className="exposure-choice">
              <input type="radio" name="exposureKind" checked={exposureKind === "traefik"} onChange={() => setExposureKind("traefik")} />
              <span><strong>Traefik 経由</strong><small>サーバーの 80/443 からドメインで公開します。</small></span>
            </label>
            <label className="exposure-choice">
              <input type="radio" name="exposureKind" checked={exposureKind === "direct"} onChange={() => setExposureKind("direct")} />
              <span><strong>指定ポート</strong><small>ホストのIPアドレスとポートで接続します。</small></span>
            </label>
            {(exposureKind === "cloudflare" || exposureKind === "traefik") ? (
              <label>
                Domains
                <input name="domains" defaultValue={service?.domains?.join(", ") ?? ""} placeholder="app.example.com, api.example.com" />
                <small>{exposureKind === "cloudflare" ? "空欄なら設定済みのCloudflareゾーンでサブドメインを自動発行します。" : "複数指定する場合はカンマ区切りで入力してください。"}</small>
              </label>
            ) : null}
            {exposureKind === "direct" ? (
              <div className="limit-grid">
                <label>
                  Host port
                  <input name="hostPort" type="number" min="1" max="65535" defaultValue={service?.exposure?.kind === "direct" ? service.exposure.hostPort : ""} required />
                </label>
                <label>
                  Bind address
                  <input name="bindAddress" inputMode="decimal" defaultValue={service?.exposure?.kind === "direct" ? service.exposure.bindAddress ?? "127.0.0.1" : "127.0.0.1"} required />
                </label>
              </div>
            ) : null}
          </fieldset>
        </>
      ) : null}
      <div className="limit-grid">
        <label>
          CPU
          <input name="cpu" type="number" min="0.1" step="0.1" defaultValue={service?.limits?.cpu} />
        </label>
        <label>
          Memory MB
          <input name="memoryMB" type="number" min="16" defaultValue={service?.limits?.memoryMB} />
        </label>
      </div>
      <label>
        環境変数
        <textarea name="variables" rows={4} placeholder="KEY=value" disabled={false} />
      </label>
      {service && (
        <p className="webhook-note">既存の値は安全のため表示されません。未選択なら現在の値を維持します。</p>
      )}
      <label className="check">
        <input name="replaceVariables" type="checkbox" />
        入力した値でサービス変数を置き換える
      </label>
      {service && (
        <label className="check">
          <input name="clearVariables" type="checkbox" />
          このサービス固有の変数をすべて削除する
        </label>
      )}
      {serviceKind === "job" ? (
        <label>
          実行コマンド
          <textarea
            name="command"
            rows={2}
            defaultValue={service?.command?.length ? JSON.stringify(service.command) : ""}
            placeholder='["node", "scripts/cleanup.mjs"]'
            required
          />
          <small>シェルでは実行しません。実行ファイルと引数を文字列配列で指定してください。</small>
        </label>
      ) : (
        <label>
          Pre-deploy command
          <textarea
            name="preDeploy"
            rows={2}
            defaultValue={service?.preDeploy?.length ? JSON.stringify(service.preDeploy) : ""}
            placeholder='["npm", "run", "migrate"]'
          />
        </label>
      )}
      <section className="service-volumes" aria-label="永続Volume">
        <div className="service-volumes-heading">
          <div>
            <strong>永続Volume</strong>
            <small>サービス専用の名前付きVolumeです。再デプロイ後も保持されます。</small>
          </div>
          <button
            type="button"
            className="tiny"
            onClick={() => setVolumeRows((current) => [...current, { name: "", mountPath: "/data" }])}
          >
            ＋ 追加
          </button>
        </div>
        {volumeRows.length ? volumeRows.map((volume, index) => (
          <div className="service-volume-row" key={`${index}-${volume.name}`}>
            <label>
              名前
              <input
                value={volume.name}
                placeholder="uploads"
                onChange={(event) => setVolumeRows((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, name: event.target.value } : item))}
              />
            </label>
            <label>
              Mount path
              <input
                value={volume.mountPath}
                placeholder="/data/uploads"
                onChange={(event) => setVolumeRows((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, mountPath: event.target.value } : item))}
              />
            </label>
            <label className="check service-volume-readonly">
              <input
                type="checkbox"
                checked={Boolean(volume.readOnly)}
                onChange={(event) => setVolumeRows((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, readOnly: event.target.checked } : item))}
              />
              読取専用
            </label>
            <button type="button" className="tiny danger" aria-label={`${volume.name || "Volume"}を削除`} onClick={() => setVolumeRows((current) => current.filter((_, itemIndex) => itemIndex !== index))}>削除</button>
          </div>
        )) : <p className="webhook-note">Volumeはありません。</p>}
      </section>
      <button className="button primary">{service ? "再デプロイ" : "デプロイ"}</button>
    </form>
  );
  return embedded ? (
    <>
      <p className="kicker">{service ? "SERVICE SETTINGS" : "NEW SERVICE"}</p>
      <h2>{service ? `${service.name} を設定` : "サービスを追加"}</h2>
      {form}
    </>
  ) : (
    <Modal title={service ? `${service.name} を設定` : "サービスを追加"} onClose={onClose}>
      {form}
    </Modal>
  );
}

function normalizeGitHub(value: string, ref: string, subdirectory: string) {
  const candidate = value.startsWith("http") ? value : `https://github.com/${value.replace(/^\/+/, "")}`;
  const match = candidate.match(
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/,
  );
  return match
    ? {
        url: `https://github.com/${match[1]}/${match[2]}.git`,
        ...(ref.trim() ? { ref: ref.trim() } : {}),
        ...(subdirectory.trim() ? { subdirectory: subdirectory.trim() } : {}),
      }
    : null;
}

function parseVariables(value: string) {
  const result: Record<string, string> = {};
  for (const line of value.split("\n")) {
    if (!line.trim()) continue;
    const index = line.indexOf("=");
    if (index < 1) throw new Error("環境変数は KEY=value の形式で入力してください");
    result[line.slice(0, index).trim()] = line.slice(index + 1);
  }
  return result;
}
function parsePreDeploy(value: string, editing: boolean) {
  const raw = value.trim();
  if (!raw) return editing ? [] : undefined;
  const parsed: unknown = JSON.parse(raw);
  if (
    !Array.isArray(parsed) ||
    !parsed.length ||
    parsed.length > 64 ||
    parsed.some((item) => typeof item !== "string" || !item || item.length > 1024 || /[\r\n\0]/.test(item))
  )
    throw new Error("Pre-deploy command は有効な文字列配列で入力してください");
  return parsed as string[];
}
function parseJobCommand(value: string) {
  const raw = value.trim();
  if (!raw) throw new Error("Jobの実行コマンドを入力してください");
  const parsed: unknown = JSON.parse(raw);
  if (
    !Array.isArray(parsed) ||
    !parsed.length ||
    parsed.length > 64 ||
    parsed.some((item) => typeof item !== "string" || !item || item.length > 1024 || /[\r\n\0]/.test(item))
  )
    throw new Error("Jobの実行コマンドは有効な文字列配列で入力してください");
  return parsed as string[];
}
function numeric(value: FormDataEntryValue | null) {
  const parsed = Number(value);
  return value && Number.isFinite(parsed) ? parsed : undefined;
}
function compact<T extends object>(value: T) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}
function logicalSpec(spec: Record<string, unknown>, resources: Resource[]) {
  const bindings = spec.bindings as Record<string, string>;
  return {
    ...spec,
    bindings: resourceBindingNames(bindings, resources),
  };
}

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}
function list<T>(value: unknown) {
  return Array.isArray(value) ? (value as T[]) : [];
}

function asService(value: DashboardRecord): Service {
  return {
    id: text(value.id),
    environmentId: text(value.environmentId),
    name: text(value.name),
    kind: text(value.kind),
    state: text(value.state),
    desired: text(value.desired) || undefined,
    image: text(value.image) || undefined,
    port: typeof value.port === "number" ? value.port : undefined,
    domains: list<string>(value.domains),
    exposure: serviceExposure(value.exposure),
    bindings: (value.bindings && typeof value.bindings === "object" ? value.bindings : {}) as Record<
      string,
      string
    >,
    links: (value.links && typeof value.links === "object" ? value.links : {}) as Record<string, string>,
    rpcBindings: (value.rpcBindings && typeof value.rpcBindings === "object"
      ? value.rpcBindings
      : {}) as Record<string, RpcBinding>,
    rpc: value.rpc && typeof value.rpc === "object" ? (value.rpc as RpcConfig) : undefined,
    git: value.git && typeof value.git === "object" ? (value.git as GitSource) : undefined,
    limits:
      value.limits && typeof value.limits === "object" ? (value.limits as Service["limits"]) : undefined,
    variableNames: list<string>(value.variableNames),
    preDeploy: list<string>(value.preDeploy),
    command: list<string>(value.command),
    volumes: list<ServiceVolume>(value.volumes),
  };
}

function serviceExposure(value: unknown): ServiceExposure | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (input.kind === "cloudflare" || input.kind === "traefik") return { kind: input.kind };
  if (input.kind !== "direct" || !Number.isInteger(input.hostPort)) return undefined;
  return {
    kind: "direct",
    hostPort: input.hostPort as number,
    ...(typeof input.bindAddress === "string" ? { bindAddress: input.bindAddress } : {}),
  };
}

function asResource(value: DashboardRecord): Resource {
  return {
    id: text(value.id),
    environmentId: text(value.environmentId),
    name: text(value.name),
    type: text(value.type),
    state: text(value.state),
  };
}
function asEnvironment(value: DashboardRecord | null): Environment | null {
  return value
    ? {
        id: text(value.id),
        projectId: text(value.projectId),
        name: text(value.name),
        protected: Boolean(value.protected),
        preview: Boolean(value.preview),
        sourceEnvironmentId: text(value.sourceEnvironmentId) || undefined,
      }
    : null;
}
function asBackup(value: DashboardRecord): Backup {
  return {
    id: text(value.id),
    resourceId: text(value.resourceId) || undefined,
    targetResourceId: text(value.targetResourceId) || undefined,
    targetEnvironmentId: text(value.targetEnvironmentId) || undefined,
    targetEnvironmentName: text(value.targetEnvironmentName) || undefined,
    backupId: text(value.backupId) || undefined,
    kind: value.kind === "restore" ? "restore" : "backup",
    status: text(value.status),
    bytes: typeof value.bytes === "number" ? value.bytes : undefined,
    createdAt: typeof value.createdAt === "number" ? value.createdAt : undefined,
    completedAt: typeof value.completedAt === "number" ? value.completedAt : undefined,
    error: text(value.error) || undefined,
  };
}

/** Adapter for the dashboard's JSON-shaped API state. */
export function Inspector(props: DashboardInspectorProps) {
  const dashboard = props.data;
  const environment = asEnvironment(props.environment);
  const services = props.services.map(asService);
  const resources = props.resources.map(asResource);
  const state: DashboardState = {
    services,
    resources,
    backups: list<DashboardRecord>(dashboard.backups).map(asBackup),
    gitConnections: list<DashboardRecord>(dashboard.gitConnections).map((item) => ({
      id: text(item.id),
      serviceId: text(item.serviceId),
      repositoryId: typeof item.repositoryId === "number" ? item.repositoryId : undefined,
      branch: text(item.branch) || undefined,
      watchPaths: list<string>(item.watchPaths),
      autoDeploy: item.autoDeploy !== false,
      previews: item.previews !== false,
    })),
    localHttpsPort: typeof dashboard.localHttpsPort === "number" ? dashboard.localHttpsPort : undefined,
  };
  const selected =
    props.item && props.services.some((item) => item.id === props.item?.id)
      ? asService(props.item)
      : props.item
        ? asResource(props.item)
        : null;
  const drafts: Record<string, ServiceDraft> = Object.fromEntries(
    Object.entries(props.drafts).map(([id, draft]) => [
      id,
      {
        bindings: draft.bindings,
        links: draft.links,
        rpcBindings: draft.rpcBindings as Record<string, RpcBinding>,
      },
    ]),
  );
  return (
    <InspectorView
      data={state}
      environment={environment}
      selected={selected}
      drafts={drafts}
      onDraftsChange={(next) => {
        const ids = new Set([...Object.keys(props.drafts), ...Object.keys(next)]);
        for (const id of ids)
          props.onDraftChange(
            id,
            next[id]
              ? { bindings: next[id].bindings, links: next[id].links, rpcBindings: next[id].rpcBindings }
              : null,
          );
      }}
      onClose={props.onClose}
      onRefresh={props.refresh}
      onSelectEnvironment={props.onSelectEnvironment}
      onToast={props.toast}
      onConnectMode={(service) => {
        if (service) props.onConnect(service as unknown as DashboardRecord);
      }}
      onOpenGitHubApp={(service) => props.onOpenGit(service as unknown as DashboardRecord)}
      onOpenService={(service) => props.onOpenService(service as unknown as DashboardRecord)}
      initialTab={props.initialTab}
      initialRpcAlias={props.initialRpcAlias}
    />
  );
}

export function ServiceModal({
  environment,
  resources,
  service,
  draft,
  initialSource,
  open,
  close,
  onRefresh,
  onToast,
}: {
  environment: DashboardRecord;
  resources: DashboardRecord[];
  service?: DashboardRecord;
  draft?: {
    bindings: Record<string, string>;
    links: Record<string, string>;
    rpcBindings: Record<string, unknown>;
  };
  initialSource?: "git" | "image";
  open: boolean;
  close: () => void;
  onRefresh: () => Promise<void>;
  onToast: (message: string, error?: boolean) => void;
}) {
  return (
    <ServiceEditorDialog
      environment={asEnvironment(environment)}
      service={service ? asService(service) : undefined}
      resources={resources.map(asResource)}
      draft={
        draft
          ? {
              bindings: draft.bindings,
              links: draft.links,
              rpcBindings: draft.rpcBindings as Record<string, RpcBinding>,
            }
          : undefined
      }
      initialSource={initialSource}
      open={open}
      onClose={close}
      onRefresh={onRefresh}
      onToast={onToast}
      embedded
    />
  );
}

export function GitModal({
  service,
  close,
  refresh,
  toast,
}: {
  service: DashboardRecord;
  close: () => void;
  refresh: () => Promise<void>;
  toast: (message: string, error?: boolean) => void;
}) {
  const item = asService(service);
  const [repositoryId, setRepositoryId] = useState("");
  const [branch, setBranch] = useState("main");
  const [secret] = useState(() =>
    Array.from(crypto.getRandomValues(new Uint8Array(32)), (value) =>
      value.toString(16).padStart(2, "0"),
    ).join(""),
  );
  const [autoDeploy, setAutoDeploy] = useState(true);
  const [previews, setPreviews] = useState(true);
  const repo = item.git?.url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/);
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    try {
      const result = await api<{ webhookPath?: string }>("/git/connections", {
        method: "POST",
        body: {
          serviceId: item.id,
          repositoryId: Number(repositoryId),
          branch,
          secret,
          autoDeploy,
          previews,
        },
      });
      toast(`連携を保存しました。Webhook URL ${result.webhookPath ?? "を確認してください"}`);
      close();
      await refresh();
    } catch (error) {
      toast(message(error), true);
    }
  };
  const lookup = () => {
    if (!repo) {
      toast("公開GitHub URLだけ取得できます", true);
      return;
    }
    void fetch(
      `https://api.github.com/repos/${encodeURIComponent(repo[1])}/${encodeURIComponent(repo[2].replace(/\.git$/, ""))}`,
      { headers: { Accept: "application/vnd.github+json" } },
    )
      .then(async (response) => {
        if (!response.ok) throw new Error("GitHubでリポジトリを取得できません");
        const result = (await response.json()) as { id: number };
        setRepositoryId(String(result.id));
        toast("repository IDを取得しました");
      })
      .catch((error: unknown) => toast(message(error), true));
  };
  return (
    <>
      <p className="kicker">GITHUB AUTOMATION</p>
      <h2>{item.name} を連携</h2>
      <p>pushで固定されたcommitをデプロイし、PRごとにPreview環境を作れます。</p>
      <form id="git-form" onSubmit={save}>
        <label>
          GitHub repository ID <span>数値</span>
          <div className="inline-input">
            <input
              inputMode="numeric"
              value={repositoryId}
              onChange={(event) => setRepositoryId(event.target.value)}
              required
            />
            <button type="button" className="tiny" onClick={lookup}>
              GitHubから取得
            </button>
          </div>
        </label>
        <label>
          Branch
          <input value={branch} onChange={(event) => setBranch(event.target.value)} required />
        </label>
        <label>
          Webhook secret
          <div className="inline-input">
            <input value={secret} readOnly />
            <button
              type="button"
              className="tiny"
              onClick={() =>
                void navigator.clipboard
                  .writeText(secret)
                  .then(() => toast("Webhook secretをコピーしました"))
                  .catch(() => toast("コピーできませんでした", true))
              }
            >
              コピー
            </button>
          </div>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={autoDeploy}
            onChange={(event) => setAutoDeploy(event.target.checked)}
          />
          mainへのpushで自動デプロイ
        </label>
        <label className="check">
          <input type="checkbox" checked={previews} onChange={(event) => setPreviews(event.target.checked)} />
          PRごとにPreviewを作成
        </label>
        <button className="button primary">連携を保存</button>
      </form>
    </>
  );
}
