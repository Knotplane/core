import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ButtonHTMLAttributes, FormEvent, ReactNode } from "react";
import { api } from "./api";

type RecordValue = Record<string, any>;
type Props = {
  projectId: string | null;
  environmentId: string | null;
  tab: string | null;
  onTab: (tab: string | null) => void;
  onRefresh: () => void;
  toast: (message: string, error?: boolean) => void;
};
type Group = { id: string; name: string; expiresAt?: number | null; pinned?: boolean };
type Dialog = { kind: string; value?: RecordValue } | null;
type Approval = { domain: string; action: string; body: RecordValue; approval: RecordValue } | null;

const tabs = [
  ["overview", "運用"],
  ["data", "データ"],
  ["automation", "自動化"],
  ["runtime", "実行"],
  ["recovery", "復旧"],
  ["scale", "公開"],
] as const;
const names = new Set<string>(tabs.map(([id]) => id));
const array = <T,>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
export const platformScope = (
  projectId: string | null,
  environmentId: string | null,
  groupId: string | null,
) => `${projectId ?? ""}:${environmentId ?? ""}:${groupId ?? environmentId ?? ""}`;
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
    ? new Date(Number(value)).toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" })
    : "期限なし";
const namePattern = "[a-z][a-z0-9-]{0,62}";

