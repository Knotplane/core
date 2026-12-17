import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ButtonHTMLAttributes, FormEvent, ReactNode } from "react";
import { api } from "./api";
import {
  AiPanel,
  ConfigPanel,
  EventsPanel,
  MediaPanel,
  RoutesPanel,
} from "./PlatformExtensions";

type RecordValue = Record<string, any>;
type Props = {
  projectId: string | null;
  environmentId: string | null;
  tab: string | null;
  onTab: (tab: string | null) => void;
  onRefresh: () => void;
  toast: (message: string, error?: boolean) => void;
};
type Group = {
  id: string;
  name: string;
  expiresAt?: number | null;
  pinned?: boolean;
};
type Dialog = { kind: string; value?: RecordValue } | null;
type Approval = {
  domain: string;
  action: string;
  body: RecordValue;
  approval: RecordValue;
  scope: string;
  resolve: (result: RecordValue) => void;
  reject: (reason: unknown) => void;
} | null;
type TrafficBucket = {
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
type TrafficEvent = {
  minute: number;
  kind: "request_spike" | "many_403" | "many_429" | "many_5xx";
  count: number;
};
type TrafficData = {
  serviceId: string;
  from: number;
  until: number;
  lastCollectedAt: number | null;
  state: "waiting" | "ok" | "partial" | "unavailable";
  buckets: TrafficBucket[];
  events: TrafficEvent[];
};

class ApprovalCancelled extends Error {
  constructor() {
    super("承認を取り消しました");
    this.name = "ApprovalCancelled";
  }
}

const approvalCancelled = (reason: unknown) =>
  reason instanceof Error && reason.name === "ApprovalCancelled";

const tabs = [
  ["overview", "運用"],
  ["observability", "監視"],
  ["team", "チーム"],
  ["routes", "Route"],
  ["config", "Config"],
  ["media", "Media"],
  ["events", "Events"],
  ["ai", "AI"],
  ["data", "データ"],
  ["automation", "自動化"],
  ["runtime", "実行"],
  ["recovery", "復旧"],
  ["scale", "公開"],
] as const;
const names = new Set<string>(tabs.map(([id]) => id));
const array = <T,>(
  value: unknown,
): T[] => (Array.isArray(value) ? (value as T[]) : []);
export const platformScope = (
  projectId: string | null,
  environmentId: string | null,
  groupId: string | null,
) =>
  `${projectId ?? ""}:${environmentId ?? ""}:${groupId ?? environmentId ?? ""}`;
const json = (value: FormDataEntryValue | null, label: string) => {
  try {
    return JSON.parse(String(value ?? "{}"));
  } catch {
    throw new Error(`${label} はJSON形式で入力してください`);
  }
};
const encoded = (value: FormDataEntryValue | null) =>
  btoa(unescape(encodeURIComponent(String(value ?? ""))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const when = (value?: number | null) =>
  value
    ? new Date(Number(value)).toLocaleString("ja-JP", {
      dateStyle: "short",
      timeStyle: "short",
    })
    : "期限なし";
const namePattern = "[a-z][a-z0-9-]{0,62}";

function Card(
  { title, hint, children, className = "" }: {
    title: string;
    hint: string;
    children: ReactNode;
    className?: string;
  },
) {
  return (
    <section className={`platform-card ${className}`.trim()}>
      <h3>{title}</h3>
      <p>{hint}</p>
      {children}
    </section>
  );
}
function Empty({ children }: { children: ReactNode }) {
  return <p className="platform-empty">{children}</p>;
}
function Button(
  { children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>,
) {
  return (
    <button type="button" className="quiet" {...props}>
      {children}
    </button>
  );
}
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label>
      {label}
      {children}
    </label>
  );
}

function SelectOptions({ items }: { items: RecordValue[] }) {
  return (
    <>
      {items.map((item) => (
        <option key={item.id} value={item.id}>
          {item.name ?? item.id}
        </option>
      ))}
    </>
  );
}

function List({
  items,
  kind,
  sitesUrl,
  onResource,
  onSnapshot,
}: {
  items: RecordValue[];
  kind: string;
  sitesUrl?: string;
  onResource?: (item: RecordValue, kind: string) => void;
  onSnapshot?: (item: RecordValue) => void;
}) {
  if (!items.length) return <Empty>まだありません。</Empty>;
  return (
    <ul className="platform-list">
      {items.map((item) => {
        const published = kind === "sites" && sitesUrl && item.urlPath
          ? new URL(item.urlPath, sitesUrl).toString()
          : null;
        return (
          <li key={item.id ?? item.name}>
            <div>
              <strong>{item.name ?? item.id}</strong>
              <small>{item.status ?? item.id}</small>
            </div>
            <div>
              {published
                ? (
                  <a target="_blank" rel="noreferrer" href={published}>
                    公開URL
                  </a>
                )
                : null}
              {kind === "snapshots"
                ? (
                  <Button onClick={() => onSnapshot?.(item)}>
                    別Groupへ復元
                  </Button>
                )
                : ["databases", "documents", "buckets", "sites", "queues"]
                    .includes(kind)
                ? (
                  <Button onClick={() => onResource?.(item, kind)}>
                    {kind === "queues" ? "選択" : "追加"}
                  </Button>
                )
                : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function S3Storage({
  items,
  invoke,
  done,
}: {
  items: RecordValue[];
  invoke: (
    domain: string,
    action: string,
    body?: RecordValue,
    includeGroup?: boolean,
  ) => Promise<RecordValue | null>;
  done: (message?: string) => Promise<void>;
}) {
  const [storeId, setStoreId] = useState("");
  const [objects, setObjects] = useState<RecordValue[]>([]);
  const [error, setError] = useState("");
  const selected = items.find((item) => String(item.id) === storeId) ??
    items[0] ?? null;
  const request = async (work: () => Promise<void>) => {
    setError("");
    try {
      await work();
    } catch (reason) {
      if (approvalCancelled(reason)) return;
      setError(
        reason instanceof Error
          ? reason.message
          : "Object Storageを操作できませんでした",
      );
    }
  };
  const listObjects = async (id: string) => {
    const result = await invoke("s3", "listObjects", { storeId: id });
    setObjects(array<RecordValue>(result?.objects));
  };
  useEffect(() => {
    if (!selected) {
      setObjects([]);
      return;
    }
    void request(() => listObjects(String(selected.id)));
  }, [selected?.id]);
  return (
    <Card
      title="S3 Object Storage"
      hint="バイナリを短命の署名URLで直接転送します。署名URLやProviderの認証情報は画面に保存しません。"
    >
      {items.length
        ? (
          <ul className="platform-list">
            {items.map((item) => (
              <li key={String(item.id)}>
                <div>
                  <strong>{String(item.name)}</strong>
                  <small>
                    {item.backend === "s3" ? "External S3" : "Local"} /{" "}
                    {formatBytes(Number(item.usedBytes ?? 0))} /{" "}
                    {formatBytes(Number(item.quotaBytes ?? 0))}{" "}
                    {item.versioning ? "/ versioning" : ""}
                  </small>
                </div>
                <Button onClick={() => setStoreId(String(item.id))}>
                  選択
                </Button>
              </li>
            ))}
          </ul>
        )
        : <Empty>Object Storeはまだありません。</Empty>}
      {selected
        ? (
          <>
            <Form
              label="アップロード"
              submit={async (form) => {
                const file = form.get("file");
                const key = String(form.get("key") ?? "").trim();
                if (!(file instanceof File) || !file.size) {
                  throw new Error("アップロードするファイルを選択してください");
                }
                if (!key) throw new Error("Object keyを入力してください");
                const signed = await invoke("s3", "presign", {
                  storeId: selected.id,
                  operation: "put",
                  key,
                });
                const url = String(signed?.url ?? signed?.urlPath ?? "");
                if (!url) {
                  throw new Error(
                    "アップロードURLを作成できませんでした",
                  );
                }
                const response = await fetch(url, {
                  method: String(signed?.method ?? "PUT"),
                  body: file,
                  headers: {
                    "content-type": file.type || "application/octet-stream",
                  },
                });
                if (!response.ok) {
                  throw new Error("アップロードが拒否されました");
                }
                await done("ファイルをアップロードしました");
                await listObjects(String(selected.id));
              }}
            >
              <Field label="Object key">
                <input name="key" required placeholder="uploads/photo.png" />
              </Field>
              <Field label="ファイル">
                <input name="file" type="file" required />
              </Field>
            </Form>
            <ul className="platform-list" aria-label="Object一覧">
              {objects.length
                ? objects.map((object) => (
                  <li key={String(object.key)}>
                    <div>
                      <strong>{String(object.key)}</strong>
                      <small>
                        {formatBytes(Number(object.size ?? 0))} / {String(
                          object.contentType ?? "application/octet-stream",
                        )}
                      </small>
                    </div>
                    <div>
                      <Button
                        onClick={() =>
                          void request(async () => {
                            const signed = await invoke("s3", "presign", {
                              storeId: selected.id,
                              operation: "get",
                              key: object.key,
                            });
                            const url = String(
                              signed?.url ?? signed?.urlPath ?? "",
                            );
                            if (!url) {
                              throw new Error(
                                "ダウンロードURLを作成できませんでした",
                              );
                            }
                            window.open(url, "_blank", "noopener,noreferrer");
                          })}
                      >
                        開く
                      </Button>
                      <Button
                        onClick={() =>
                          void request(async () => {
                            const signed = await invoke("s3", "presign", {
                              storeId: selected.id,
                              operation: "delete",
                              key: object.key,
                            });
                            const url = String(
                              signed?.url ?? signed?.urlPath ?? "",
                            );
                            if (!url) {
                              throw new Error("削除URLを作成できませんでした");
                            }
                            const response = await fetch(url, {
                              method: String(signed?.method ?? "DELETE"),
                            });
                            if (!response.ok) {
                              throw new Error("削除が拒否されました");
                            }
                            await done("Objectを削除しました");
                            await listObjects(String(selected.id));
                          })}
                      >
                        削除
                      </Button>
                    </div>
                  </li>
                ))
                : (
                  <li>
                    <Empty>Objectはまだありません。</Empty>
                  </li>
                )}
            </ul>
          </>
        )
        : null}
      <Form
        label="Storeを作成"
        submit={async (form) => {
          const endpoint = String(form.get("endpoint") ?? "").trim();
          const providerFields = [
            endpoint,
            String(form.get("bucket") ?? "").trim(),
            String(form.get("accessKeyId") ?? "").trim(),
            String(form.get("secretAccessKey") ?? ""),
          ];
          if (
            providerFields.some(Boolean) &&
            providerFields.some((value) => !value)
          ) {
            throw new Error(
              "External S3を使う場合はendpoint、bucket、access key、secret keyをすべて入力してください",
            );
          }
          await invoke("s3", "create", {
            name: form.get("name"),
            quotaBytes: Number(form.get("quotaMb")) * 1024 * 1024,
            versioning: form.get("versioning") === "on",
            ...(endpoint
              ? {
                provider: {
                  endpoint,
                  bucket: form.get("bucket"),
                  prefix: form.get("prefix"),
                  region: form.get("region") || "us-east-1",
                  accessKeyId: form.get("accessKeyId"),
                  secretAccessKey: form.get("secretAccessKey"),
                },
              }
              : {}),
          });
          await done("Object Storeを作成しました");
        }}
      >
        <Field label="名前">
          <input
            name="name"
            required
            pattern={namePattern}
            placeholder="assets"
          />
        </Field>
        <Field label="容量 (MB)">
          <input
            name="quotaMb"
            type="number"
            min="1"
            max="1048576"
            defaultValue="128"
            required
          />
        </Field>
        <label className="check">
          <input
            name="versioning"
            type="checkbox"
            defaultChecked
          />Versioningを有効にする
        </label>
        <details>
          <summary>External S3 provider（任意）</summary>
          <Field label="Endpoint">
            <input
              name="endpoint"
              type="url"
              placeholder="https://objects.example.net"
            />
          </Field>
          <Field label="Bucket">
            <input name="bucket" placeholder="tenant-assets" />
          </Field>
          <Field label="Prefix">
            <input name="prefix" placeholder="application/" />
          </Field>
          <Field label="Region">
            <input name="region" placeholder="ap-northeast-1" />
          </Field>
          <Field label="Access key">
            <input name="accessKeyId" autoComplete="off" />
          </Field>
          <Field label="Secret key">
            <input name="secretAccessKey" type="password" autoComplete="off" />
          </Field>
        </details>
      </Form>
      {error ? <p className="platform-inline-error">{error}</p> : null}
    </Card>
  );
}

function Form({
  children,
  submit,
  label = "作成",
}: {
  children: ReactNode;
  submit: (form: FormData) => Promise<void>;
  label?: string;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    setBusy(true);
    setError("");
    try {
      await submit(new FormData(form));
      form.reset();
    } catch (reason) {
      if (approvalCancelled(reason)) return;
      setError(reason instanceof Error ? reason.message : "処理に失敗しました");
    } finally {
      form.querySelectorAll<HTMLInputElement>('input[type="password"]')
        .forEach((input) => {
          input.value = "";
        });
      setBusy(false);
    }
  };
  return (
    <form className="platform-form" onSubmit={onSubmit}>
      {children}
      <button className="button primary" disabled={busy}>
        {busy ? "処理中…" : label}
      </button>
      <output aria-live="polite">{error}</output>
    </form>
  );
}

function Modal(
  { children, close }: { children: ReactNode; close: () => void },
) {
  return (
    <div
      id="platform-modal"
      className="platform-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.currentTarget === event.target) close();
      }}
    >
      <section className="platform-modal" role="dialog" aria-modal="true">
        {children}
      </section>
    </div>
  );
}

export function Platform(
  { projectId, environmentId, tab, onTab, onRefresh, toast }: Props,
) {
  const [state, setState] = useState<RecordValue | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupId, setGroupId] = useState<string | null>(null);
  const [items, setItems] = useState<Record<string, RecordValue[]>>({});
  const [modal, setModal] = useState<Dialog>(null);
  const [approval, setApproval] = useState<Approval>(null);
  const [approving, setApproving] = useState(false);
  const [team, setTeam] = useState<RecordValue | null>(null);
  const [teamError, setTeamError] = useState("");
  const [observability, setObservability] = useState<
    { metrics: string; events: RecordValue[] } | null
  >(null);
  const [observabilityError, setObservabilityError] = useState("");
  const [trafficServiceId, setTrafficServiceId] = useState("");
  const [trafficMinutes, setTrafficMinutes] = useState<60 | 1440>(60);
  const [traffic, setTraffic] = useState<TrafficData | null>(null);
  const [trafficError, setTrafficError] = useState("");
  const [trafficLoading, setTrafficLoading] = useState(false);
  const [leases, setLeases] = useState<RecordValue[]>([]);
  const [queueId, setQueueId] = useState<string | null>(null);
  const [reloadGeneration, setReloadGeneration] = useState(0);
  const activeTab = tab && names.has(tab) ? tab : "overview";
  const environmentScope = `${projectId ?? ""}:${environmentId ?? ""}`;
  const scope = platformScope(projectId, environmentId, groupId);
  const latestEnvironmentScope = useRef(environmentScope);
  const latestScope = useRef(scope);
  const itemsScope = useRef(scope);
  const listRequests = useRef(new Map<string, Promise<RecordValue[]>>());
  const pendingApproval = useRef<Approval>(null);
  const trafficRequest = useRef(0);
  latestEnvironmentScope.current = environmentScope;
  latestScope.current = scope;
  const environment = useMemo(
    () =>
      array<RecordValue>(state?.environments).find(
        (item) => item.id === environmentId && item.projectId === projectId,
      ) ?? null,
    [state, environmentId, projectId],
  );
  const grouped = Boolean(environment && groupId && groupId !== environment.id);
  const trafficServices = useMemo(
    () => array<RecordValue>(state?.services).filter((service) =>
      service.projectId === projectId && service.environmentId === environmentId &&
      service.kind === "web" && array<unknown>(service.domains).length > 0
    ),
    [environmentId, projectId, state],
  );

  const refresh = useCallback(async () => {
    if (!projectId || !environmentId) return;
    const requestedEnvironmentScope = `${projectId}:${environmentId}`;
    const next = await api<RecordValue>("/state");
    if (latestEnvironmentScope.current !== requestedEnvironmentScope) {
      return false;
    }
    const current = array<RecordValue>(next.environments).find(
      (item) => item.id === environmentId && item.projectId === projectId,
    );
    if (!current) throw new Error("選択した環境が見つかりません");
    const result = await api<RecordValue>("/platform/groups/list", {
      method: "POST",
      body: { environmentId: current.id },
    });
    if (latestEnvironmentScope.current !== requestedEnvironmentScope) {
      return false;
    }
    const nextGroups = [
      { id: current.id, name: "環境共通", pinned: true },
      ...array<Group>(result.groups),
    ];
    setState(next);
    setGroups(nextGroups);
    setGroupId((
      old,
    ) => (nextGroups.some((group) => group.id === old) ? old : current.id));
    return true;
  }, [environmentId, projectId]);

  useEffect(() => {
    if (tab) void refresh().catch((error) => toast(error.message, true));
  }, [tab, refresh, toast]);
  useEffect(() => {
    if (activeTab !== "team" || !tab) return;
    let active = true;
    void api<RecordValue>("/team")
      .then((result) => {
        if (active) {
          setTeam(result);
          setTeamError("");
        }
      })
      .catch((error) => {
        if (active) {
          setTeamError(
            error instanceof Error
              ? error.message
              : "チーム情報を読み込めませんでした",
          );
        }
      });
    return () => {
      active = false;
    };
  }, [activeTab, reloadGeneration, tab]);
  useEffect(() => {
    if (activeTab !== "observability" || !tab) return;
    let active = true;
    void Promise.all([
      api<string>("/observability/metrics"),
      api<RecordValue>("/observability/audit?limit=30"),
    ])
      .then(([metrics, audit]) => {
        if (active) {
          setObservability({
            metrics,
            events: array<RecordValue>(audit.events),
          });
          setObservabilityError("");
        }
      })
      .catch((error) => {
        if (active) {
          setObservability(null);
          setObservabilityError(
            error instanceof Error
              ? error.message
              : "監視情報を読み込めませんでした",
          );
        }
      });
    return () => {
      active = false;
    };
  }, [activeTab, reloadGeneration, tab]);
  useEffect(() => {
    setTrafficServiceId((current) =>
      trafficServices.some((service) => String(service.id) === current)
        ? current
        : String(trafficServices[0]?.id ?? ""),
    );
  }, [trafficServices]);
  useEffect(() => {
    if (activeTab !== "observability" || !tab || !trafficServiceId) {
      setTraffic(null);
      setTrafficError("");
      setTrafficLoading(false);
      return;
    }
    const request = ++trafficRequest.current;
    const controller = new AbortController();
    setTraffic(null);
    setTrafficError("");
    setTrafficLoading(true);
    void api<TrafficData>(
      `/observability/traffic?serviceId=${encodeURIComponent(trafficServiceId)}&minutes=${trafficMinutes}`,
      { signal: controller.signal },
    )
      .then((result) => {
        if (trafficRequest.current !== request || result.serviceId !== trafficServiceId) return;
        setTraffic(result);
      })
      .catch((reason) => {
        if (controller.signal.aborted || trafficRequest.current !== request) return;
        setTraffic(null);
        setTrafficError(
          reason instanceof Error ? reason.message : "アクセス解析を読み込めませんでした",
        );
      })
      .finally(() => {
        if (trafficRequest.current === request) setTrafficLoading(false);
      });
    return () => controller.abort();
  }, [activeTab, reloadGeneration, tab, trafficMinutes, trafficServiceId]);
  useEffect(() => {
    pendingApproval.current?.reject(new ApprovalCancelled());
    pendingApproval.current = null;
    itemsScope.current = scope;
    listRequests.current.clear();
    setItems({});
    setLeases([]);
    setQueueId(null);
    setModal(null);
    setApproval(null);
    setApproving(false);
  }, [scope]);

  const base = useCallback(
    (includeGroup = true) => {
      if (!environment) throw new Error("Canvasで環境を選択してください");
      return {
        environmentId: environment.id,
        ...(includeGroup && groupId && groupId !== environment.id
          ? { groupId }
          : {}),
      };
    },
    [environment, groupId],
  );
  const invoke = useCallback(
    async (
      domain: string,
      action = "list",
      input: RecordValue = {},
      includeGroup = true,
    ) => {
      const requestedScope = scope;
      const body = { ...base(includeGroup), ...input };
      const result = await api<RecordValue>(`/platform/${domain}/${action}`, {
        method: "POST",
        body,
      });
      if (result.approvalRequired) {
        if (latestScope.current !== requestedScope) {
          throw new ApprovalCancelled();
        }
        if (pendingApproval.current) {
          throw new Error("別の承認を処理しています");
        }
        return await new Promise<RecordValue>((resolve, reject) => {
          const pending = {
            domain,
            action,
            body,
            approval: result.approval,
            scope: requestedScope,
            resolve,
            reject,
          };
          pendingApproval.current = pending;
          setApproval(pending);
        });
      }
      return result;
    },
    [base, scope],
  );
  const load = useCallback(
    async (domain: string) => {
      const requestedScope = scope;
      if (
        itemsScope.current === requestedScope && items[domain] !== undefined
      ) return items[domain];
      const requestKey = `${requestedScope}:${domain}`;
      const existing = listRequests.current.get(requestKey);
      if (existing) return existing;
      let request: Promise<RecordValue[]>;
      // The compact usage/list response is kept for older clients. The
      // operations panel opts into the redacted detailed report so an owner
      // can see what is measured without ever receiving source, inputs, or
      // runtime output.
      const input = domain === "usage" ? { detail: true, limit: 20 } : {};
      request = invoke(domain, "list", input).then((result) => {
        const values = ["grants", "pitr", "usage"].includes(domain)
          ? result ? [result] : []
          : domain === "s3"
          ? array<RecordValue>(result?.stores)
          : ["access", "rate-limits", "http-cache"].includes(domain)
          ? array<RecordValue>(result?.policies)
          : domain === "ai-gateway"
          ? array<RecordValue>(result?.bindings)
          : domain === "vectors"
          ? array<RecordValue>(result?.indexes)
          : ["streams", "pipelines"].includes(domain)
          ? array<RecordValue>(result?.[domain])
          : array<RecordValue>(result?.[domain] ?? result);
        if (
          latestScope.current === requestedScope &&
          listRequests.current.get(requestKey) === request
        ) {
          setItems((old) => ({ ...old, [domain]: values }));
        }
        return values;
      });
      listRequests.current.set(requestKey, request);
      try {
        return await request;
      } finally {
        if (listRequests.current.get(requestKey) === request) {
          listRequests.current.delete(requestKey);
        }
      }
    },
    [invoke, items, scope],
  );
  const done = useCallback(
    async (message = "保存しました", error = false) => {
      const requestedScope = scope;
      if (latestScope.current !== requestedScope) return;
      toast(message, error);
      if (error) return;
      setModal(null);
      listRequests.current.clear();
      setItems({});
      setReloadGeneration((current) => current + 1);
      const refreshed = await refresh();
      if (refreshed && latestScope.current === requestedScope) onRefresh();
    },
    [onRefresh, refresh, scope, toast],
  );
  const resourceList = array<RecordValue>(state?.resources).filter(
    (item) => item.environmentId === environment?.id,
  );
  const services = array<RecordValue>(state?.services).filter(
    (item) => item.environmentId === environment?.id,
  );

  useEffect(() => {
    if (!tab || !environment) return;
    const domains: Record<string, string[]> = {
      overview: grouped ? ["snapshots", "grants", "plugins"] : [],
      data: grouped ? ["databases", "documents", "buckets", "sites", "s3"] : [],
      routes: grouped ? ["access", "rate-limits", "http-cache"] : [],
      config: grouped ? ["secrets", "flags"] : [],
      media: grouped ? ["s3"] : [],
      events: grouped ? ["streams", "pipelines", "documents", "buckets"] : [],
      ai: grouped ? ["ai-gateway", "vectors"] : [],
      automation: [
        "queues",
        "cron",
        "mail",
        "actors",
        "workflows",
        "templates",
      ],
      runtime: grouped
        ? ["workers", "sessions", "usage", "bindings", "documents", "app-tools"]
        : [],
      recovery: ["policies", "pitr", ...(grouped ? ["snapshots"] : [])],
      scale: ["scale"],
    };
    for (const domain of domains[activeTab] ?? []) {
      void load(domain).catch((error) => toast(error.message, true));
    }
  }, [activeTab, environment, grouped, groupId, load, reloadGeneration, toast]);

  if (!tab) return null;
  if (!projectId || !environmentId) {
    return (
      <>
        <aside id="platform-drawer" className="platform-drawer">
          <DrawerHeader
            active={activeTab}
            onTab={onTab}
            close={() => onTab(null)}
          />
          <div className="platform-body">
            <Empty>Canvasで環境を選択してください。</Empty>
          </div>
        </aside>
        <div
          id="platform-shade"
          className="platform-shade"
          onClick={() => onTab(null)}
        />
      </>
    );
  }
  const group = groups.find((item) => item.id === groupId);
  const needGroup = (feature: string) => (
    <section className="platform-requires-group">
      <h3>{feature}にはResource Groupが必要です</h3>
      <p>
        環境内のサービス通信は共有のまま、データ・実行・権限の寿命だけをGroupで管理します。
      </p>
      <button
        className="button primary"
        onClick={() => setModal({ kind: "group" })}
      >
        Groupを作成
      </button>
    </section>
  );
  const groupBar = (
    <section className="platform-group">
      <div>
        <span>共有プライベートネットワーク</span>
        <strong>{environment?.name}</strong>
        <small>
          {grouped
            ? "同じ環境のサービスは、どこからでも名前で参照できます。Groupは寿命と権限の管理単位です。"
            : "環境共通の設定を表示しています。データや実行を作るにはResource Groupを選択します。"}
        </small>
      </div>
      <Field label="Group">
        <select
          value={groupId ?? ""}
          onChange={(event) => {
            setGroupId(event.target.value);
          }}
        >
          <SelectOptions items={groups} />
        </select>
      </Field>
      <Button onClick={() => setModal({ kind: "group" })}>＋ Group</Button>
      <small>{group?.pinned ? "環境共通" : when(group?.expiresAt)}</small>
    </section>
  );

  let content: ReactNode;
  if (activeTab === "overview") {
    content = !grouped
      ? (
        needGroup("Snapshot、Capability、Plugin")
      )
      : (
        <div className="platform-grid">
          <Card
            title="Snapshot"
            hint="Groupの状態を保存し、別の新しいGroupに復元できます。"
          >
            <List
              items={items.snapshots ?? []}
              kind="snapshots"
              onSnapshot={(item) =>
                setModal({ kind: "snapshot-restore", value: item })}
            />
            <Form
              label="Snapshotを作成"
              submit={async (form) => {
                await invoke("snapshots", "create", {
                  ttlMs: Number(form.get("ttl")),
                });
                await done();
              }}
            >
              <Field label="保持">
                <select name="ttl" defaultValue="86400000">
                  <option value="86400000">1日</option>
                  <option value="604800000">7日</option>
                </select>
              </Field>
            </Form>
          </Card>
          <Card
            title="Capability"
            hint="発行したトークンは画面に保存・再表示しません。"
          >
            {(items.grants?.[0]?.capabilities ?? items.grants ?? []).length
              ? (
                <ul className="platform-list">
                  {array<RecordValue>(
                    items.grants?.[0]?.capabilities ?? items.grants,
                  ).map((item) => (
                    <li key={item.id}>
                      <div>
                        <strong>{item.audience}</strong>
                        <small>
                          {array<string>(item.operations).join(", ")} /{" "}
                          {when(item.expiresAt)}
                        </small>
                      </div>
                      <Button
                        onClick={async () => {
                          await invoke("grants", "revoke", { id: item.id });
                          await done("Capabilityを無効化しました");
                        }}
                      >
                        無効化
                      </Button>
                    </li>
                  ))}
                </ul>
              )
              : <Empty>追加のCapabilityはありません。</Empty>}
            <Form
              label="発行"
              submit={async (form) => {
                const result = await invoke("grants", "issue", {
                  audience: form.get("audience"),
                  operations: [form.get("operation")],
                  expiresAt: Date.now() + Number(form.get("hours")) * 3_600_000,
                });
                if (result?.token) setModal({ kind: "token", value: result });
                else await done();
              }}
            >
              <Field label="利用者">
                <input
                  name="audience"
                  required
                  pattern={namePattern}
                  placeholder="deploy-bot"
                />
              </Field>
              <Field label="許可">
                <select name="operation">
                  <option>queues.send</option>
                  <option>documents.get</option>
                  <option>buckets.get</option>
                </select>
              </Field>
              <Field label="有効時間">
                <select name="hours">
                  <option value="1">1時間</option>
                  <option value="24">24時間</option>
                </select>
              </Field>
            </Form>
          </Card>
          <Card title="Plugin / MCP" hint="環境で利用できる拡張を確認します。">
            <List items={items.plugins ?? []} kind="plugins" />
          </Card>
        </div>
      );
  } else if (activeTab === "data") {
    content = !grouped
      ? (
        needGroup("Database、Document、Bucket、Static Site")
      )
      : (
        <div className="platform-grid">
          {[
            ["databases", "Database", "SQLは型付きの行操作だけで管理します。"],
            ["documents", "Document", "key / JSONの安全な読み書き。"],
            ["buckets", "Bucket", "値をkey単位で扱います。"],
            ["sites", "Static Site", "HTMLを公開して専用URLを開けます。"],
          ].map(([domain, title, hint]) => (
            <Card key={domain} title={title} hint={hint}>
              <List
                items={items[domain] ?? []}
                kind={domain}
                sitesUrl={state?.sitesUrl}
                onResource={(value, kind) =>
                  setModal({ kind: `resource-${kind}`, value })}
              />
              <Form
                submit={async (form) => {
                  await invoke(domain, "create", { name: form.get("name") });
                  await done();
                }}
              >
                <Field label="名前">
                  <input
                    name="name"
                    required
                    pattern={namePattern}
                    placeholder={domain === "sites" ? "landing" : "app-data"}
                  />
                </Field>
              </Form>
            </Card>
          ))}
          <S3Storage items={items.s3 ?? []} invoke={invoke} done={done} />
        </div>
      );
  } else if (activeTab === "routes") {
    content = !grouped
      ? needGroup("Route access、Rate limit、HTTP cache")
      : (
        <RoutesPanel
          items={items}
          services={services}
          invoke={invoke}
          done={done}
        />
      );
  } else if (activeTab === "config") {
    content = !grouped ? needGroup("Secrets、Feature flags") : (
      <ConfigPanel
        items={items}
        services={services}
        invoke={invoke}
        done={done}
      />
    );
  } else if (activeTab === "media") {
    content = !grouped
      ? needGroup("画像変換、Screenshot、PDF")
      : <MediaPanel stores={items.s3 ?? []} invoke={invoke} done={done} />;
  } else if (activeTab === "events") {
    content = !grouped
      ? needGroup("Streams、Pipelines、Analytics")
      : (
        <EventsPanel
          items={items}
          resources={[
            ...(items.documents ?? []).map((item) => ({
              ...item,
              domain: "documents",
            })),
            ...(items.buckets ?? []).map((item) => ({
              ...item,
              domain: "buckets",
            })),
          ]}
          invoke={invoke}
          done={done}
        />
      );
  } else if (activeTab === "ai") {
    content = !grouped
      ? needGroup("AI Gateway、Vector search")
      : <AiPanel items={items} invoke={invoke} done={done} />;
  } else if (activeTab === "team") {
    content = (
      <Team
        team={team}
        error={teamError}
        projects={array<RecordValue>(state?.projects)}
        environments={array<RecordValue>(state?.environments)}
        currentEnvironment={environment}
        invite={(body) =>
          api<RecordValue>("/team/invitations", { method: "POST", body })}
        revoke={(id) => api(`/team/invitations/${id}`, { method: "DELETE" })}
        revokeMember={(member) =>
          api(`/team/members/${member.id}`, {
            method: "DELETE",
            body: {
              projectId: member.projectId,
              environmentId: member.environmentId ?? null,
            },
          })}
        issued={(result) =>
          setModal({ kind: "invitation-token", value: result })}
        done={done}
      />
    );
  } else if (activeTab === "observability") {
    content = (
      <div className="platform-grid platform-observability">
        <Observability
          data={observability}
          error={observabilityError}
          exportMetrics={async () => {
            const result = await api<RecordValue>(
              "/observability/metrics/export",
              { method: "POST", body: {} },
            );
            await done(
              `${Number(result.exported ?? 0)}件のメトリクスを送信しました`,
            );
          }}
        />
        <TrafficAnalytics
          services={trafficServices}
          serviceId={trafficServiceId}
          minutes={trafficMinutes}
          data={traffic}
          error={trafficError}
          loading={trafficLoading}
          setServiceId={setTrafficServiceId}
          setMinutes={setTrafficMinutes}
          retry={() => setReloadGeneration((generation) => generation + 1)}
        />
      </div>
    );
  } else if (activeTab === "automation") {
    content = (
      <Automation
        items={items}
        queueId={queueId}
        leases={leases}
        setQueueId={setQueueId}
        setLeases={setLeases}
        invoke={invoke}
        done={done}
      />
    );
  } else if (activeTab === "runtime") {
    content = !grouped
      ? (
        needGroup("Worker、Session、Custom Binding")
      )
      : <Runtime items={items} modal={setModal} invoke={invoke} done={done} />;
  } else if (activeTab === "recovery") {
    content = (
      <Recovery
        items={items}
        resources={resourceList}
        services={services}
        allServices={array<RecordValue>(state?.services)}
        environments={array<RecordValue>(state?.environments)}
        environment={environment}
        grouped={grouped}
        modal={setModal}
        invoke={invoke}
        done={done}
      />
    );
  } else content = <Scale items={items} services={services} modal={setModal} />;

  const submitModal = async (kind: string, form: FormData) => {
    const value = modal?.value ?? {};
    let result: RecordValue | null = null;
    if (kind === "group") {
      result = await invoke(
        "groups",
        "create",
        {
          name: form.get("name"),
          expiresAt: form.get("ttl") === "never"
            ? null
            : Date.now() + Number(form.get("ttl")),
        },
        false,
      );
      if (result?.id) setGroupId(result.id);
    }
    if (kind === "resource-sites") {
      result = await invoke("sites", "publish", {
        resourceId: value.id,
        expectedRevision: Number(value.revision ?? 1),
        files: { "index.html": encoded(form.get("html")) },
      });
    }
    if (kind === "resource-databases") {
      result = await invoke("databases", "insert", {
        resourceId: value.id,
        id: form.get("id"),
        kind: form.get("recordKind"),
        value: json(form.get("value"), "値"),
        expectedRevision: 0,
      });
    }
    if (kind === "resource-buckets") {
      result = await invoke("buckets", "put", {
        resourceId: value.id,
        key: form.get("key"),
        base64: encoded(form.get("content")),
        contentType: form.get("contentType"),
        expectedRevision: 0,
      });
    }
    if (kind === "resource-documents") {
      result = await invoke("documents", "put", {
        resourceId: value.id,
        key: form.get("key"),
        value: json(form.get("value"), "値"),
        expectedRevision: 0,
      });
    }
    if (kind === "snapshot-restore") {
      result = await invoke("snapshots", "restore", {
        snapshotId: value.id,
        targetGroupId: form.get("targetGroupId"),
      });
    }
    if (kind === "scale") {
      result = await invoke("scale", "configure", {
        serviceId: value.id,
        replicas: Number(form.get("replicas")),
        minReplicas: Number(form.get("minReplicas")),
        maxReplicas: Number(form.get("maxReplicas")),
        idleMs: Number(form.get("idle")) * 1000,
        wakeTimeoutMs: Number(form.get("wakeTimeout")) * 1000,
        wakeConcurrency: Number(form.get("wakeConcurrency")),
      });
    }
    if (kind === "session-preview") {
      result = await invoke("sessions", "preview", {
        sessionId: value.id,
        html: form.get("html"),
      });
    }
    if (kind === "session-dynamic") {
      result = await invoke("sessions", "publishDynamic", {
        sessionId: value.id,
        timeoutMs: Number(form.get("timeoutMs")),
        maxConcurrent: Number(form.get("maxConcurrent")),
      });
    }
    if (kind === "session-file") {
      result = await invoke("sessions", "files", {
        sessionId: value.id,
        fileAction: "write",
        path: form.get("path"),
        content: form.get("content"),
        expectedRevision: 0,
      });
    }
    if (kind === "session-sandbox") {
      result = await invoke("sessions", "sandbox", {
        sessionId: value.id,
        command: {
          test: ["npm", "run", "test"],
          build: ["npm", "run", "build"],
          "node-test": ["node", "--test", "test.mjs"],
        }[String(form.get("command"))],
        artifacts: String(form.get("artifact") ?? "").trim()
          ? [String(form.get("artifact"))]
          : [],
        timeoutMs: Number(form.get("timeoutMs")),
      });
      setModal({
        kind: "sandbox-result",
        value: { ...result, sessionId: value.id },
      });
      return;
    }
    if (kind === "pitr-baseline") {
      result = await invoke("pitr", "create-baseline", {
        resourceId: form.get("resourceId"),
      });
    }
    if (kind === "pitr-restore") {
      result = await invoke("pitr", "restore", {
        baselineId: form.get("baselineId"),
        targetTime: new Date(String(form.get("targetTime"))).toISOString(),
        environmentName: form.get("environmentName"),
      });
    }
    if (result?.urlPath && state?.sitesUrl) {
      window.open(
        new URL(result.urlPath, state.sitesUrl).toString(),
        "_blank",
        "noopener,noreferrer",
      );
    }
    if (result === null) return;
    await done();
  };

  return (
    <>
      <aside
        id="platform-drawer"
        className="platform-drawer"
        aria-label="環境の運用"
      >
        <DrawerHeader
          active={activeTab}
          onTab={onTab}
          close={() => onTab(null)}
        />
        <div className="platform-body">
          {groupBar}
          <div key={scope}>{content}</div>
        </div>
      </aside>
      <div
        id="platform-shade"
        className="platform-shade"
        onClick={() => onTab(null)}
      />
      {modal
        ? (
          <PlatformModal
            modal={modal}
            groups={groups}
            groupId={groupId}
            resources={resourceList}
            submit={submitModal}
            close={() => setModal(null)}
            invoke={invoke}
            done={done}
            state={state}
          />
        )
        : null}
      {approval
        ? (
          <Modal
            close={() => {
              if (approving) return;
              const pending = pendingApproval.current;
              pendingApproval.current = null;
              setApproval(null);
              setApproving(false);
              pending?.reject(new ApprovalCancelled());
            }}
          >
            <h2>変更を確認</h2>
            <p>
              この操作を{when(
                approval.approval.expiresAt,
              )}までに承認します。内容は承認後に変更できません。
            </p>
            <div className="platform-actions">
              <Button
                disabled={approving}
                onClick={() => {
                  if (approving) return;
                  const pending = pendingApproval.current;
                  pendingApproval.current = null;
                  setApproval(null);
                  setApproving(false);
                  pending?.reject(new ApprovalCancelled());
                }}
              >
                戻る
              </Button>
              <button
                className="button primary"
                disabled={approving}
                onClick={async () => {
                  const pending = pendingApproval.current;
                  if (!pending || approving) return;
                  if (pending.scope !== latestScope.current) {
                    pendingApproval.current = null;
                    setApproval(null);
                    pending.reject(new ApprovalCancelled());
                    return;
                  }
                  setApproving(true);
                  try {
                    const result = await api<RecordValue>(
                      `/platform/${pending.domain}/${pending.action}`,
                      {
                        method: "POST",
                        body: {
                          ...pending.body,
                          approval: {
                            id: pending.approval.id,
                            specHash: pending.approval.specHash,
                          },
                        },
                      },
                    );
                    if (pendingApproval.current === pending) {
                      pendingApproval.current = null;
                      setApproval(null);
                    }
                    pending.resolve(result);
                  } catch (error) {
                    if (pendingApproval.current === pending) {
                      pendingApproval.current = null;
                      setApproval(null);
                    }
                    pending.reject(error);
                    toast(
                      error instanceof Error
                        ? error.message
                        : "適用に失敗しました",
                      true,
                    );
                  } finally {
                    if (
                      !pendingApproval.current ||
                      pendingApproval.current === pending
                    ) {
                      setApproving(false);
                    }
                  }
                }}
              >
                {approving ? "承認中…" : "承認して実行"}
              </button>
            </div>
          </Modal>
        )
        : null}
    </>
  );
}

function DrawerHeader({
  active,
  onTab,
  close,
}: {
  active: string;
  onTab: (tab: string | null) => void;
  close: () => void;
}) {
  return (
    <>
      <header>
        <div>
          <small>APPLICATION OPERATIONS</small>
          <h2>環境を運用</h2>
        </div>
        <Button onClick={close} aria-label="閉じる">
          ×
        </Button>
      </header>
      <nav>
        {tabs.map(([id, label]) => (
          <button
            key={id}
            className={id === active ? "active" : ""}
            onClick={() => onTab(id)}
          >
            {label}
          </button>
        ))}
      </nav>
    </>
  );
}

function Automation(
  { items, queueId, setQueueId, leases, setLeases, invoke, done }: RecordValue,
) {
  const queues = items.queues ?? [];
  return (
    <div className="platform-grid">
      <Card title="Queue" hint="送信、受信、確認まで試せます。">
        <List
          items={queues}
          kind="queues"
          onResource={(item) => setQueueId(item.id)}
        />{" "}
        <Form
          submit={async (form) => {
            await invoke("queues", "create", { name: form.get("name") });
            await done();
          }}
        >
          <Field label="名前">
            <input
              name="name"
              required
              pattern={namePattern}
              placeholder="jobs"
            />
          </Field>
        </Form>
        {queueId
          ? (
            <>
              <Form
                label="送信"
                submit={async (form) => {
                  await invoke("queues", "send", {
                    queueId,
                    body: json(form.get("body"), "本文"),
                    idempotencyKey: crypto.randomUUID(),
                  });
                  await done();
                }}
              >
                <Field label="本文">
                  <textarea name="body" defaultValue={'{"type":"example"}'} />
                </Field>
              </Form>
              <Form
                label="1件受信"
                submit={async () => {
                  const found = array<RecordValue>(
                    await invoke("queues", "receive", { queueId, limit: 1 }),
                  );
                  setLeases((
                    old: RecordValue[],
                  ) => [
                    ...old,
                    ...found.map((item) => ({ ...item, queueId })),
                  ]);
                }}
              >
                <span />
              </Form>
              {leases.map((lease: RecordValue) => (
                <div className="platform-list" key={lease.id}>
                  <li>
                    <div>
                      <strong>{String(lease.id).slice(0, 8)}</strong>
                      <small>{JSON.stringify(lease.body)}</small>
                    </div>
                    <div>
                      <Button
                        onClick={async () => {
                          await invoke("queues", "ack", {
                            queueId: lease.queueId,
                            messageId: lease.id,
                            leaseToken: lease.leaseToken,
                          });
                          await done("確認しました");
                        }}
                      >
                        確認
                      </Button>
                      <Button
                        onClick={async () => {
                          await invoke("queues", "nack", {
                            queueId: lease.queueId,
                            messageId: lease.id,
                            leaseToken: lease.leaseToken,
                          });
                          await done("Queueへ戻しました");
                        }}
                      >
                        戻す
                      </Button>
                    </div>
                  </li>
                </div>
              ))}
            </>
          )
          : <Empty>Queueを選択すると送受信できます。</Empty>}
      </Card>
      <Card
        title="Cron"
        hint="曜日・月・タイムゾーンを含む5項目の式でQueueに送信します。"
      >
        <List items={items.cron ?? []} kind="cron" />
        <Form
          submit={async (form) => {
            await invoke("cron", "create", {
              name: form.get("name"),
              queueId: form.get("queueId"),
              expression: form.get("expression"),
              timezone: form.get("timezone"),
              body: json(form.get("body"), "本文"),
            });
            await done();
          }}
        >
          <Field label="名前">
            <input name="name" required placeholder="cleanup" />
          </Field>
          <Field label="Queue">
            <select name="queueId">
              <SelectOptions items={queues} />
            </select>
          </Field>
          <Field label="cron式">
            <input name="expression" defaultValue="*/5 * * * *" required />
          </Field>
          <Field label="タイムゾーン">
            <select name="timezone">
              <option>UTC</option>
              <option>Asia/Tokyo</option>
              <option>America/Los_Angeles</option>
            </select>
          </Field>
          <Field label="本文">
            <textarea name="body" defaultValue="{}" />
          </Field>
        </Form>
      </Card>
      <Card title="Mail" hint="Mailboxの送信状態を確認します。">
        <List items={items.mail ?? []} kind="mail" />
        <Form
          label="Mailboxを作成"
          submit={async (form) => {
            await invoke("mail", "create", {
              name: form.get("name"),
              allowedFrom: [form.get("allowedFrom")],
              inboundToken: form.get("inboundToken"),
            });
            await done();
          }}
        >
          <Field label="名前">
            <input name="name" required placeholder="notifications" />
          </Field>
          <Field label="送信元">
            <input
              name="allowedFrom"
              type="email"
              required
              placeholder="noreply@example.com"
            />
          </Field>
          <Field label="受信トークン">
            <input
              name="inboundToken"
              type="password"
              autoComplete="off"
              required
            />
          </Field>
        </Form>
      </Card>
      <Card
        title="Actor / Workflow"
        hint="状態を持つ処理、開始・待機・再開可能な処理です。"
      >
        <List items={items.actors ?? []} kind="actors" />
        <Form
          label="Actorを呼ぶ"
          submit={async (form) => {
            await invoke("actors", "call", {
              name: form.get("name"),
              key: form.get("key"),
              state: json(form.get("state"), "State"),
            });
            await done();
          }}
        >
          <Field label="名前">
            <input name="name" required placeholder="counter" />
          </Field>
          <Field label="Key">
            <input name="key" required defaultValue="default" />
          </Field>
          <Field label="State">
            <textarea name="state" defaultValue='{"count":1}' />
          </Field>
        </Form>
        <List items={items.workflows ?? []} kind="workflows" />
        <Form
          label="Workflowを開始"
          submit={async (form) => {
            await invoke("workflows", "start", {
              name: form.get("name"),
              input: json(form.get("input"), "Input"),
              steps: [{ kind: form.get("stepKind") }],
            });
            await done();
          }}
        >
          <Field label="名前">
            <input name="name" required placeholder="sync" />
          </Field>
          <Field label="Input">
            <textarea name="input" defaultValue="{}" />
          </Field>
          <Field label="最初の処理">
            <select name="stepKind">
              <option value="complete">完了</option>
              <option value="sleep">待機</option>
            </select>
          </Field>
        </Form>
      </Card>
      <Card title="Template" hint="構成の雛形を保存します。">
        <List items={items.templates ?? []} kind="templates" />
        <Form
          label="保存"
          submit={async (form) => {
            await invoke("templates", "create", {
              name: form.get("name"),
              payload: json(form.get("payload"), "構成"),
            });
            await done();
          }}
        >
          <Field label="名前">
            <input name="name" required placeholder="web-with-queue" />
          </Field>
          <Field label="構成(JSON)">
            <textarea name="payload" defaultValue='{"services":[]}' />
          </Field>
        </Form>
      </Card>
      <Card
        title="AI構成の下書き"
        hint="要求からChangeの下書きを作ります。適用や承認は別操作です。"
      >
        <Form
          label="下書きを作成"
          submit={async (form) => {
            await invoke("mcp", "ai_propose", { request: form.get("request") });
            await done();
          }}
        >
          <Field label="やりたいこと">
            <textarea
              name="request"
              required
              placeholder="QueueとWorkerを使う検証環境を作りたい"
            />
          </Field>
        </Form>
      </Card>
    </div>
  );
}

function Team({
  team,
  error,
  projects,
  environments,
  currentEnvironment,
  invite,
  revoke,
  revokeMember,
  issued,
  done,
}: {
  team: RecordValue | null;
  error: string;
  projects: RecordValue[];
  environments: RecordValue[];
  currentEnvironment: RecordValue | null;
  invite: (body: RecordValue) => Promise<RecordValue>;
  revoke: (id: string) => Promise<unknown>;
  revokeMember: (member: RecordValue) => Promise<unknown>;
  issued: (result: RecordValue) => void;
  done: (message?: string) => Promise<void>;
}) {
  const members = array<RecordValue>(team?.members);
  const invitations = array<RecordValue>(team?.invitations);
  const initialProjectId = String(
    currentEnvironment?.projectId ?? projects[0]?.id ?? "",
  );
  const initialEnvironmentId = String(currentEnvironment?.id ?? "");
  const [scopeProjectId, setScopeProjectId] = useState(initialProjectId);
  const [scopeEnvironmentId, setScopeEnvironmentId] = useState(
    initialEnvironmentId,
  );
  useEffect(() => {
    setScopeProjectId(initialProjectId);
    setScopeEnvironmentId(initialEnvironmentId);
  }, [initialEnvironmentId, initialProjectId]);
  const scopedEnvironments = environments.filter((environment) =>
    String(environment.projectId) === scopeProjectId
  );
  return (
    <div className="platform-grid">
      <Card
        title="メンバー"
        hint="役割と対象範囲を確認できます。権限のない対象は操作できません。"
      >
        {error
          ? <p className="platform-inline-error">{error}</p>
          : members.length
          ? (
            <ul className="platform-list">
              {members.map((member) => (
                <li key={String(member.id ?? member.email)}>
                  <div>
                    <strong>
                      {String(
                        member.displayName ?? member.email ??
                          (member.role === "owner" ? "オーナー" : "メンバー"),
                      )}
                    </strong>
                    <small>
                      {String(member.role ?? "viewer")} /{" "}
                      {scopeText(member, projects, environments)}
                    </small>
                  </div>
                  {member.role !== "owner" && member.id && member.projectId
                    ? (
                      <Button
                        onClick={async () => {
                          await revokeMember(member);
                          await done("メンバーの範囲を取り消しました");
                        }}
                      >
                        取り消す
                      </Button>
                    )
                    : null}
                </li>
              ))}
            </ul>
          )
          : <Empty>まだメンバーはいません。</Empty>}
      </Card>
      <Card
        title="招待"
        hint="招待リンクは発行時に一度だけ表示されます。メール本文やトークンは一覧に保存しません。"
      >
        {invitations.length
          ? (
            <ul className="platform-list">
              {invitations.map((invitation) => (
                <li key={String(invitation.id)}>
                  <div>
                    <strong>{String(invitation.email)}</strong>
                    <small>
                      {String(invitation.role ?? "viewer")} /{" "}
                      {scopeText(invitation, projects, environments)} /{" "}
                      {when(Number(invitation.expiresAt))}
                    </small>
                  </div>
                  <Button
                    onClick={async () => {
                      await revoke(String(invitation.id));
                      await done("招待を取り消しました");
                    }}
                  >
                    取り消す
                  </Button>
                </li>
              ))}
            </ul>
          )
          : <Empty>有効な招待はありません。</Empty>}
        <Form
          label="招待を発行"
          submit={async (form) => {
            const projectId = scopeProjectId;
            const environmentId = scopeEnvironmentId;
            if (!projectId) {
              throw new Error(
                "招待するProjectを選択してください。",
              );
            }
            const result = await invite({
              email: form.get("email"),
              role: form.get("role"),
              ...(projectId ? { projectId } : {}),
              ...(environmentId ? { environmentId } : {}),
              expiresAt: Date.now() + Number(form.get("expires")) * 3_600_000,
            });
            await done("招待を発行しました");
            issued(result);
          }}
        >
          <Field label="メールアドレス">
            <input
              name="email"
              type="email"
              required
              autoComplete="email"
              placeholder="developer@example.com"
            />
          </Field>
          <Field label="役割">
            <select name="role" defaultValue="developer">
              <option value="admin">Admin</option>
              <option value="developer">Developer</option>
              <option value="viewer">Viewer</option>
            </select>
          </Field>
          <Field label="Projectの範囲">
            <select
              name="projectId"
              value={scopeProjectId}
              required
              onChange={(event) => {
                const projectId = event.target.value;
                setScopeProjectId(projectId);
                setScopeEnvironmentId(
                  environments.find((environment) =>
                    String(environment.projectId) === projectId
                  )?.id?.toString() ?? "",
                );
              }}
            >
              <SelectOptions items={projects} />
            </select>
          </Field>
          <Field label="Environmentの範囲">
            <select
              name="environmentId"
              value={scopeEnvironmentId}
              onChange={(event) => setScopeEnvironmentId(event.target.value)}
            >
              <option value="">このProjectのすべてのEnvironment</option>
              {scopedEnvironments.map((environment) => (
                <option
                  key={String(environment.id)}
                  value={String(environment.id)}
                >
                  {String(environment.name ?? environment.id)}
                </option>
              ))}
            </select>
          </Field>
          <Field label="有効時間">
            <select name="expires" defaultValue="72">
              <option value="24">24時間</option>
              <option value="72">3日</option>
              <option value="168">7日</option>
            </select>
          </Field>
        </Form>
      </Card>
    </div>
  );
}

function scopeText(
  value: RecordValue,
  projects: RecordValue[],
  environments: RecordValue[],
) {
  if (value.role === "owner") return "すべてのProject";
  const project = projects.find((item) =>
    String(item.id) === String(value.projectId)
  );
  const environment = environments.find((item) =>
    String(item.id) === String(value.environmentId)
  );
  if (environment) {
    return `${String(project?.name ?? "Project")} / ${
      String(environment.name)
    }`;
  }
  if (project) return `${String(project.name)} / すべてのEnvironment`;
  return "範囲を確認中";
}

function Observability({
  data,
  error,
  exportMetrics,
}: {
  data: { metrics: string; events: RecordValue[] } | null;
  error: string;
  exportMetrics: () => Promise<void>;
}) {
  const [exportError, setExportError] = useState("");
  const [exporting, setExporting] = useState(false);
  const metrics = aggregateMetrics(data?.metrics ?? "");
  return (
    <div className="platform-grid">
      <Card
        title="Controlのメトリクス"
        hint="値・ログ・リクエスト本文は含まない集計値です。Prometheus形式でも取得できます。"
      >
        {error
          ? <p className="platform-inline-error">{error}</p>
          : metrics.length
          ? (
            <dl className="platform-metering-values">
              {metrics.map((metric) => (
                <div key={metric.name}>
                  <dt>{observabilityMetricName(metric.name)}</dt>
                  <dd>{metric.value}</dd>
                </div>
              ))}
            </dl>
          )
          : <Empty>まだ集計できるメトリクスはありません。</Empty>}
        {!error
          ? (
            <div className="platform-actions">
              <a
                className="quiet"
                href="/api/v1/observability/metrics"
                target="_blank"
                rel="noreferrer"
              >
                Prometheusを開く
              </a>
              <button
                type="button"
                className="button primary"
                disabled={exporting}
                onClick={() => {
                  setExporting(true);
                  setExportError("");
                  void exportMetrics().catch((reason) =>
                    setExportError(
                      reason instanceof Error
                        ? reason.message
                        : "送信できませんでした",
                    )
                  ).finally(() => setExporting(false));
                }}
              >
                {exporting ? "送信中…" : "Collectorへ送信"}
              </button>
            </div>
          )
          : null}
        {exportError
          ? <p className="platform-inline-error">{exportError}</p>
          : null}
      </Card>
      <Card
        title="監査イベント"
        hint="最新の操作メタデータだけを表示します。対象IDや入力値は表示しません。"
      >
        {error
          ? <p className="platform-inline-error">Owner権限が必要です。</p>
          : data?.events.length
          ? (
            <ul className="platform-list">
              {data.events.map((event) => (
                <li key={String(event.id)}>
                  <div>
                    <strong>{String(event.action ?? "操作")}</strong>
                    <small>{when(Number(event.createdAt))}</small>
                  </div>
                </li>
              ))}
            </ul>
          )
          : <Empty>まだ監査イベントはありません。</Empty>}
      </Card>
    </div>
  );
}

function TrafficAnalytics({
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
  services: RecordValue[];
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

function aggregateMetrics(raw: string) {
  const totals = new Map<string, number>();
  for (const line of raw.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const match =
      /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{[^}]*\})?\s+(-?(?:\d+\.?\d*|\.\d+))$/
        .exec(line.trim());
    if (!match) continue;
    totals.set(match[1], (totals.get(match[1]) ?? 0) + Number(match[2]));
  }
  return [...totals].map(([name, value]) => ({ name, value }));
}

function observabilityMetricName(name: string) {
  return ({
    knotplane_services: "サービス",
    knotplane_operations: "操作",
    knotplane_resources: "リソース",
    knotplane_audit_events_total: "監査イベント",
  } as Record<string, string>)[name] ?? name;
}

function Runtime({ items, modal, invoke, done }: RecordValue) {
  const workers = items.workers ?? [],
    sessions = items.sessions ?? [],
    docs = items.documents ?? [],
    bindings = items.bindings ?? [],
    tools = items["app-tools"] ?? [];
  const action = async (
    domain: string,
    name: string,
    body: RecordValue,
    message = "保存しました",
  ) => {
    await invoke(domain, name, body);
    await done(message);
  };
  return (
    <div className="platform-grid">
      <Card
        title="Worker"
        hint="信頼したコードだけを、期限付きで隔離実行します。JavaScript関数またはTypeScriptのdefault handlerを入力してください。"
      >
        {workers.length
          ? (
            <ul className="platform-list">
              {workers.map((item: RecordValue) => (
                <li key={item.id}>
                  <div>
                    <strong>{item.name}</strong>
                    <small>
                      {item.status} / {when(item.expiresAt)}
                    </small>
                  </div>
                  <div>
                    <Button
                      onClick={async () => {
                        const result = await invoke("workers", "run", {
                          workerId: item.id,
                          input: {},
                          idempotencyKey: crypto.randomUUID(),
                        });
                        modal({ kind: "result", value: result });
                      }}
                    >
                      実行
                    </Button>
                    <Button
                      onClick={() =>
                        action(
                          "workers",
                          "stop",
                          { workerId: item.id },
                          "Workerを停止しました",
                        )}
                    >
                      停止
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )
          : <Empty>Workerはまだありません。</Empty>}
        <Form
          label="登録"
          submit={async (form) => {
            await action("workers", "create", {
              name: form.get("name"),
              trusted: true,
              language: form.get("language"),
              code: encoded(form.get("code")),
              expiresInSeconds: Number(form.get("expires")),
            });
          }}
        >
          <Field label="名前">
            <input name="name" required placeholder="hello-worker" />
          </Field>
          <Field label="コード">
            <textarea
              name="code"
              defaultValue={'async (input) => ({ message: "hello", input })'}
            />
          </Field>
          <Field label="形式">
            <select name="language" defaultValue="javascript">
              <option value="javascript">JavaScript 関数</option>
              <option value="typescript">TypeScript default handler</option>
            </select>
          </Field>
          <p className="platform-form-note">
            TypeScriptは `export default async (input) =&gt; (&#123; ...
            &#125;)` の単一handlerだけを登録できます。
          </p>
          <Field label="有効時間">
            <select name="expires">
              <option value="3600">1時間</option>
              <option value="86400">24時間</option>
            </select>
          </Field>
        </Form>
      </Card>
      <Card
        title="Session"
        hint="テスト用の実行状態、ファイル、Sandbox、Previewを管理します。"
      >
        {sessions.length
          ? (
            <ul className="platform-list">
              {sessions.map((item: RecordValue) => (
                <li key={item.id}>
                  <div>
                    <strong>{item.name}</strong>
                    <small>
                      {item.status} / {when(item.expiresAt)}
                    </small>
                  </div>
                  <div>
                    {item.status === "ready"
                      ? (
                        <Button
                          onClick={() =>
                            action(
                              "sessions",
                              "start",
                              { sessionId: item.id },
                              "Sessionを更新しました",
                            )}
                        >
                          開始
                        </Button>
                      )
                      : null}
                    {item.status === "running"
                      ? (
                        <Button
                          onClick={() =>
                            action(
                              "sessions",
                              "pause",
                              { sessionId: item.id },
                              "Sessionを更新しました",
                            )}
                        >
                          一時停止
                        </Button>
                      )
                      : null}
                    {item.status === "paused"
                      ? (
                        <Button
                          onClick={() =>
                            action(
                              "sessions",
                              "resume",
                              { sessionId: item.id },
                              "Sessionを更新しました",
                            )}
                        >
                          再開
                        </Button>
                      )
                      : null}
                    <Button
                      onClick={() =>
                        modal({ kind: "session-preview", value: item })}
                    >
                      静的Preview
                    </Button>
                    {item.workerId
                      ? (
                        <Button
                          onClick={() =>
                            modal({ kind: "session-dynamic", value: item })}
                        >
                          動的サイト
                        </Button>
                      )
                      : null}
                    <Button
                      onClick={() =>
                        modal({ kind: "session-sandbox", value: item })}
                    >
                      Sandbox
                    </Button>
                    <Button
                      onClick={() =>
                        modal({ kind: "session-file", value: item })}
                    >
                      ファイル
                    </Button>
                    <Button
                      onClick={() =>
                        action(
                          "sessions",
                          "close",
                          { sessionId: item.id },
                          "Sessionを更新しました",
                        )}
                    >
                      閉じる
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )
          : <Empty>Sessionはまだありません。</Empty>}
        <Form
          label="Sessionを作成"
          submit={async (form) => {
            await action("sessions", "create", {
              name: form.get("name"),
              ...(form.get("workerId")
                ? { workerId: form.get("workerId") }
                : {}),
            });
          }}
        >
          <Field label="名前">
            <input name="name" required placeholder="test-run" />
          </Field>
          <Field label="Worker">
            <select name="workerId">
              <option value="">なし</option>
              <SelectOptions items={workers} />
            </select>
          </Field>
        </Form>
      </Card>
      <Card
        title="Binding"
        hint="WorkerからDocumentの決めた操作だけを実行します。URLや資格情報は指定できません。"
      >
        {bindings.length
          ? (
            <ul className="platform-list">
              {bindings.map((item: RecordValue) => (
                <li key={item.id}>
                  <div>
                    <strong>{item.name}</strong>
                    <small>
                      {item.targetDomain}.{item.targetAction} / {item.status}
                    </small>
                  </div>
                  <Button
                    onClick={() =>
                      action(
                        "bindings",
                        "revoke",
                        { bindingId: item.id },
                        "Bindingを無効化しました",
                      )}
                  >
                    無効化
                  </Button>
                </li>
              ))}
            </ul>
          )
          : <Empty>Bindingはまだありません。</Empty>}
        {docs.length && workers.length
          ? (
            <Form
              label="Bindingを作成"
              submit={async (form) => {
                const [targetDomain, targetAction] = String(form.get("target"))
                  .split(".");
                await action("bindings", "create", {
                  name: form.get("name"),
                  workerId: form.get("workerId"),
                  targetDomain,
                  targetAction,
                  targetResourceId: form.get("targetResourceId"),
                });
              }}
            >
              <Field label="名前">
                <input
                  name="name"
                  required
                  pattern={namePattern}
                  placeholder="profiles-read"
                />
              </Field>
              <Field label="Worker">
                <select name="workerId">
                  <SelectOptions items={workers} />
                </select>
              </Field>
              <Field label="対象Document">
                <select name="targetResourceId">
                  <SelectOptions items={docs} />
                </select>
              </Field>
              <Field label="許可">
                <select name="target">
                  <option value="documents.get">読む</option>
                  <option value="documents.put">書く</option>
                </select>
              </Field>
            </Form>
          )
          : <Empty>先にWorkerとDocumentを作成してください。</Empty>}
      </Card>
      <Card
        title="Application Tool"
        hint="このWorkerだけが呼べる、読み取り専用の名前付き操作です。"
      >
        {tools.length
          ? (
            <ul className="platform-list">
              {tools.map((item: RecordValue) => (
                <li key={item.id}>
                  <div>
                    <strong>{item.name}</strong>
                    <small>
                      {item.targetDomain}.{item.targetAction} /{" "}
                      {when(item.expiresAt)}
                    </small>
                  </div>
                  <Button
                    onClick={() =>
                      action(
                        "app-tools",
                        "revoke",
                        { toolId: item.id },
                        "Application Toolを無効化しました",
                      )}
                  >
                    無効化
                  </Button>
                </li>
              ))}
            </ul>
          )
          : <Empty>Application Toolはまだありません。</Empty>}
        {docs.length && workers.length
          ? (
            <Form
              label="読むToolを登録"
              submit={async (form) => {
                await action("app-tools", "create", {
                  name: form.get("name"),
                  workerId: form.get("workerId"),
                  targetDomain: "documents",
                  targetAction: "get",
                  targetResourceId: form.get("targetResourceId"),
                  expiresAt: Date.now() + Number(form.get("expires")) * 1000,
                });
              }}
            >
              <Field label="名前">
                <input
                  name="name"
                  required
                  pattern={namePattern}
                  placeholder="guild-read"
                />
              </Field>
              <Field label="Worker">
                <select name="workerId">
                  <SelectOptions items={workers} />
                </select>
              </Field>
              <Field label="対象Document">
                <select name="targetResourceId">
                  <SelectOptions items={docs} />
                </select>
              </Field>
              <Field label="有効時間">
                <select name="expires">
                  <option value="3600">1時間</option>
                  <option value="86400">24時間</option>
                </select>
              </Field>
            </Form>
          )
          : null}
      </Card>
      <UsageReport usage={items.usage?.[0]} />
    </div>
  );
}

function UsageReport({ usage }: { usage?: RecordValue }) {
  const runs = array<RecordValue>(usage?.recentRuns);
  const measurements = usage?.measurements ?? {};
  const measured = Object.entries(measurements).filter(
    ([, measurement]) =>
      measurement && typeof measurement === "object" &&
      (measurement as RecordValue).available === true,
  );
  const unavailable = Object.entries(measurements)
    .filter(([, measurement]) =>
      measurement && typeof measurement === "object" &&
      (measurement as RecordValue).available === false
    )
    .map(([name, measurement]) =>
      `${usageName(name)}: ${
        String((measurement as RecordValue).reason ?? "未計測")
      }`
    );
  return (
    <Card
      title="使用量"
      hint="Groupごとの実行履歴と、計測できる範囲を表示します。本文やコードは含みません。"
    >
      <dl className="platform-metrics">
        <div>
          <dt>実行</dt>
          <dd>{usage?.runs ?? 0}</dd>
        </div>
        <div>
          <dt>成功</dt>
          <dd>{usage?.succeeded ?? 0}</dd>
        </div>
        <div>
          <dt>失敗</dt>
          <dd>{usage?.failed ?? 0}</dd>
        </div>
        <div>
          <dt>時間</dt>
          <dd>{usage?.durationMs ?? 0}ms</dd>
        </div>
        <div>
          <dt>保存</dt>
          <dd>{formatBytes(Number(usage?.storedBytes ?? 0))}</dd>
        </div>
      </dl>
      {runs.length
        ? (
          <ul className="platform-list platform-runs" aria-label="最近の実行">
            {runs.map((run) => (
              <li key={String(run.id)}>
                <div>
                  <strong>
                    {runtimeKind(run.kind)} / {runtimeStatus(run.status)}
                  </strong>
                  <small>
                    {when(Number(run.startedAt))} ·{" "}
                    {run.durationMs ?? "実行中"}ms
                  </small>
                </div>
              </li>
            ))}
          </ul>
        )
        : <Empty>この期間の実行はありません。</Empty>}
      {measured.length
        ? (
          <dl className="platform-metering-values">
            {measured.map(([name, measurement]) => (
              <div key={name}>
                <dt>{usageName(name)}</dt>
                <dd>{formatMeasurement(name, measurement as RecordValue)}</dd>
              </div>
            ))}
          </dl>
        )
        : null}
      {unavailable.length
        ? <p className="platform-metering-note">{unavailable.join(" / ")}</p>
        : null}
    </Card>
  );
}

function formatBytes(value: number) {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function usageName(name: string) {
  return ({
    cpuTimeMs: "CPU",
    memoryBytes: "メモリ",
    networkBytes: "ネットワーク",
  } as Record<string, string>)[name] ?? name;
}

function runtimeKind(kind: unknown) {
  return ({
    worker: "Worker",
    sandbox: "Sandbox",
    session: "Session",
    function: "Function",
    site: "Site",
  } as Record<string, string>)[String(kind)] ?? "実行";
}

function runtimeStatus(status: unknown) {
  return ({
    succeeded: "成功",
    failed: "失敗",
    timed_out: "時間切れ",
    running: "実行中",
  } as Record<string, string>)[String(status)] ?? String(status ?? "不明");
}

function formatMeasurement(name: string, measurement: RecordValue) {
  const value = Number(measurement.value ?? 0);
  if (name === "cpuTimeMs") return `${value.toFixed(0)}ms`;
  if (name === "memoryBytes") {
    return `${formatBytes(value)}${
      measurement.aggregation === "peak" ? " peak" : ""
    }`;
  }
  if (name === "networkBytes") return formatBytes(value);
  return String(measurement.value ?? "-");
}

function Recovery(
  { items, resources, services, allServices, environments, environment, grouped, modal, invoke, done }: RecordValue,
) {
  const postgres = resources.filter((resource: RecordValue) =>
      resource.type === "postgresql"
    ),
    pitr = items.pitr?.[0] ?? {},
    baselines = array<RecordValue>(pitr.baselines),
    restores = array<RecordValue>(pitr.restores);
  return (
    <div className="platform-grid">
      <Card
        title="バックアップ"
        hint="PostgreSQLのスケジュール、世代数、オフサイトコピーを設定します。"
      >
        <List items={items.policies ?? []} kind="policies" />
        {postgres.length
          ? (
            <Form
              label="保存"
              submit={async (form) => {
                await invoke("policies", "upsert", {
                  resourceId: form.get("resourceId"),
                  intervalMinutes: Number(form.get("interval")),
                  retainCount: Number(form.get("retain")),
                  offsiteCopy: form.get("offsite") === "on",
                });
                await done();
              }}
            >
              <Field label="PostgreSQL">
                <select name="resourceId">
                  <SelectOptions items={postgres} />
                </select>
              </Field>
              <Field label="間隔">
                <select name="interval">
                  <option value="60">1時間</option>
                  <option value="360">6時間</option>
                  <option value="1440">毎日</option>
                </select>
              </Field>
              <Field label="保持">
                <input type="number" name="retain" defaultValue="7" min="1" />
              </Field>
              <label>
                <input type="checkbox" name="offsite" /> オフサイトコピー
              </label>
            </Form>
          )
          : <Empty>PostgreSQLを作成すると保護できます。</Empty>}
      </Card>
      <Card title="PITR" hint="指定時点の復元は別の環境にだけ作成されます。">
        {baselines.length
          ? <List items={baselines} kind="pitr" />
          : <Empty>PITR baselineはまだありません。</Empty>}
        {postgres.length
          ? (
            <Button onClick={() => modal({ kind: "pitr-baseline" })}>
              Baselineを作成
            </Button>
          )
          : null}
        {baselines.some((item) => item.status === "succeeded")
          ? (
            <Button
              onClick={() =>
                modal({
                  kind: "pitr-restore",
                  value: {
                    baselines: baselines.filter((item) =>
                      item.status === "succeeded"
                    ),
                  },
                })}
            >
              別環境へ復元
            </Button>
          )
          : null}
        {restores.length ? <List items={restores} kind="pitr" /> : null}
      </Card>
      <ServiceVolumeBackups
        services={services}
        allServices={allServices}
        environments={environments}
        currentEnvironment={environment}
      />
      {grouped
        ? (
          <Card title="Snapshot" hint="別の新しいGroupだけに復元できます。">
            <List
              items={items.snapshots ?? []}
              kind="snapshots"
              onSnapshot={(item) =>
                modal({ kind: "snapshot-restore", value: item })}
            />
          </Card>
        )
        : (
          <section className="platform-requires-group">
            <h3>SnapshotにはResource Groupが必要です</h3>
          </section>
        )}
    </div>
  );
}

type VolumeBackupJob = {
  id: string;
  kind: string;
  status: string;
  environmentId: string;
  serviceId: string;
  volumeName: string;
  bytes?: number | null;
  error?: string | null;
  createdAt?: number | null;
  completedAt?: number | null;
};
type VolumeBackupPolicy = {
  id: string;
  serviceId: string;
  volumeName: string;
  environmentId: string;
  intervalMinutes: number;
  retainCount: number;
  nextAttemptAt?: number | null;
  lastSkipReason?: string | null;
  lastRunAt?: number | null;
};
type VolumeBackupResponse = { items: VolumeBackupJob[]; policies: VolumeBackupPolicy[] };

function volumeNames(service: RecordValue | undefined) {
  return array<RecordValue>(service?.volumes)
    .map((volume) => typeof volume.name === "string" ? volume.name : "")
    .filter(Boolean);
}

function writableVolumeNames(service: RecordValue | undefined) {
  return array<RecordValue>(service?.volumes)
    .filter((volume) => volume.readOnly !== true)
    .map((volume) => typeof volume.name === "string" ? volume.name : "")
    .filter(Boolean);
}

function isActiveEnvironment(environment: RecordValue | undefined) {
  return Boolean(
    environment && !environment.closedAt &&
      (environment.expiresAt === undefined || environment.expiresAt === null || environment.expiresAt > Date.now()),
  );
}

function isStoppedVolumeService(service: RecordValue | undefined) {
  return service?.desired === "stopped" && service?.state === "stopped";
}

function volumeBackupStatus(status: unknown) {
  return ({
    queued: "キュー済み",
    running: "実行中",
    succeeded: "成功",
    failed: "失敗",
    cancelled: "取り消し",
  } as Record<string, string>)[String(status)] ?? String(status ?? "不明");
}

function policySkipReason(reason: unknown) {
  return ({
    service_running: "サービスが稼働中のためスキップ",
  } as Record<string, string>)[String(reason)] ?? String(reason ?? "");
}

function ServiceVolumeBackups({
  services,
  allServices,
  environments,
  currentEnvironment,
}: {
  services: RecordValue[];
  allServices: RecordValue[];
  environments: RecordValue[];
  currentEnvironment: RecordValue | null;
}) {
  // Include services which no longer declare a Volume so their older archives
  // remain verifiable, recoverable, and deletable after a configuration change.
  const volumeServices = services;
  const [serviceId, setServiceId] = useState("");
  const [data, setData] = useState<VolumeBackupResponse>({ items: [], policies: [] });
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [restoreId, setRestoreId] = useState("");
  const [targetServiceId, setTargetServiceId] = useState("");
  const [targetVolumeName, setTargetVolumeName] = useState("");
  const [restoreConfirmed, setRestoreConfirmed] = useState(false);
  const [removePolicyId, setRemovePolicyId] = useState("");
  const [removeBackupId, setRemoveBackupId] = useState("");
  const [verifications, setVerifications] = useState<Record<string, { bytes: number; checksum: string }>>({});
  const selected = volumeServices.find((service) => service.id === serviceId) ??
    volumeServices[0];
  const selectedVolumeNames = volumeNames(selected);
  const configuredPolicyVolumes = new Set(data.policies.map((policy) => policy.volumeName));
  const availablePolicyVolumeNames = selectedVolumeNames.filter((name) => !configuredPolicyVolumes.has(name));
  const sourceProtected = currentEnvironment?.protected === true;
  const sourceReady = Boolean(selected && isStoppedVolumeService(selected));
  const targetServices = useMemo(() => {
    const projectId = currentEnvironment?.projectId;
    const validEnvironmentIds = new Set(environments.filter((item) =>
      item.projectId === projectId && item.id !== currentEnvironment?.id &&
        item.protected !== true && isActiveEnvironment(item)
    ).map((item) => item.id));
    return allServices.filter((service) =>
      validEnvironmentIds.has(service.environmentId) &&
        writableVolumeNames(service).length > 0 && isStoppedVolumeService(service)
    );
  }, [allServices, currentEnvironment?.id, currentEnvironment?.projectId, environments]);
  const target = targetServices.find((service) => service.id === targetServiceId) ??
    targetServices[0];
  const targetVolumeNames = writableVolumeNames(target);
  const refresh = useCallback(async (selectedServiceId: string) => {
    if (!selectedServiceId) {
      setData({ items: [], policies: [] });
      return;
    }
    setLoading(true);
    setError("");
    try {
      const response = await api<VolumeBackupResponse>(
        `service-volume-backups?serviceId=${encodeURIComponent(selectedServiceId)}`,
      );
      setData({
        items: array<VolumeBackupJob>(response.items),
        policies: array<VolumeBackupPolicy>(response.policies),
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Volumeバックアップの取得に失敗しました");
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    if (!volumeServices.length) {
      setServiceId("");
      return;
    }
    if (!volumeServices.some((service) => service.id === serviceId)) {
      setServiceId(String(volumeServices[0]?.id ?? ""));
    }
  }, [serviceId, volumeServices]);
  useEffect(() => {
    if (selected?.id) void refresh(String(selected.id));
  }, [refresh, selected?.id]);
  useEffect(() => {
    setRestoreId("");
    setRestoreConfirmed(false);
  }, [selected?.id]);
  useEffect(() => {
    if (!targetServices.some((service) => service.id === targetServiceId)) {
      setTargetServiceId(String(targetServices[0]?.id ?? ""));
    }
  }, [targetServiceId, targetServices]);
  useEffect(() => {
    if (!targetVolumeNames.includes(targetVolumeName)) {
      setTargetVolumeName(targetVolumeNames[0] ?? "");
    }
  }, [targetVolumeName, targetVolumeNames]);
  const run = async (operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await operation();
      if (selected?.id) await refresh(String(selected.id));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "操作に失敗しました");
    } finally {
      setBusy(false);
    }
  };
  const completedBackups = data.items.filter((item) =>
    item.kind === "backup" && item.status === "succeeded"
  );
  return (
    <Card
      className="platform-volume-card"
      title="Service Volume"
      hint="停止済みサービスの名前付きVolumeを世代管理します。保護環境は読み取りバックアップだけ利用でき、復元先は別の非保護環境に限定されます。"
    >
      {!volumeServices.length
        ? <Empty>サービスがまだありません。</Empty>
        : (
          <>
            <Field label="サービス">
              <select
                value={selected?.id ?? ""}
                onChange={(event) => setServiceId(event.target.value)}
                disabled={busy}
              >
                {volumeServices.map((service) => (
                  <option key={service.id} value={service.id}>
                    {service.name} {volumeNames(service).length ? (isStoppedVolumeService(service) ? "(停止済み)" : "(停止が必要)") : "(現在のVolume宣言なし)"}
                  </option>
                ))}
              </select>
            </Field>
            {sourceProtected
              ? <p className="platform-form-note">保護環境では読み取りバックアップのみ可能です。復元先には選べません。</p>
              : !sourceReady
              ? <p className="platform-form-note">手動バックアップは、サービスが完全に停止してから実行できます。定期バックアップは稼働中ならスキップされます。</p>
              : null}
            <div className="platform-volume-actions">
              {selectedVolumeNames.map((name) => (
                <Button
                  key={name}
                  disabled={busy || !sourceReady}
                  onClick={() => void run(async () => {
                    await api("service-volume-backups", {
                      method: "POST",
                      body: { serviceId: selected.id, volumeName: name },
                    });
                  })}
                >
                  {busy ? "処理中…" : `${name} を手動バックアップ`}
                </Button>
              ))}
              {!selectedVolumeNames.length
                ? <p className="platform-form-note">現在のVolume宣言はありません。既存バックアップの検証・復元・削除は下から行えます。</p>
                : null}
            </div>
            {error ? <p className="platform-inline-error" role="alert">{error}</p> : null}
            <div className="platform-volume-section">
              <strong>バックアップ履歴</strong>
              {loading
                ? <p className="platform-form-note">読み込み中…</p>
                : data.items.length
                ? (
                  <ul className="platform-list platform-volume-list">
                    {data.items.map((item) => (
                      <li key={item.id}>
                        <div>
                          <strong>{item.volumeName} · {item.kind === "restore" ? "復元" : "バックアップ"}</strong>
                          <small>
                            {volumeBackupStatus(item.status)} · {when(item.completedAt ?? item.createdAt)}
                            {typeof item.bytes === "number" ? ` · ${formatBytes(item.bytes)}` : ""}
                            {item.error ? ` · ${item.error}` : ""}
                          </small>
                        </div>
                        {item.kind === "backup" && item.status === "succeeded"
                          ? (
                            <div>
                              <Button
                                disabled={busy}
                                onClick={() => void run(async () => {
                                  const result = await api<RecordValue>(`service-volume-backups/${encodeURIComponent(item.id)}/verify`, {
                                    method: "POST",
                                    body: {},
                                  });
                                  if (result.verified !== true || typeof result.bytes !== "number" || typeof result.checksum !== "string") {
                                    throw new Error("検証結果が不正です");
                                  }
                                  setVerifications((current) => ({
                                    ...current,
                                    [item.id]: { bytes: result.bytes, checksum: result.checksum },
                                  }));
                                })}
                              >
                                {busy ? "処理中…" : "整合性を検証"}
                              </Button>
                              <Button
                                disabled={busy}
                                onClick={() => setRemoveBackupId((current) => current === item.id ? "" : item.id)}
                              >
                                {removeBackupId === item.id ? "削除を確定" : "削除"}
                              </Button>
                              {removeBackupId === item.id
                                ? (
                                  <Button
                                    disabled={busy}
                                    onClick={() => void run(async () => {
                                      await api(`service-volume-backups/${encodeURIComponent(item.id)}`, { method: "DELETE" });
                                      setRemoveBackupId("");
                                    })}
                                  >
                                    確定して削除
                                  </Button>
                                )
                                : null}
                            </div>
                          )
                          : null}
                        {verifications[item.id]
                          ? (
                            <small className="platform-volume-verified">
                              検証済み · {formatBytes(verifications[item.id].bytes)} · checksum {verifications[item.id].checksum.slice(0, 16)}…
                            </small>
                          )
                          : null}
                      </li>
                    ))}
                  </ul>
                )
                : <Empty>このサービスのバックアップ履歴はまだありません。</Empty>}
            </div>
            <div className="platform-volume-section">
              <strong>定期バックアップ</strong>
              {data.policies.length
                ? (
                  <ul className="platform-list platform-volume-list">
                    {data.policies.map((policy) => (
                      <li key={policy.id}>
                        <div>
                          <strong>{policy.volumeName} · {policy.intervalMinutes}分ごと · {policy.retainCount}世代</strong>
                          <small className="platform-volume-skip">
                            次回: {when(policy.nextAttemptAt)}
                            {policy.lastSkipReason ? ` · 前回スキップ: ${policySkipReason(policy.lastSkipReason)}` : ""}
                          </small>
                        </div>
                        <div>
                          <Button
                            disabled={busy}
                            onClick={() => setRemovePolicyId((current) => current === policy.id ? "" : policy.id)}
                          >
                            {removePolicyId === policy.id ? "解除を確定" : "解除"}
                          </Button>
                          {removePolicyId === policy.id
                            ? (
                              <Button
                                disabled={busy}
                                onClick={() => void run(async () => {
                                  await api(`service-volume-backups/policies/${encodeURIComponent(policy.id)}`, { method: "DELETE" });
                                  setRemovePolicyId("");
                                })}
                              >
                                確定して解除
                              </Button>
                            )
                            : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                )
                : <Empty>定期バックアップは設定されていません。</Empty>}
              {availablePolicyVolumeNames.length
                ? <Form
                label="定期設定を保存"
                submit={async (form) => {
                  if (!selected) throw new Error("サービスを選択してください");
                  const volumeName = String(form.get("volumeName") ?? "");
                  if (!availablePolicyVolumeNames.includes(volumeName)) throw new Error("未設定のVolumeを選択してください");
                  const intervalMinutes = Number(form.get("intervalMinutes"));
                  const retainCount = Number(form.get("retainCount"));
                  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 5 || intervalMinutes > 525_600) throw new Error("間隔は5〜525600分で指定してください");
                  if (!Number.isInteger(retainCount) || retainCount < 1 || retainCount > 1_000) throw new Error("保持世代は1〜1000で指定してください");
                  await run(async () => {
                    await api("service-volume-backups/policies", {
                      method: "POST",
                      body: { serviceId: selected.id, volumeName, intervalMinutes, retainCount },
                    });
                  });
                }}
              >
                <Field label="Volume">
                  <select name="volumeName" disabled={busy}>
                    {availablePolicyVolumeNames.map((name) => <option key={name} value={name}>{name}</option>)}
                  </select>
                </Field>
                <Field label="間隔（分）">
                  <input name="intervalMinutes" type="number" min="5" max="525600" defaultValue="1440" disabled={busy} />
                </Field>
                <Field label="保持世代">
                  <input name="retainCount" type="number" min="1" max="1000" defaultValue="7" disabled={busy} />
                </Field>
              </Form>
                : selectedVolumeNames.length
                ? <p className="platform-form-note">すべてのVolumeに定期設定があります。変更するには既存の設定を解除してください。</p>
                : null}
            </div>
            <div className="platform-volume-section">
              <strong>別環境へ復元</strong>
              {!completedBackups.length
                ? <p className="platform-form-note">復元できる完了済みバックアップはまだありません。</p>
                : !targetServices.length
                ? <p className="platform-form-note">別の非保護環境に、完全に停止したVolume付きサービスが必要です。</p>
                : (
                  <Form
                    label="復元をキューに追加"
                    submit={async () => {
                      const backup = completedBackups.find((item) => item.id === restoreId) ?? completedBackups[0];
                      if (!backup || !target || !targetVolumeName || !restoreConfirmed) {
                        throw new Error("バックアップ、停止済みの復元先、確認を選択してください");
                      }
                      await run(async () => {
                        await api(`service-volume-backups/${encodeURIComponent(backup.id)}/restore`, {
                          method: "POST",
                          body: { targetServiceId: target.id, targetVolumeName },
                        });
                        setRestoreConfirmed(false);
                        setRestoreId("");
                      });
                    }}
                  >
                    <Field label="バックアップ">
                      <select value={restoreId || completedBackups[0]?.id || ""} onChange={(event) => setRestoreId(event.target.value)} disabled={busy}>
                        {completedBackups.map((backup) => <option key={backup.id} value={backup.id}>{backup.volumeName} · {when(backup.completedAt ?? backup.createdAt)}</option>)}
                      </select>
                    </Field>
                    <Field label="復元先サービス（別の非保護環境・停止済み）">
                      <select value={target?.id ?? ""} onChange={(event) => setTargetServiceId(event.target.value)} disabled={busy}>
                        {targetServices.map((service) => {
                          const env = environments.find((item) => item.id === service.environmentId);
                          return <option key={service.id} value={service.id}>{env?.name ?? service.environmentId} / {service.name}</option>;
                        })}
                      </select>
                    </Field>
                    <Field label="復元先Volume（空である必要があります）">
                      <select value={targetVolumeName} onChange={(event) => setTargetVolumeName(event.target.value)} disabled={busy}>
                        {targetVolumeNames.map((name) => <option key={name} value={name}>{name}</option>)}
                      </select>
                    </Field>
                    <label className="platform-volume-confirm">
                      <input type="checkbox" checked={restoreConfirmed} onChange={(event) => setRestoreConfirmed(event.target.checked)} disabled={busy} />
                      選択した停止済みVolumeの内容を置き換えることを確認しました
                    </label>
                  </Form>
                )}
            </div>
          </>
        )}
    </Card>
  );
}
function Scale({ items, services, modal }: RecordValue) {
  const web = services.filter((service: RecordValue) => service.kind === "web");
  return (
    <div className="platform-grid">
      <Card
        title="Public Web"
        hint="公開Webだけを複製・アイドル復帰の対象にします。"
      >
        {web.length
          ? (
            <ul className="platform-list">
              {web.map((item: RecordValue) => (
                <li key={item.id}>
                  <div>
                    <strong>{item.name}</strong>
                    <small>{item.status ?? item.desired ?? ""}</small>
                  </div>
                  <Button onClick={() => modal({ kind: "scale", value: item })}>
                    設定
                  </Button>
                </li>
              ))}
            </ul>
          )
          : <Empty>公開Webサービスがありません。</Empty>}
      </Card>
      <Card
        title="現在の設定"
        hint="0 replicaにする場合はアイドル復帰時間が必要です。"
      >
        <List items={items.scale ?? []} kind="scale" />
      </Card>
    </div>
  );
}

function PlatformModal({
  modal,
  groups,
  groupId,
  resources,
  submit,
  close,
  invoke,
  done,
  state,
}: RecordValue) {
  const kind = modal.kind,
    value = modal.value ?? {};
  const basic = (title: string, children: ReactNode) => (
    <Modal close={close}>
      <h2>{title}</h2>
      {children}
      <Button onClick={close}>閉じる</Button>
    </Modal>
  );
  if (kind === "token") {
    return basic(
      "Capabilityを発行しました",
      <>
        <p>
          このトークンは今回だけ表示します。安全な場所にコピーしてください。
        </p>
        <textarea
          className="platform-token"
          readOnly
          value={value.token ?? ""}
        />
        <div className="platform-actions">
          <button className="button primary" onClick={close}>
            コピー済み
          </button>
        </div>
      </>,
    );
  }
  if (kind === "invitation-token") {
    return basic(
      "招待を発行しました",
      <>
        <p>
          この招待トークンは今回だけ表示します。対象者へ安全な方法で渡してください。
        </p>
        <textarea
          className="platform-token"
          readOnly
          value={String(value.token ?? "")}
        />
        <div className="platform-actions">
          <button className="button primary" onClick={close}>
            コピー済み
          </button>
        </div>
      </>,
    );
  }
  if (kind === "result") {
    return basic(
      "Workerの実行結果",
      <pre className="platform-result">{JSON.stringify(value, null, 2)}</pre>,
    );
  }
  if (kind === "sandbox-result") {
    const artifacts = array<string>(value.output?.artifacts);
    return basic(
      "Sandboxの実行結果",
      <>
        <p>
          {value.status ?? "unknown"} / {value.durationMs ?? 0}ms{" "}
          {value.error ? `/ ${value.error}` : ""}
        </p>
        <pre className="platform-result">{JSON.stringify(value.output ?? value, null, 2)}</pre>
        {artifacts.includes("index.html")
          ? (
            <button
              className="button primary"
              onClick={async () => {
                const result = await invoke("sessions", "preview", {
                  sessionId: value.sessionId,
                  paths: artifacts,
                });
                if (!result?.urlPath || !state?.sitesUrl) {
                  throw new Error(
                    "Preview URLを構成できません。Sites originを確認してください。",
                  );
                }
                window.open(
                  new URL(result.urlPath, state.sitesUrl).toString(),
                  "_blank",
                  "noopener,noreferrer",
                );
              }}
            >
              成果物をPreview
            </button>
          )
          : null}
      </>,
    );
  }
  const submitForm = (title: string, content: ReactNode, label = "保存") =>
    basic(
      title,
      <Form label={label} submit={(form) => submit(kind, form)}>
        {content}
      </Form>,
    );
  if (kind === "group") {
    return submitForm(
      "Groupを作成",
      <>
        <p>通信を分けるのではなく、寿命と権限を管理するためのまとまりです。</p>
        <Field label="名前">
          <input name="name" required placeholder="experiment" />
        </Field>
        <Field label="有効期間">
          <select name="ttl">
            <option value="86400000">1日</option>
            <option value="604800000">7日</option>
            <option value="never">期限なし</option>
          </select>
        </Field>
      </>,
      "作成",
    );
  }
  if (kind === "resource-sites") {
    return submitForm(
      `${value.name} を公開`,
      <Field label="HTML">
        <textarea
          name="html"
          rows={10}
          defaultValue={`<!doctype html><title>${value.name}</title><main><h1>Hello from Knotplane</h1></main>`}
        />
      </Field>,
      "公開",
    );
  }
  if (kind === "resource-databases") {
    return submitForm(
      `${value.name} に行を追加`,
      <>
        <Field label="ID">
          <input name="id" defaultValue="note-1" required />
        </Field>
        <Field label="Kind">
          <input name="recordKind" defaultValue="note" />
        </Field>
        <Field label="値(JSON)">
          <textarea name="value" defaultValue='{"text":"hello"}' />
        </Field>
      </>,
      "追加",
    );
  }
  if (kind === "resource-buckets") {
    return submitForm(
      `${value.name} に追加`,
      <>
        <Field label="Key">
          <input name="key" defaultValue="example.txt" />
        </Field>
        <Field label="本文">
          <textarea name="content" defaultValue="hello" />
        </Field>
        <Field label="Content-Type">
          <input name="contentType" defaultValue="text/plain; charset=utf-8" />
        </Field>
      </>,
    );
  }
  if (kind === "resource-documents") {
    return submitForm(
      `${value.name} に追加`,
      <>
        <Field label="Key">
          <input name="key" defaultValue="example" />
        </Field>
        <Field label="値(JSON)">
          <textarea name="value" defaultValue='{"message":"hello"}' />
        </Field>
      </>,
    );
  }
  if (kind === "snapshot-restore") {
    const targets = groups.filter((group: Group) =>
      group.id !== groupId && !group.pinned
    );
    return basic(
      "Snapshotを復元",
      <>
        {targets.length
          ? (
            <Form label="承認へ進む" submit={(form) => submit(kind, form)}>
              <p>現在のGroupへは戻せません。新しい空のGroupを選びます。</p>
              <Field label="復元先 Group">
                <select name="targetGroupId">
                  <SelectOptions items={targets} />
                </select>
              </Field>
            </Form>
          )
          : <Empty>先に復元先の新しいGroupを作成してください。</Empty>}
      </>,
    );
  }
  if (kind === "scale") {
    return submitForm(
      "公開Webのスケール",
      <>
        <Field label="開始レプリカ">
          <input name="replicas" type="number" min="0" defaultValue="1" />
        </Field>
        <Field label="最小レプリカ">
          <input name="minReplicas" type="number" min="0" defaultValue="0" />
        </Field>
        <Field label="最大レプリカ">
          <input name="maxReplicas" type="number" min="0" defaultValue="1" />
        </Field>
        <Field label="アイドル復帰まで(秒)">
          <input name="idle" type="number" min="30" defaultValue="300" />
        </Field>
        <Field label="起動待機(秒)">
          <input
            name="wakeTimeout"
            type="number"
            min="1"
            max="120"
            defaultValue="30"
          />
        </Field>
        <Field label="同時復帰上限">
          <input
            name="wakeConcurrency"
            type="number"
            min="1"
            max="64"
            defaultValue="16"
          />
        </Field>
      </>,
    );
  }
  if (kind === "session-preview") {
    return submitForm(
      "Session Preview",
      <>
        <p>
          このHTMLだけを一時的な公開サイトとして開きます。Sessionを閉じるとPreviewも閉じます。
        </p>
        <Field label="HTML">
          <textarea
            name="html"
            rows={10}
            defaultValue="<!doctype html><title>Session preview</title><main><h1>Hello from Knotplane</h1></main>"
          />
        </Field>
      </>,
      "Previewを公開",
    );
  }
  if (kind === "session-dynamic") {
    return submitForm(
      "動的サイトを公開",
      <>
        <p>このSessionの信頼済みWorkerを、期限付きの公開URLで実行します。</p>
        <Field label="実行上限">
          <select name="timeoutMs" defaultValue="3000">
            <option value="1000">1秒</option>
            <option value="3000">3秒</option>
            <option value="5000">5秒</option>
          </select>
        </Field>
        <Field label="同時実行">
          <select name="maxConcurrent">
            <option value="1">1件</option>
            <option value="2">2件</option>
            <option value="4">4件</option>
          </select>
        </Field>
      </>,
      "公開URLを作成",
    );
  }
  if (kind === "session-file") {
    return submitForm(
      "Session ファイル",
      <>
        <Field label="Path">
          <input name="path" defaultValue="index.html" required />
        </Field>
        <Field label="内容">
          <textarea
            name="content"
            rows={10}
            defaultValue="<!doctype html><main><h1>Hello from session</h1></main>"
          />
        </Field>
      </>,
    );
  }
  if (kind === "session-sandbox") {
    return submitForm(
      "Sandboxで検証",
      <>
        <p>Session内のファイルをネットワークなしの一時コンテナで実行します。</p>
        <Field label="実行">
          <select name="command">
            <option value="test">npm run test</option>
            <option value="build">npm run build</option>
            <option value="node-test">node --test test.mjs</option>
          </select>
        </Field>
        <Field label="成果物のパス">
          <input
            name="artifact"
            defaultValue="index.html"
            pattern="[A-Za-z0-9][A-Za-z0-9._/-]{0,159}"
          />
        </Field>
        <Field label="制限時間">
          <select name="timeoutMs" defaultValue="30000">
            <option value="10000">10秒</option>
            <option value="30000">30秒</option>
            <option value="60000">60秒</option>
          </select>
        </Field>
      </>,
      "Sandboxを実行",
    );
  }
  if (kind === "pitr-baseline") {
    return submitForm(
      "PITR baseline",
      <Field label="PostgreSQL">
        <select name="resourceId">
          <SelectOptions
            items={resources.filter((resource: RecordValue) =>
              resource.type === "postgresql"
            )}
          />
        </select>
      </Field>,
      "Baselineを作成",
    );
  }
  if (kind === "pitr-restore") {
    return submitForm(
      "指定時点へ復元",
      <>
        <Field label="Baseline">
          <select name="baselineId">
            <SelectOptions items={value.baselines ?? []} />
          </select>
        </Field>
        <Field label="復元時刻">
          <input name="targetTime" type="datetime-local" required />
        </Field>
        <Field label="新しい環境名">
          <input
            name="environmentName"
            required
            placeholder="restore-2026-12-12"
          />
        </Field>
      </>,
      "別環境へ復元",
    );
  }
  return null;
}
