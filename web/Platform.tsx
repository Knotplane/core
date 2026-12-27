import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { api } from "./api";
import {
  AiPanel,
  ConfigPanel,
  EventsPanel,
  MediaPanel,
  RoutesPanel,
} from "./PlatformExtensions";
import { StatusPage, type StatusPageConfig } from "./StatusPage";
import { ObservabilityPanel } from "./PlatformObservability";
import { PlatformAutomation } from "./PlatformAutomation";
import { PlatformTeam } from "./PlatformTeam";
import { PlatformAppAuth } from "./PlatformAppAuth";
import { PlatformRuntime } from "./PlatformRuntime";
import {
  TrafficAnalytics,
  type TrafficData,
} from "./PlatformTraffic";
import { ServiceVolumeBackups } from "./PlatformVolumeBackups";
import { Button, Card, Empty, Field, Form, List, SelectOptions } from "./PlatformUi";
import {
  isPlatformApprovalRequired,
  platformOperationList,
  platformOperationOutput,
  type PlatformAction,
  type PlatformDomain,
  type PlatformListDomain,
  type PlatformOperationInput,
  type PlatformOperationOutput,
} from "./platform-operations";
import {
  type PlatformDone,
  type PlatformInput,
  type PlatformInvoke,
  type PlatformItem,
  type PlatformItems,
  type PlatformResponse,
  type PlatformState,
  platformState,
} from "./platform-types";

type Props = {
  projectId: string | null;
  environmentId: string | null;
  tab: string | null;
  onTab: (tab: string | null) => void;
  onRefresh: () => void;
  toast: (message: string, error?: boolean) => void;
  onOpenNativeService?: (serviceId: string, environmentId: string) => void;
};
type Group = {
  id: string;
  name: string;
  expiresAt?: number | null;
  pinned?: boolean;
};
type Dialog = { kind: string; value?: PlatformResponse } | null;
type Approval = {
  domain: PlatformDomain;
  action: string;
  body: PlatformInput;
  approval: { id: string; specHash: string; expiresAt: number };
  scope: string;
  resolve: (result: unknown) => void;
  reject: (reason: unknown) => void;
} | null;