function Card({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <section className="platform-card">
      <h3>{title}</h3>
      <p>{hint}</p>
      {children}
    </section>
  );
}
function Empty({ children }: { children: ReactNode }) {
  return <p className="platform-empty">{children}</p>;
}
function Button({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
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
        const published =
          kind === "sites" && sitesUrl && item.urlPath ? new URL(item.urlPath, sitesUrl).toString() : null;
        return (
          <li key={item.id ?? item.name}>
            <div>
              <strong>{item.name ?? item.id}</strong>
              <small>{item.status ?? item.id}</small>
            </div>
            <div>
              {published ? (
                <a target="_blank" rel="noreferrer" href={published}>
                  公開URL
                </a>
              ) : null}
              {kind === "snapshots" ? (
                <Button onClick={() => onSnapshot?.(item)}>別Groupへ復元</Button>
              ) : ["databases", "documents", "buckets", "sites", "queues"].includes(kind) ? (
                <Button onClick={() => onResource?.(item, kind)}>
                  {kind === "queues" ? "選択" : "追加"}
                </Button>
              ) : null}
            </div>
          </li>
        );
      })}
    </ul>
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
    setBusy(true);
    setError("");
    try {
      await submit(new FormData(event.currentTarget));
      event.currentTarget.reset();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "処理に失敗しました");
    } finally {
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

function Modal({ children, close }: { children: ReactNode; close: () => void }) {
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

export function Platform({ projectId, environmentId, tab, onTab, onRefresh, toast }: Props) {
  const [state, setState] = useState<RecordValue | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupId, setGroupId] = useState<string | null>(null);
  const [items, setItems] = useState<Record<string, RecordValue[]>>({});
  const [modal, setModal] = useState<Dialog>(null);
  const [approval, setApproval] = useState<Approval>(null);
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

  const refresh = useCallback(async () => {
    if (!projectId || !environmentId) return;
    const requestedEnvironmentScope = `${projectId}:${environmentId}`;
    const next = await api<RecordValue>("/state");
    if (latestEnvironmentScope.current !== requestedEnvironmentScope) return false;
    const current = array<RecordValue>(next.environments).find(
      (item) => item.id === environmentId && item.projectId === projectId,
    );
    if (!current) throw new Error("選択した環境が見つかりません");
    const result = await api<RecordValue>("/platform/groups/list", {
      method: "POST",
      body: { environmentId: current.id },
    });
    if (latestEnvironmentScope.current !== requestedEnvironmentScope) return false;
    const nextGroups = [{ id: current.id, name: "環境共通", pinned: true }, ...array<Group>(result.groups)];
    setState(next);
    setGroups(nextGroups);
    setGroupId((old) => (nextGroups.some((group) => group.id === old) ? old : current.id));
    return true;
  }, [environmentId, projectId]);

  useEffect(() => {
    if (tab) void refresh().catch((error) => toast(error.message, true));
  }, [tab, refresh, toast]);
  useEffect(() => {
    itemsScope.current = scope;
    listRequests.current.clear();
    setItems({});
    setLeases([]);
    setQueueId(null);
    setModal(null);
    setApproval(null);
  }, [scope]);

  const base = useCallback(
    (includeGroup = true) => {
      if (!environment) throw new Error("Canvasで環境を選択してください");
      return {
        environmentId: environment.id,
        ...(includeGroup && groupId && groupId !== environment.id ? { groupId } : {}),
      };
    },
    [environment, groupId],
  );
  const invoke = useCallback(
    async (domain: string, action = "list", input: RecordValue = {}, includeGroup = true) => {
      const requestedScope = scope;
      const body = { ...base(includeGroup), ...input };
      const result = await api<RecordValue>(`/platform/${domain}/${action}`, { method: "POST", body });
      if (result.approvalRequired) {
        if (latestScope.current === requestedScope)
          setApproval({ domain, action, body, approval: result.approval });
        return null;
      }
      return result;
    },
    [base, scope],
  );
  const load = useCallback(
    async (domain: string) => {
      const requestedScope = scope;
      if (itemsScope.current === requestedScope && items[domain] !== undefined) return items[domain];
      const requestKey = `${requestedScope}:${domain}`;
      const existing = listRequests.current.get(requestKey);
      if (existing) return existing;
      let request: Promise<RecordValue[]>;
      request = invoke(domain).then((result) => {
        const values = ["grants", "pitr", "usage"].includes(domain)
          ? result
            ? [result]
            : []
          : array<RecordValue>(result?.[domain] ?? result);
        if (latestScope.current === requestedScope && listRequests.current.get(requestKey) === request)
          setItems((old) => ({ ...old, [domain]: values }));
        return values;
      });
      listRequests.current.set(requestKey, request);
      try {
        return await request;
      } finally {
        if (listRequests.current.get(requestKey) === request) listRequests.current.delete(requestKey);
      }
    },
    [invoke, items, scope],
  );
  const done = useCallback(
    async (message = "保存しました") => {
      const requestedScope = scope;
      if (latestScope.current !== requestedScope) return;
      toast(message);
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
      data: grouped ? ["databases", "documents", "buckets", "sites"] : [],
      automation: ["queues", "cron", "mail", "actors", "workflows", "templates"],
      runtime: grouped ? ["workers", "sessions", "usage", "bindings", "documents", "app-tools"] : [],
      recovery: ["policies", "pitr", ...(grouped ? ["snapshots"] : [])],
      scale: ["scale"],
    };
    for (const domain of domains[activeTab] ?? [])
      void load(domain).catch((error) => toast(error.message, true));
  }, [activeTab, environment, grouped, groupId, load, reloadGeneration, toast]);

  if (!tab) return null;
  if (!projectId || !environmentId)
    return (
      <>
        <aside id="platform-drawer" className="platform-drawer">
          <DrawerHeader active={activeTab} onTab={onTab} close={() => onTab(null)} />
          <div className="platform-body">
            <Empty>Canvasで環境を選択してください。</Empty>
          </div>
        </aside>
        <div id="platform-shade" className="platform-shade" onClick={() => onTab(null)} />
      </>
    );
  const group = groups.find((item) => item.id === groupId);
  const needGroup = (feature: string) => (
    <section className="platform-requires-group">
      <h3>{feature}にはResource Groupが必要です</h3>
      <p>環境内のサービス通信は共有のまま、データ・実行・権限の寿命だけをGroupで管理します。</p>
      <button className="button primary" onClick={() => setModal({ kind: "group" })}>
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
  if (activeTab === "overview")
    content = !grouped ? (
      needGroup("Snapshot、Capability、Plugin")
    ) : (
      <div className="platform-grid">
        <Card title="Snapshot" hint="Groupの状態を保存し、別の新しいGroupに復元できます。">
          <List
            items={items.snapshots ?? []}
            kind="snapshots"
            onSnapshot={(item) => setModal({ kind: "snapshot-restore", value: item })}
          />
          <Form
            label="Snapshotを作成"
            submit={async (form) => {
              await invoke("snapshots", "create", { ttlMs: Number(form.get("ttl")) });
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
        <Card title="Capability" hint="発行したトークンは画面に保存・再表示しません。">
          {(items.grants?.[0]?.capabilities ?? items.grants ?? []).length ? (
            <ul className="platform-list">
              {array<RecordValue>(items.grants?.[0]?.capabilities ?? items.grants).map((item) => (
                <li key={item.id}>
                  <div>
                    <strong>{item.audience}</strong>
                    <small>
                      {array<string>(item.operations).join(", ")} / {when(item.expiresAt)}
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
          ) : (
            <Empty>追加のCapabilityはありません。</Empty>
          )}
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
              <input name="audience" required pattern={namePattern} placeholder="deploy-bot" />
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
  else if (activeTab === "data")
    content = !grouped ? (
      needGroup("Database、Document、Bucket、Static Site")
    ) : (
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
              onResource={(value, kind) => setModal({ kind: `resource-${kind}`, value })}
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
      </div>
    );
  else if (activeTab === "automation")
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
  else if (activeTab === "runtime")
    content = !grouped ? (
      needGroup("Worker、Session、Custom Binding")
    ) : (
      <Runtime items={items} modal={setModal} invoke={invoke} done={done} />
    );
  else if (activeTab === "recovery")
    content = (
      <Recovery
        items={items}
        resources={resourceList}
        grouped={grouped}
        modal={setModal}
        invoke={invoke}
        done={done}
      />
    );
  else content = <Scale items={items} services={services} modal={setModal} />;

  const submitModal = async (kind: string, form: FormData) => {
    const value = modal?.value ?? {};
    let result: RecordValue | null = null;
    if (kind === "group") {
      result = await invoke(
        "groups",
        "create",
        {
          name: form.get("name"),
          expiresAt: form.get("ttl") === "never" ? null : Date.now() + Number(form.get("ttl")),
        },
        false,
      );
      if (result?.id) setGroupId(result.id);
    }
    if (kind === "resource-sites")
      result = await invoke("sites", "publish", {
        resourceId: value.id,
        expectedRevision: Number(value.revision ?? 1),
        files: { "index.html": encoded(form.get("html")) },
      });
    if (kind === "resource-databases")
      result = await invoke("databases", "insert", {
        resourceId: value.id,
        id: form.get("id"),
        kind: form.get("recordKind"),
        value: json(form.get("value"), "値"),
        expectedRevision: 0,
      });
    if (kind === "resource-buckets")
      result = await invoke("buckets", "put", {
        resourceId: value.id,
        key: form.get("key"),
        base64: encoded(form.get("content")),
        contentType: form.get("contentType"),
        expectedRevision: 0,
      });
    if (kind === "resource-documents")
      result = await invoke("documents", "put", {
        resourceId: value.id,
        key: form.get("key"),
        value: json(form.get("value"), "値"),
        expectedRevision: 0,
      });
    if (kind === "snapshot-restore")
      result = await invoke("snapshots", "restore", {
        snapshotId: value.id,
        targetGroupId: form.get("targetGroupId"),
      });
    if (kind === "scale")
      result = await invoke("scale", "configure", {
        serviceId: value.id,
        replicas: Number(form.get("replicas")),
        minReplicas: Number(form.get("minReplicas")),
        maxReplicas: Number(form.get("maxReplicas")),
        idleMs: Number(form.get("idle")) * 1000,
        wakeTimeoutMs: Number(form.get("wakeTimeout")) * 1000,
        wakeConcurrency: Number(form.get("wakeConcurrency")),
      });
    if (kind === "session-preview")
      result = await invoke("sessions", "preview", { sessionId: value.id, html: form.get("html") });
    if (kind === "session-dynamic")
      result = await invoke("sessions", "publishDynamic", {
        sessionId: value.id,
        timeoutMs: Number(form.get("timeoutMs")),
        maxConcurrent: Number(form.get("maxConcurrent")),
      });
    if (kind === "session-file")
      result = await invoke("sessions", "files", {
        sessionId: value.id,
        fileAction: "write",
        path: form.get("path"),
        content: form.get("content"),
        expectedRevision: 0,
      });
    if (kind === "session-sandbox") {
      result = await invoke("sessions", "sandbox", {
        sessionId: value.id,
        command: {
          test: ["npm", "run", "test"],
          build: ["npm", "run", "build"],
          "node-test": ["node", "--test", "test.mjs"],
        }[String(form.get("command"))],
        artifacts: String(form.get("artifact") ?? "").trim() ? [String(form.get("artifact"))] : [],
        timeoutMs: Number(form.get("timeoutMs")),
      });
      setModal({ kind: "sandbox-result", value: { ...result, sessionId: value.id } });
      return;
    }
    if (kind === "pitr-baseline")
      result = await invoke("pitr", "create-baseline", { resourceId: form.get("resourceId") });
    if (kind === "pitr-restore")
      result = await invoke("pitr", "restore", {
        baselineId: form.get("baselineId"),
        targetTime: new Date(String(form.get("targetTime"))).toISOString(),
        environmentName: form.get("environmentName"),
      });
    if (result?.urlPath && state?.sitesUrl)
      window.open(new URL(result.urlPath, state.sitesUrl).toString(), "_blank", "noopener,noreferrer");
    if (result === null) return;
    await done();
  };

  return (
    <>
      <aside id="platform-drawer" className="platform-drawer" aria-label="環境の運用">
        <DrawerHeader active={activeTab} onTab={onTab} close={() => onTab(null)} />
        <div className="platform-body">
          {groupBar}
          <div key={scope}>{content}</div>
        </div>
      </aside>
      <div id="platform-shade" className="platform-shade" onClick={() => onTab(null)} />
      {modal ? (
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
      ) : null}
      {approval ? (
        <Modal close={() => setApproval(null)}>
          <h2>変更を確認</h2>
          <p>この操作を{when(approval.approval.expiresAt)}までに承認します。内容は承認後に変更できません。</p>
          <div className="platform-actions">
            <Button onClick={() => setApproval(null)}>戻る</Button>
            <button
              className="button primary"
              onClick={async () => {
                try {
                  await api(`/platform/${approval.domain}/${approval.action}`, {
                    method: "POST",
                    body: {
                      ...approval.body,
                      approval: { id: approval.approval.id, specHash: approval.approval.specHash },
                    },
                  });
                  setApproval(null);
                  await done("変更を適用しました");
                } catch (error) {
                  toast(error instanceof Error ? error.message : "適用に失敗しました", true);
                }
              }}
            >
              承認して実行
            </button>
          </div>
        </Modal>
      ) : null}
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
          <button key={id} className={id === active ? "active" : ""} onClick={() => onTab(id)}>
            {label}
          </button>
        ))}
      </nav>
    </>
  );
}

function Automation({ items, queueId, setQueueId, leases, setLeases, invoke, done }: RecordValue) {
  const queues = items.queues ?? [];
  return (
    <div className="platform-grid">
      <Card title="Queue" hint="送信、受信、確認まで試せます。">
        <List items={queues} kind="queues" onResource={(item) => setQueueId(item.id)} />{" "}
        <Form
          submit={async (form) => {
            await invoke("queues", "create", { name: form.get("name") });
            await done();
          }}
        >
          <Field label="名前">
            <input name="name" required pattern={namePattern} placeholder="jobs" />
          </Field>
        </Form>
        {queueId ? (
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
                const found = array<RecordValue>(await invoke("queues", "receive", { queueId, limit: 1 }));
                setLeases((old: RecordValue[]) => [...old, ...found.map((item) => ({ ...item, queueId }))]);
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
        ) : (
          <Empty>Queueを選択すると送受信できます。</Empty>
        )}
      </Card>
      <Card title="Cron" hint="曜日・月・タイムゾーンを含む5項目の式でQueueに送信します。">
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
            <input name="allowedFrom" type="email" required placeholder="noreply@example.com" />
          </Field>
          <Field label="受信トークン">
            <input name="inboundToken" type="password" autoComplete="off" required />
          </Field>
        </Form>
      </Card>
      <Card title="Actor / Workflow" hint="状態を持つ処理、開始・待機・再開可能な処理です。">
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
      <Card title="AI構成の下書き" hint="要求からChangeの下書きを作ります。適用や承認は別操作です。">
        <Form
          label="下書きを作成"
          submit={async (form) => {
            await invoke("mcp", "ai_propose", { request: form.get("request") });
            await done();
          }}
        >
          <Field label="やりたいこと">
            <textarea name="request" required placeholder="QueueとWorkerを使う検証環境を作りたい" />
          </Field>
        </Form>
      </Card>
    </div>
  );
}

function Runtime({ items, modal, invoke, done }: RecordValue) {
  const workers = items.workers ?? [],
    sessions = items.sessions ?? [],
    docs = items.documents ?? [],
    bindings = items.bindings ?? [],
    tools = items["app-tools"] ?? [];
  const action = async (domain: string, name: string, body: RecordValue, message = "保存しました") => {
    await invoke(domain, name, body);
    await done(message);
  };
  return (
    <div className="platform-grid">
      <Card
        title="Worker"
        hint="信頼したコードだけを、期限付きで隔離実行します。関数全体を入力してください。"
      >
        {workers.length ? (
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
                    onClick={() => action("workers", "stop", { workerId: item.id }, "Workerを停止しました")}
                  >
                    停止
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <Empty>Workerはまだありません。</Empty>
        )}
        <Form
          label="登録"
          submit={async (form) => {
            await action("workers", "create", {
              name: form.get("name"),
              trusted: true,
              code: encoded(form.get("code")),
              expiresInSeconds: Number(form.get("expires")),
            });
          }}
        >
          <Field label="名前">
            <input name="name" required placeholder="hello-worker" />
          </Field>
          <Field label="コード">
            <textarea name="code" defaultValue={'async (input) => ({ message: "hello", input })'} />
          </Field>
          <Field label="有効時間">
            <select name="expires">
              <option value="3600">1時間</option>
              <option value="86400">24時間</option>
            </select>
          </Field>
        </Form>
      </Card>
      <Card title="Session" hint="テスト用の実行状態、ファイル、Sandbox、Previewを管理します。">
        {sessions.length ? (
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
                  {item.status === "ready" ? (
                    <Button
                      onClick={() =>
                        action("sessions", "start", { sessionId: item.id }, "Sessionを更新しました")
                      }
                    >
                      開始
                    </Button>
                  ) : null}
                  {item.status === "running" ? (
                    <Button
                      onClick={() =>
                        action("sessions", "pause", { sessionId: item.id }, "Sessionを更新しました")
                      }
                    >
                      一時停止
                    </Button>
                  ) : null}
                  {item.status === "paused" ? (
                    <Button
                      onClick={() =>
                        action("sessions", "resume", { sessionId: item.id }, "Sessionを更新しました")
                      }
                    >
                      再開
                    </Button>
                  ) : null}
                  <Button onClick={() => modal({ kind: "session-preview", value: item })}>静的Preview</Button>
                  {item.workerId ? (
                    <Button onClick={() => modal({ kind: "session-dynamic", value: item })}>
                      動的サイト
                    </Button>
                  ) : null}
                  <Button onClick={() => modal({ kind: "session-sandbox", value: item })}>Sandbox</Button>
                  <Button onClick={() => modal({ kind: "session-file", value: item })}>ファイル</Button>
                  <Button
                    onClick={() =>
                      action("sessions", "close", { sessionId: item.id }, "Sessionを更新しました")
                    }
                  >
                    閉じる
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <Empty>Sessionはまだありません。</Empty>
        )}
        <Form
          label="Sessionを作成"
          submit={async (form) => {
            await action("sessions", "create", {
              name: form.get("name"),
              ...(form.get("workerId") ? { workerId: form.get("workerId") } : {}),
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
        {bindings.length ? (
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
                    action("bindings", "revoke", { bindingId: item.id }, "Bindingを無効化しました")
                  }
                >
                  無効化
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <Empty>Bindingはまだありません。</Empty>
        )}
        {docs.length && workers.length ? (
          <Form
            label="Bindingを作成"
            submit={async (form) => {
              const [targetDomain, targetAction] = String(form.get("target")).split(".");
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
              <input name="name" required pattern={namePattern} placeholder="profiles-read" />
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
        ) : (
          <Empty>先にWorkerとDocumentを作成してください。</Empty>
        )}
      </Card>
      <Card title="Application Tool" hint="このWorkerだけが呼べる、読み取り専用の名前付き操作です。">
        {tools.length ? (
          <ul className="platform-list">
            {tools.map((item: RecordValue) => (
              <li key={item.id}>
                <div>
                  <strong>{item.name}</strong>
                  <small>
                    {item.targetDomain}.{item.targetAction} / {when(item.expiresAt)}
                  </small>
                </div>
                <Button
                  onClick={() =>
                    action("app-tools", "revoke", { toolId: item.id }, "Application Toolを無効化しました")
                  }
                >
                  無効化
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <Empty>Application Toolはまだありません。</Empty>
        )}
        {docs.length && workers.length ? (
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
              <input name="name" required pattern={namePattern} placeholder="guild-read" />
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
        ) : null}
      </Card>
      <Card title="使用量" hint="このGroupの実行結果です。">
        <dl className="platform-metrics">
          <div>
            <dt>実行</dt>
            <dd>{items.usage?.[0]?.runs ?? 0}</dd>
          </div>
          <div>
            <dt>成功</dt>
            <dd>{items.usage?.[0]?.succeeded ?? 0}</dd>
          </div>
          <div>
            <dt>時間</dt>
            <dd>{items.usage?.[0]?.durationMs ?? 0}ms</dd>
          </div>
        </dl>
      </Card>
    </div>
  );
}

function Recovery({ items, resources, grouped, modal, invoke, done }: RecordValue) {
  const postgres = resources.filter((resource: RecordValue) => resource.type === "postgresql"),
    pitr = items.pitr?.[0] ?? {},
    baselines = array<RecordValue>(pitr.baselines),
    restores = array<RecordValue>(pitr.restores);
  return (
    <div className="platform-grid">
      <Card title="バックアップ" hint="PostgreSQLのスケジュール、世代数、オフサイトコピーを設定します。">
        <List items={items.policies ?? []} kind="policies" />
        {postgres.length ? (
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
        ) : (
          <Empty>PostgreSQLを作成すると保護できます。</Empty>
        )}
      </Card>
      <Card title="PITR" hint="指定時点の復元は別の環境にだけ作成されます。">
        {baselines.length ? (
          <List items={baselines} kind="pitr" />
        ) : (
          <Empty>PITR baselineはまだありません。</Empty>
        )}
        {postgres.length ? (
          <Button onClick={() => modal({ kind: "pitr-baseline" })}>Baselineを作成</Button>
        ) : null}
        {baselines.some((item) => item.status === "succeeded") ? (
          <Button
            onClick={() =>
              modal({
                kind: "pitr-restore",
                value: { baselines: baselines.filter((item) => item.status === "succeeded") },
              })
            }
          >
            別環境へ復元
          </Button>
        ) : null}
        {restores.length ? <List items={restores} kind="pitr" /> : null}
      </Card>
      {grouped ? (
        <Card title="Snapshot" hint="別の新しいGroupだけに復元できます。">
          <List
            items={items.snapshots ?? []}
            kind="snapshots"
            onSnapshot={(item) => modal({ kind: "snapshot-restore", value: item })}
          />
        </Card>
      ) : (
        <section className="platform-requires-group">
          <h3>SnapshotにはResource Groupが必要です</h3>
        </section>
      )}
    </div>
  );
}
function Scale({ items, services, modal }: RecordValue) {
  const web = services.filter((service: RecordValue) => service.kind === "web");
  return (
    <div className="platform-grid">
      <Card title="Public Web" hint="公開Webだけを複製・アイドル復帰の対象にします。">
        {web.length ? (
          <ul className="platform-list">
            {web.map((item: RecordValue) => (
              <li key={item.id}>
                <div>
                  <strong>{item.name}</strong>
                  <small>{item.status ?? item.desired ?? ""}</small>
                </div>
                <Button onClick={() => modal({ kind: "scale", value: item })}>設定</Button>
              </li>
            ))}
          </ul>
        ) : (
          <Empty>公開Webサービスがありません。</Empty>
        )}
      </Card>
      <Card title="現在の設定" hint="0 replicaにする場合はアイドル復帰時間が必要です。">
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
  if (kind === "token")
    return basic(
      "Capabilityを発行しました",
      <>
        <p>このトークンは今回だけ表示します。安全な場所にコピーしてください。</p>
        <textarea className="platform-token" readOnly value={value.token ?? ""} />
        <div className="platform-actions">
          <button className="button primary" onClick={close}>
            コピー済み
          </button>
        </div>
      </>,
    );
  if (kind === "result")
    return basic("Workerの実行結果", <pre className="platform-result">{JSON.stringify(value, null, 2)}</pre>);
  if (kind === "sandbox-result") {
    const artifacts = array<string>(value.output?.artifacts);
    return basic(
      "Sandboxの実行結果",
      <>
        <p>
          {value.status ?? "unknown"} / {value.durationMs ?? 0}ms {value.error ? `/ ${value.error}` : ""}
        </p>
        <pre className="platform-result">{JSON.stringify(value.output ?? value, null, 2)}</pre>
        {artifacts.includes("index.html") ? (
          <button
            className="button primary"
            onClick={async () => {
              const result = await invoke("sessions", "preview", {
                sessionId: value.sessionId,
                paths: artifacts,
              });
              if (!result?.urlPath || !state?.sitesUrl)
                throw new Error("Preview URLを構成できません。Sites originを確認してください。");
              window.open(
                new URL(result.urlPath, state.sitesUrl).toString(),
                "_blank",
                "noopener,noreferrer",
              );
            }}
          >
            成果物をPreview
          </button>
        ) : null}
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
  if (kind === "group")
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
  if (kind === "resource-sites")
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
  if (kind === "resource-databases")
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
  if (kind === "resource-buckets")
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
  if (kind === "resource-documents")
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
  if (kind === "snapshot-restore") {
    const targets = groups.filter((group: Group) => group.id !== groupId && !group.pinned);
    return basic(
      "Snapshotを復元",
      <>
        {targets.length ? (
          <Form label="承認へ進む" submit={(form) => submit(kind, form)}>
            <p>現在のGroupへは戻せません。新しい空のGroupを選びます。</p>
            <Field label="復元先 Group">
              <select name="targetGroupId">
                <SelectOptions items={targets} />
              </select>
            </Field>
          </Form>
        ) : (
          <Empty>先に復元先の新しいGroupを作成してください。</Empty>
        )}
      </>,
    );
  }
  if (kind === "scale")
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
          <input name="wakeTimeout" type="number" min="1" max="120" defaultValue="30" />
        </Field>
        <Field label="同時復帰上限">
          <input name="wakeConcurrency" type="number" min="1" max="64" defaultValue="16" />
        </Field>
      </>,
    );
  if (kind === "session-preview")
    return submitForm(
      "Session Preview",
      <>
        <p>このHTMLだけを一時的な公開サイトとして開きます。Sessionを閉じるとPreviewも閉じます。</p>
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
  if (kind === "session-dynamic")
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
  if (kind === "session-file")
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
  if (kind === "session-sandbox")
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
          <input name="artifact" defaultValue="index.html" pattern="[A-Za-z0-9][A-Za-z0-9._/-]{0,159}" />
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
  if (kind === "pitr-baseline")
    return submitForm(
      "PITR baseline",
      <Field label="PostgreSQL">
        <select name="resourceId">
          <SelectOptions
            items={resources.filter((resource: RecordValue) => resource.type === "postgresql")}
          />
        </select>
      </Field>,
      "Baselineを作成",
    );
  if (kind === "pitr-restore")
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
          <input name="environmentName" required placeholder="restore-2026-12-12" />
        </Field>
      </>,
      "別環境へ復元",
    );
  return null;
}
