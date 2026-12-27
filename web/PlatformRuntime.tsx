import type { PlatformDone, PlatformInvoke, PlatformItem, PlatformItems, PlatformResponse } from "./platform-types";
import { Button, Card, Empty, Field, Form, SelectOptions } from "./PlatformUi";

type PlatformRuntimeProps = {
  items: PlatformItems;
  openModal: (kind: string, value?: PlatformResponse) => void;
  invoke: PlatformInvoke;
  done: PlatformDone;
};

const namePattern = "[a-z][a-z0-9-]{0,62}";

function formText(form: FormData, name: string) {
  const value = form.get(name);
  if (typeof value !== "string" || !value) throw new Error(`${name} を入力してください`);
  return value;
}

function itemId(item: PlatformItem, label: string) {
  if (!item.id) throw new Error(`${label} の識別子がありません`);
  return item.id;
}

function encoded(value: FormDataEntryValue | null) {
  return btoa(unescape(encodeURIComponent(String(value ?? ""))))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function when(value?: number | null) {
  return value
    ? new Date(Number(value)).toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" })
    : "期限なし";
}

export function PlatformRuntime({ items, openModal, invoke, done }: PlatformRuntimeProps) {
  const workers = items.workers ?? [];
  const sessions = items.sessions ?? [];
  const documents = items.documents ?? [];
  const bindings = items.bindings ?? [];
  const tools = items["app-tools"] ?? [];
  return <div className="platform-grid">
    <Card title="Worker" hint="信頼したコードだけを、期限付きで隔離実行します。JavaScript関数またはTypeScriptのdefault handlerを入力してください。">
      {workers.length ? <ul className="platform-list">{workers.map((item) => <li key={item.id}>
        <div><strong>{item.name}</strong><small>{item.status} / {when(item.expiresAt)}</small></div>
        <div>
          <Button onClick={async () => {
            const result = await invoke("workers", "run", { workerId: itemId(item, "Worker"), input: {}, idempotencyKey: crypto.randomUUID() });
            openModal("result", result);
          }}>実行</Button>
          <Button onClick={async () => {
            await invoke("workers", "stop", { workerId: itemId(item, "Worker") });
            await done("Workerを停止しました");
          }}>停止</Button>
        </div>
      </li>)}</ul> : <Empty>Workerはまだありません。</Empty>}
      <Form label="登録" submit={async (form) => {
        const language = formText(form, "language");
        if (language !== "javascript" && language !== "typescript") throw new Error("形式が不正です");
        await invoke("workers", "create", {
          name: formText(form, "name"), trusted: true, language, code: encoded(form.get("code")), expiresInSeconds: Number(form.get("expires")),
        });
        await done();
      }}>
        <Field label="名前"><input name="name" required placeholder="hello-worker" /></Field>
        <Field label="コード"><textarea name="code" defaultValue={'async (input) => ({ message: "hello", input })'} /></Field>
        <Field label="形式"><select name="language" defaultValue="javascript"><option value="javascript">JavaScript 関数</option><option value="typescript">TypeScript default handler</option></select></Field>
        <p className="platform-form-note">TypeScriptは `export default async (input) =&gt; (&#123; ... &#125;)` の単一handlerだけを登録できます。</p>
        <Field label="有効時間"><select name="expires"><option value="3600">1時間</option><option value="86400">24時間</option></select></Field>
      </Form>
    </Card>
    <Card title="Session" hint="テスト用の実行状態、ファイル、Sandbox、Previewを管理します。">
      {sessions.length ? <ul className="platform-list">{sessions.map((item) => <li key={item.id}>
        <div><strong>{item.name}</strong><small>{item.status} / {when(item.expiresAt)}</small></div>
        <div>
          {item.status === "ready" ? <SessionAction action="start" item={item} invoke={invoke} done={done} /> : null}
          {item.status === "running" ? <SessionAction action="pause" item={item} invoke={invoke} done={done} /> : null}
          {item.status === "paused" ? <SessionAction action="resume" item={item} invoke={invoke} done={done} /> : null}
          <Button onClick={() => openModal("session-preview", item)}>静的Preview</Button>
          {item.workerId ? <Button onClick={() => openModal("session-dynamic", item)}>動的サイト</Button> : null}
          <Button onClick={() => openModal("session-sandbox", item)}>Sandbox</Button>
          <Button onClick={() => openModal("session-file", item)}>ファイル</Button>
          <SessionAction action="close" item={item} invoke={invoke} done={done} />
        </div>
      </li>)}</ul> : <Empty>Sessionはまだありません。</Empty>}
      <Form label="Sessionを作成" submit={async (form) => {
        const workerId = form.get("workerId");
        await invoke("sessions", "create", { name: formText(form, "name"), ...(typeof workerId === "string" && workerId ? { workerId } : {}) });
        await done();
      }}>
        <Field label="名前"><input name="name" required placeholder="test-run" /></Field>
        <Field label="Worker"><select name="workerId"><option value="">なし</option><SelectOptions items={workers} /></select></Field>
      </Form>
    </Card>
    <Card title="Binding" hint="WorkerからDocumentの決めた操作だけを実行します。URLや資格情報は指定できません。">
      {bindings.length ? <ul className="platform-list">{bindings.map((item) => <li key={item.id}>
        <div><strong>{item.name}</strong><small>{item.targetDomain}.{item.targetAction} / {item.status}</small></div>
        <Button onClick={async () => { await invoke("bindings", "revoke", { bindingId: itemId(item, "Binding") }); await done("Bindingを無効化しました"); }}>無効化</Button>
      </li>)}</ul> : <Empty>Bindingはまだありません。</Empty>}
      {documents.length && workers.length ? <Form label="Bindingを作成" submit={async (form) => {
        const targetAction = formText(form, "target") === "documents.get" ? "get" : "put";
        await invoke("bindings", "create", {
          name: formText(form, "name"), workerId: formText(form, "workerId"), targetDomain: "documents", targetAction, targetResourceId: formText(form, "targetResourceId"),
        });
        await done();
      }}>
        <Field label="名前"><input name="name" required pattern={namePattern} placeholder="profiles-read" /></Field>
        <Field label="Worker"><select name="workerId"><SelectOptions items={workers} /></select></Field>
        <Field label="対象Document"><select name="targetResourceId"><SelectOptions items={documents} /></select></Field>
        <Field label="許可"><select name="target"><option value="documents.get">読む</option><option value="documents.put">書く</option></select></Field>
      </Form> : <Empty>先にWorkerとDocumentを作成してください。</Empty>}
    </Card>
    <Card title="Application Tool" hint="このWorkerだけが呼べる、読み取り専用の名前付き操作です。">
      {tools.length ? <ul className="platform-list">{tools.map((item) => <li key={item.id}>
        <div><strong>{item.name}</strong><small>{item.targetDomain}.{item.targetAction} / {when(item.expiresAt)}</small></div>
        <Button onClick={async () => { await invoke("app-tools", "revoke", { toolId: itemId(item, "Application Tool") }); await done("Application Toolを無効化しました"); }}>無効化</Button>
      </li>)}</ul> : <Empty>Application Toolはまだありません。</Empty>}
      {documents.length && workers.length ? <Form label="読むToolを登録" submit={async (form) => {
        await invoke("app-tools", "create", {
          name: formText(form, "name"), workerId: formText(form, "workerId"), targetDomain: "documents", targetAction: "get", targetResourceId: formText(form, "targetResourceId"), expiresAt: Date.now() + Number(form.get("expires")) * 1000,
        });
        await done();
      }}>
        <Field label="名前"><input name="name" required pattern={namePattern} placeholder="guild-read" /></Field>
        <Field label="Worker"><select name="workerId"><SelectOptions items={workers} /></select></Field>
        <Field label="対象Document"><select name="targetResourceId"><SelectOptions items={documents} /></select></Field>
        <Field label="有効時間"><select name="expires"><option value="3600">1時間</option><option value="86400">24時間</option></select></Field>
      </Form> : null}
    </Card>
    <UsageReport usage={items.usage?.[0]} />
  </div>;
}

function SessionAction({ action, item, invoke, done }: {
  action: "start" | "pause" | "resume" | "close";
  item: PlatformItem;
  invoke: PlatformInvoke;
  done: PlatformDone;
}) {
  const labels = { start: "開始", pause: "一時停止", resume: "再開", close: "閉じる" };
  return <Button onClick={async () => {
    await invoke("sessions", action, { sessionId: itemId(item, "Session") });
    await done("Sessionを更新しました");
  }}>{labels[action]}</Button>;
}

function UsageReport({ usage }: { usage?: PlatformItem }) {
  const runs = Array.isArray(usage?.recentRuns) ? usage.recentRuns : [];
  const measurements = usage?.measurements ?? {};
  const measured = Object.entries(measurements).filter(([, value]) => value && typeof value === "object" && (value as PlatformItem).available === true);
  const unavailable = Object.entries(measurements).filter(([, value]) => value && typeof value === "object" && (value as PlatformItem).available === false)
    .map(([name, value]) => `${usageName(name)}: ${String((value as PlatformItem).reason ?? "未計測")}`);
  return <Card title="使用量" hint="Groupごとの実行履歴と、計測できる範囲を表示します。本文やコードは含みません。">
    <dl className="platform-metrics"><div><dt>実行</dt><dd>{usage?.runs ?? 0}</dd></div><div><dt>成功</dt><dd>{usage?.succeeded ?? 0}</dd></div><div><dt>失敗</dt><dd>{usage?.failed ?? 0}</dd></div><div><dt>時間</dt><dd>{usage?.durationMs ?? 0}ms</dd></div><div><dt>保存</dt><dd>{formatBytes(Number(usage?.storedBytes ?? 0))}</dd></div></dl>
    {runs.length ? <ul className="platform-list platform-runs">{runs.map((run) => <li key={String(run.id)}><div><strong>{runtimeKind(run.kind)} / {runtimeStatus(run.status)}</strong><small>{when(Number(run.startedAt))} · {run.durationMs ?? "実行中"}ms</small></div></li>)}</ul> : <Empty>この期間の実行はありません。</Empty>}
    {measured.length ? <dl className="platform-metering-values">{measured.map(([name, value]) => <div key={name}><dt>{usageName(name)}</dt><dd>{formatMeasurement(name, value as PlatformItem)}</dd></div>)}</dl> : null}
    {unavailable.length ? <p className="platform-metering-note">{unavailable.join(" / ")}</p> : null}
  </Card>;
}

function formatBytes(value: number) { if (!Number.isFinite(value) || value <= 0) return "0 B"; if (value < 1024) return `${Math.round(value)} B`; if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`; return `${(value / (1024 * 1024)).toFixed(1)} MB`; }
function usageName(name: string) { return ({ cpuTimeMs: "CPU", memoryBytes: "メモリ", networkBytes: "ネットワーク" } as Record<string, string>)[name] ?? name; }
function runtimeKind(kind: unknown) { return ({ worker: "Worker", sandbox: "Sandbox", session: "Session", function: "Function", site: "Site" } as Record<string, string>)[String(kind)] ?? "実行"; }
function runtimeStatus(status: unknown) { return ({ succeeded: "成功", failed: "失敗", timed_out: "時間切れ", running: "実行中" } as Record<string, string>)[String(status)] ?? String(status ?? "不明"); }
function formatMeasurement(name: string, measurement: PlatformItem) { const value = Number(measurement.value ?? 0); if (name === "cpuTimeMs") return `${value.toFixed(0)}ms`; if (name === "memoryBytes") return `${formatBytes(value)}${measurement.aggregation === "peak" ? " peak" : ""}`; if (name === "networkBytes") return formatBytes(value); return String(measurement.value ?? "-"); }