const array = <T,>(value: readonly T[] | null | undefined): T[] =>
  value ? [...value] : [];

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
  ["app-auth", "アプリ認証"],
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
const formText = (form: FormData, name: string) => {
  const value = form.get(name);
  if (typeof value !== "string" || !value) throw new Error(`${name} を入力してください`);
  return value;
};
const itemId = (item: PlatformItem, label: string) => {
  if (!item.id) throw new Error(`${label} の識別子がありません`);
  return item.id;
};
const requiredText = (value: string | undefined, label: string) => {
  if (!value) throw new Error(`${label} がありません`);
  return value;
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
const formatBytes = (value: number) => {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
};

function S3Storage({
  items,
  invoke,
  done,
}: {
  items: PlatformItem[];
  invoke: PlatformInvoke;
  done: PlatformDone;
}) {
  const [storeId, setStoreId] = useState("");
  const [objects, setObjects] = useState<PlatformItem[]>([]);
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
    setObjects(array<PlatformItem>(result?.objects));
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
                  storeId: itemId(selected, "Object Store"),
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
                              storeId: itemId(selected, "Object Store"),
                              operation: "get",
                              key: itemId({ ...object, id: object.key }, "Object"),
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
                              storeId: itemId(selected, "Object Store"),
                              operation: "delete",
                              key: itemId({ ...object, id: object.key }, "Object"),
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
            name: formText(form, "name"),
            quotaBytes: Number(form.get("quotaMb")) * 1024 * 1024,
            versioning: form.get("versioning") === "on",
            ...(endpoint
              ? {
                provider: {
                  endpoint,
                  bucket: formText(form, "bucket"),
                  prefix: String(form.get("prefix") ?? ""),
                  region: String(form.get("region") || "us-east-1"),
                  accessKeyId: formText(form, "accessKeyId"),
                  secretAccessKey: formText(form, "secretAccessKey"),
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

function Modal(
  { title, children, close }: { title: string; children: ReactNode; close: () => void },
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
      <section className="platform-modal" role="dialog" aria-modal="true" aria-label={title}>
        {children}
      </section>
    </div>
  );
}

export function Platform(
  { projectId, environmentId, tab, onTab, onRefresh, toast, onOpenNativeService }: Props,
) {
  const [state, setState] = useState<PlatformState | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupId, setGroupId] = useState<string | null>(null);
  const [items, setItems] = useState<PlatformItems>({});
  const [modal, setModal] = useState<Dialog>(null);
  const [approval, setApproval] = useState<Approval>(null);
  const [approving, setApproving] = useState(false);
  const [team, setTeam] = useState<PlatformResponse | null>(null);
  const [teamError, setTeamError] = useState("");
  const [observability, setObservability] = useState<
    { metrics: string; events: PlatformItem[] } | null
  >(null);
  const [observabilityError, setObservabilityError] = useState("");
  const [trafficServiceId, setTrafficServiceId] = useState("");
  const [trafficMinutes, setTrafficMinutes] = useState<60 | 1440>(60);
  const [traffic, setTraffic] = useState<TrafficData | null>(null);
  const [trafficError, setTrafficError] = useState("");
  const [trafficLoading, setTrafficLoading] = useState(false);
  const [statusPage, setStatusPage] = useState<StatusPageConfig | null>(null);
  const [statusPageProjectId, setStatusPageProjectId] = useState<string | null>(null);
  const [statusPageError, setStatusPageError] = useState("");
  const [leases, setLeases] = useState<PlatformItem[]>([]);
  const [queueId, setQueueId] = useState<string | null>(null);
  const [reloadGeneration, setReloadGeneration] = useState(0);
  const activeTab = tab && names.has(tab) ? tab : "overview";
  const environmentScope = `${projectId ?? ""}:${environmentId ?? ""}`;
  const scope = platformScope(projectId, environmentId, groupId);
  const latestEnvironmentScope = useRef(environmentScope);
  const latestScope = useRef(scope);
  const itemsScope = useRef(scope);
  const listRequests = useRef(new Map<string, Promise<PlatformItem[]>>());
  const pendingApproval = useRef<Approval>(null);
  const statusPageRequest = useRef(0);
  const trafficRequest = useRef(0);
  latestEnvironmentScope.current = environmentScope;
  latestScope.current = scope;
  const environment = useMemo(
    () =>
      array<PlatformItem>(state?.environments).find(
        (item) => item.id === environmentId && item.projectId === projectId,
      ) ?? null,
    [state, environmentId, projectId],
  );
  const grouped = Boolean(environment && groupId && groupId !== environment.id);
  const trafficServices = useMemo(
    () => array<PlatformItem>(state?.services).filter((service) =>
      service.environmentId === environmentId &&
      service.kind === "web" && array<string>(service.domains).length > 0
    ),
    [environmentId, projectId, state],
  );

  const refresh = useCallback(async () => {
    if (!projectId || !environmentId) return;
    const requestedEnvironmentScope = `${projectId}:${environmentId}`;
    const next = platformState(await api<unknown>("/state"));
    if (latestEnvironmentScope.current !== requestedEnvironmentScope) {
      return false;
    }
    const current = array<PlatformItem>(next.environments).find(
      (item) => item.id === environmentId && item.projectId === projectId,
    );
    if (!current) throw new Error("選択した環境が見つかりません");
    const result = await api<PlatformResponse>("/platform/groups/list", {
      method: "POST",
      body: { environmentId: current.id },
    });
    if (latestEnvironmentScope.current !== requestedEnvironmentScope) {
      return false;
    }
    if (!current.id) throw new Error("選択した環境の識別子がありません");
    const nextGroups: Group[] = [
      { id: current.id, name: "環境共通", pinned: true },
      ...array<Group>(result.groups?.filter((group): group is Group =>
        typeof group.id === "string" && typeof group.name === "string",
      )),
    ];
    setState(next);
    setGroups(nextGroups);
    setGroupId((
      old,
    ) => (nextGroups.some((group) => group.id === old) ? old : current.id ?? null));
    return true;
  }, [environmentId, projectId]);

  useEffect(() => {
    if (tab) void refresh().catch((error) => toast(error.message, true));
  }, [tab, refresh, toast]);
  useEffect(() => {
    if (activeTab !== "team" || !tab) return;
    let active = true;
    void api<PlatformResponse>("/team")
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
    if (activeTab !== "observability" || !tab || !projectId) return;
    let active = true;
    const request = ++statusPageRequest.current;
    setStatusPage(null);
    setStatusPageProjectId(null);
    setStatusPageError("");
    void api<StatusPageConfig>(`/projects/${projectId}/status-page`)
      .then((result) => {
        if (!active || statusPageRequest.current !== request) return;
        setStatusPage(result);
        setStatusPageProjectId(projectId);
        setStatusPageError("");
      })
      .catch((reason) => {
        if (!active || statusPageRequest.current !== request) return;
        setStatusPage(null);
        setStatusPageProjectId(null);
        setStatusPageError(
          reason instanceof Error ? reason.message : "ステータスページ設定を読み込めませんでした",
        );
      });
    return () => {
      active = false;
    };
  }, [activeTab, projectId, reloadGeneration, tab]);
  useEffect(() => {
    if (activeTab !== "observability" || !tab) return;
    let active = true;
    void Promise.all([
      api<string>("/observability/metrics"),
      api<PlatformResponse>("/observability/audit?limit=30"),
    ])
      .then(([metrics, audit]) => {
        if (active) {
          setObservability({
            metrics,
            events: array<PlatformItem>(audit.events),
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
    (includeGroup = true): PlatformInput => {
      if (!environment?.id) throw new Error("Canvasで環境を選択してください");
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
    async <Domain extends PlatformDomain, Action extends PlatformAction<Domain>>(
      domain: Domain,
      action: Action,
      input: PlatformOperationInput<Domain, Action>,
      includeGroup = true,
    ): Promise<PlatformOperationOutput<Domain, Action>> => {
      const requestedScope = scope;
      const body = Object.assign({}, base(includeGroup), input);
      const result = await api<unknown>(`/platform/${domain}/${action}`, {
        method: "POST",
        body,
      });
      if (isPlatformApprovalRequired(result)) {
        if (latestScope.current !== requestedScope) {
          throw new ApprovalCancelled();
        }
        if (pendingApproval.current) {
          throw new Error("別の承認を処理しています");
        }
        return await new Promise<PlatformOperationOutput<Domain, Action>>((resolve, reject) => {
          const pending = {
            domain,
            action,
            body,
            approval: result.approval,
            scope: requestedScope,
            resolve: (approvedResult: unknown) => {
              try {
                resolve(platformOperationOutput(domain, action, approvedResult));
              } catch (reason) {
                reject(reason);
              }
            },
            reject,
          };
          pendingApproval.current = pending;
          setApproval(pending);
        });
      }
      return platformOperationOutput(domain, action, result);
    },
    [base, scope],
  );
  const load = useCallback(
    async (domain: PlatformListDomain) => {
      const requestedScope = scope;
      if (
        itemsScope.current === requestedScope && items[domain] !== undefined
      ) return items[domain];
      const requestKey = `${requestedScope}:${domain}`;
      const existing = listRequests.current.get(requestKey);
      if (existing) return existing;
      let request: Promise<PlatformItem[]>;
      request = domain === "usage"
        ? invoke("usage", "list", { detail: true, limit: 20 })
          .then((result) => platformOperationList("usage", result))
        : invoke(domain, "list", {})
          .then((result) => platformOperationList(domain, result));
      request = request.then((values) => {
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
  const resourceList = array<PlatformItem>(state?.resources).filter(
    (item) => item.environmentId === environment?.id,
  );
  const services = array<PlatformItem>(state?.services).filter(
    (item) => item.environmentId === environment?.id,
  );

  useEffect(() => {
    if (!tab || !environment) return;
    const domains: Partial<Record<typeof activeTab, PlatformListDomain[]>> = {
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
      recovery: grouped ? ["policies", "pitr", "snapshots"] : ["policies", "pitr"],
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
                  {array<PlatformItem>(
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
                          await invoke("grants", "revoke", { id: itemId(item, "Capability") });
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
                  audience: formText(form, "audience"),
                  operations: [formText(form, "operation")],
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
          {([
            ["databases", "Database", "SQLは型付きの行操作だけで管理します。"],
            ["documents", "Document", "key / JSONの安全な読み書き。"],
            ["buckets", "Bucket", "値をkey単位で扱います。"],
            ["sites", "Static Site", "HTMLを公開して専用URLを開けます。"],
          ] as const).map(([domain, title, hint]) => (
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
                  await invoke(domain, "create", { name: formText(form, "name") });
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
      <PlatformTeam
        team={team}
        error={teamError}
        projects={array<PlatformItem>(state?.projects)}
        environments={array<PlatformItem>(state?.environments)}
        currentEnvironment={environment}
        invite={(body) =>
          api<PlatformItem>("/team/invitations", { method: "POST", body })}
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
        <ObservabilityPanel
          data={observability}
          error={observabilityError}
          projectId={projectId}
          environmentId={environmentId}
          onOpenNativeService={onOpenNativeService}
          exportMetrics={async () => {
            const result = await api<PlatformItem>(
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
        {projectId
          ? (
            <StatusPage
              key={projectId}
              projectId={projectId}
              config={statusPageProjectId === projectId ? statusPage : null}
              error={statusPageError}
              save={async (body) => {
                const request = ++statusPageRequest.current;
                const result = await api<StatusPageConfig>(
                  `/projects/${projectId}/status-page`,
                  { method: "PUT", body },
                );
                if (statusPageRequest.current !== request) return;
                setStatusPage(result);
                setStatusPageProjectId(projectId);
                setStatusPageError("");
                await done(
                  result.published
                    ? "ステータスページを公開しました"
                    : "ステータスページを非公開にしました",
                );
              }}
            />
          )
          : null}
      </div>
    );
  } else if (activeTab === "app-auth") {
    content = (
      <PlatformAppAuth
        projectId={projectId}
        environmentId={environmentId}
        services={array<PlatformItem>(state?.services).filter((service) => service.environmentId === environmentId)}
        done={done}
      />
    );
  } else if (activeTab === "automation") {
    content = (
      <PlatformAutomation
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
      : <PlatformRuntime
        items={items}
        openModal={(kind, value) => setModal({ kind, value })}
        invoke={invoke}
        done={done}
      />;
  } else if (activeTab === "recovery") {
    content = (
      <Recovery
        items={items}
        resources={resourceList}
        services={services}
        allServices={array<PlatformItem>(state?.services)}
        environments={array<PlatformItem>(state?.environments)}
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
    let result: PlatformItem | null = null;
    if (kind === "group") {
      result = await invoke(
        "groups",
        "create",
        {
          name: formText(form, "name"),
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
        resourceId: itemId(value, "Static Site"),
        expectedRevision: Number(value.revision ?? 1),
        files: { "index.html": encoded(form.get("html")) },
      });
    }
    if (kind === "resource-databases") {
      result = await invoke("databases", "insert", {
        resourceId: itemId(value, "Database"),
        id: formText(form, "id"),
        kind: formText(form, "recordKind"),
        value: json(form.get("value"), "値"),
        expectedRevision: 0,
      });
    }
    if (kind === "resource-buckets") {
      result = await invoke("buckets", "put", {
        resourceId: itemId(value, "Bucket"),
        key: formText(form, "key"),
        base64: encoded(form.get("content")),
        contentType: formText(form, "contentType"),
        expectedRevision: 0,
      });
    }
    if (kind === "resource-documents") {
      result = await invoke("documents", "put", {
        resourceId: itemId(value, "Document"),
        key: formText(form, "key"),
        value: json(form.get("value"), "値"),
        expectedRevision: 0,
      });
    }
    if (kind === "snapshot-restore") {
      result = await invoke("snapshots", "restore", {
        snapshotId: itemId(value, "Snapshot"),
        targetGroupId: formText(form, "targetGroupId"),
      });
    }
    if (kind === "scale") {
      result = await invoke("scale", "configure", {
        serviceId: itemId(value, "Service"),
        replicas: Number(form.get("replicas")),
        minReplicas: Number(form.get("minReplicas")),
        maxReplicas: Number(form.get("maxReplicas")),
        idleMs: Number(form.get("idle")) * 1000,
        wakeTimeoutMs: Number(form.get("wakeTimeout")) * 1000,
        wakeConcurrency: Number(form.get("wakeConcurrency")),
        ...(form.get("autoscale") === "on" ? { autoscale: {
          ...(String(form.get("targetCpu")) ? { targetCpuPercent: Number(form.get("targetCpu")) } : {}),
          ...(String(form.get("targetConcurrency")) ? { targetConcurrency: Number(form.get("targetConcurrency")) } : {}),
          cooldownMs: Number(form.get("cooldown")) * 1000,
        } } : {}),
      });
    }
    if (kind === "session-preview") {
      result = await invoke("sessions", "preview", {
        sessionId: itemId(value, "Session"),
        html: formText(form, "html"),
      });
    }
    if (kind === "session-dynamic") {
      result = await invoke("sessions", "publishDynamic", {
        sessionId: itemId(value, "Session"),
        timeoutMs: Number(form.get("timeoutMs")),
        maxConcurrent: Number(form.get("maxConcurrent")),
      });
    }
    if (kind === "session-file") {
      result = await invoke("sessions", "files", {
        sessionId: itemId(value, "Session"),
        fileAction: "write",
        path: formText(form, "path"),
        content: formText(form, "content"),
        expectedRevision: 0,
      });
    }
    if (kind === "session-sandbox") {
      result = await invoke("sessions", "sandbox", {
        sessionId: itemId(value, "Session"),
        command: ({
          test: ["npm", "run", "test"],
          build: ["npm", "run", "build"],
          "node-test": ["node", "--test", "test.mjs"],
        }[String(form.get("command"))] ?? (() => { throw new Error("実行コマンドを選択してください"); })()),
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
        resourceId: formText(form, "resourceId"),
      });
    }
    if (kind === "pitr-restore") {
      result = await invoke("pitr", "restore", {
        baselineId: formText(form, "baselineId"),
        targetTime: new Date(String(form.get("targetTime"))).toISOString(),
        environmentName: formText(form, "environmentName"),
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
            title="変更を確認"
            close={() => {
              if (approving) return;
              const pending = pendingApproval.current;
              pendingApproval.current = null;
              setApproval(null);
              setApproving(false);
              pending?.reject(new ApprovalCancelled());
            }}
          >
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
                    const result = await api<PlatformItem>(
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

function Recovery({
  items,
  resources,
  services,
  allServices,
  environments,
  environment,
  grouped,
  modal,
  invoke,
  done,
}: {
  items: PlatformItems;
  resources: PlatformItem[];
  services: PlatformItem[];
  allServices: PlatformItem[];
  environments: PlatformItem[];
  environment: PlatformItem | null;
  grouped: boolean;
  modal: (value: Dialog) => void;
  invoke: PlatformInvoke;
  done: PlatformDone;
}) {
  const postgres = resources.filter((resource: PlatformItem) =>
      resource.type === "postgresql"
    ),
    pitr = items.pitr?.[0] ?? {},
    baselines = array<PlatformItem>(pitr.baselines),
    restores = array<PlatformItem>(pitr.restores);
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
                  resourceId: formText(form, "resourceId"),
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

function Scale({
  items,
  services,
  modal,
}: {
  items: PlatformItems;
  services: PlatformItem[];
  modal: (value: Dialog) => void;
}) {
  const web = services.filter((service: PlatformItem) => service.kind === "web");
  return (
    <div className="platform-grid">
      <Card
        title="Public Web"
        hint="公開Webだけを複製・アイドル復帰の対象にします。"
      >
        {web.length
          ? (
            <ul className="platform-list">
              {web.map((item: PlatformItem) => (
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
}: {
  modal: Dialog;
  groups: Group[];
  groupId: string | null;
  resources: PlatformItem[];
  submit: (kind: string, form: FormData) => Promise<void>;
  close: () => void;
  invoke: PlatformInvoke;
  done: PlatformDone;
  state: PlatformState | null;
}) {
  if (!modal) return null;
  const kind = modal.kind,
    value = modal.value ?? {};
  const basic = (title: string, children: ReactNode) => (
    <Modal title={title} close={close}>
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
                  sessionId: requiredText(value.sessionId, "Session ID"),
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
        <Field label="負荷に応じて自動調整">
          <input name="autoscale" type="checkbox" />
        </Field>
        <Field label="CPU使用率の目標(%)">
          <input name="targetCpu" type="number" min="10" max="95" defaultValue="70" />
        </Field>
        <Field label="レプリカあたり同時リクエスト目標">
          <input name="targetConcurrency" type="number" min="1" defaultValue="20" />
        </Field>
        <Field label="自動調整の待機時間(秒)">
          <input name="cooldown" type="number" min="10" max="3600" defaultValue="60" />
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
            items={resources.filter((resource: PlatformItem) =>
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
