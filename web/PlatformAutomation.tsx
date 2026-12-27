import { useState, type Dispatch, type SetStateAction } from "react";
import { Button, Card, Empty, Field, Form, List, SelectOptions } from "./PlatformUi";
import type { PlatformDone, PlatformInvoke, PlatformItem, PlatformItems } from "./platform-types";

type PlatformAutomationProps = {
  items: PlatformItems;
  queueId: string | null;
  setQueueId: (value: string | null) => void;
  leases: PlatformItem[];
  setLeases: Dispatch<SetStateAction<PlatformItem[]>>;
  invoke: PlatformInvoke;
  done: PlatformDone;
};

const namePattern = "[a-z][a-z0-9-]{0,62}";

function formText(form: FormData, name: string) {
  const value = form.get(name);
  if (typeof value !== "string" || !value) throw new Error(`${name} を入力してください`);
  return value;
}

function json(value: FormDataEntryValue | null, label: string) {
  try {
    return JSON.parse(String(value ?? "{}"));
  } catch {
    throw new Error(`${label} はJSON形式で入力してください`);
  }
}

export function PlatformAutomation({
  items,
  queueId,
  setQueueId,
  leases,
  setLeases,
  invoke,
  done,
}: PlatformAutomationProps) {
  const queues = items.queues ?? [];
  const [consumerStatus, setConsumerStatus] = useState<PlatformItem | null>(null);
  return (
    <div className="platform-grid">
      <Card title="Queue" hint="送信、受信、確認まで試せます。">
        <List items={queues} kind="queues" onResource={(item) => setQueueId(item.id ?? null)} />
        <Form submit={async (form) => {
          await invoke("queues", "create", { name: formText(form, "name") });
          await done();
        }}>
          <Field label="名前"><input name="name" required pattern={namePattern} placeholder="jobs" /></Field>
        </Form>
        {queueId ? <>
          <Form label="送信" submit={async (form) => {
            await invoke("queues", "send", { queueId, body: json(form.get("body"), "本文") });
            await done();
          }}>
            <Field label="本文"><textarea name="body" defaultValue={'{"type":"example"}'} /></Field>
          </Form>
          <Form label="1件受信" submit={async () => {
            const found = await invoke("queues", "receive", { queueId, limit: 1 });
            setLeases((old) => [...old, ...found.map((item) => ({ ...item, queueId }))]);
          }}><span /></Form>
          <Form label="Queue Consumerの自動配信を保存" submit={async (form) => {
            const status = await invoke("queues", "configureConsumer", {
              queueId,
              minConcurrency: Number(form.get("minConcurrency")),
              maxConcurrency: Number(form.get("maxConcurrency")),
              targetBacklogPerConsumer: Number(form.get("targetBacklogPerConsumer")),
              maxOldestAgeSeconds: Number(form.get("maxOldestAgeSeconds")),
              cooldownSeconds: Number(form.get("cooldownSeconds")),
            });
            setConsumerStatus(status);
            await done("Consumerの配信上限を保存しました");
          }}>
            <p className="platform-form-note">既存Consumerの受信をQueue全体で制限します。待機件数と最古メッセージの経過時間から、同時にleaseできる件数を段階的に調整します。</p>
            <Field label="最小同時配信"><input name="minConcurrency" type="number" min="1" max="100" defaultValue="1" /></Field>
            <Field label="最大同時配信"><input name="maxConcurrency" type="number" min="1" max="100" defaultValue="8" /></Field>
            <Field label="1配信あたりの待機件数"><input name="targetBacklogPerConsumer" type="number" min="1" max="10000" defaultValue="10" /></Field>
            <Field label="最古メッセージの待機上限(秒)"><input name="maxOldestAgeSeconds" type="number" min="1" max="86400" defaultValue="60" /></Field>
            <Field label="調整間隔(秒)"><input name="cooldownSeconds" type="number" min="5" max="3600" defaultValue="30" /></Field>
          </Form>
          <Button onClick={async () => setConsumerStatus(await invoke("queues", "consumerStatus", { queueId }))}>Consumerの状態を更新</Button>
          {consumerStatus?.queueId === queueId
            ? <p className="platform-form-note">{consumerStatus.enabled ? `待機 ${consumerStatus.ready ?? 0}件 · lease中 ${consumerStatus.leased ?? 0}件 · 現在の配信枠 ${consumerStatus.currentConcurrency ?? 0} · 空き枠 ${consumerStatus.availableDeliverySlots ?? 0}` : "自動配信は未設定です。"}</p>
            : null}
          {consumerStatus?.queueId === queueId && consumerStatus.enabled
            ? <Button onClick={async () => { await invoke("queues", "removeConsumer", { queueId }); setConsumerStatus(null); await done("Consumerの自動配信を解除しました"); }}>自動配信を解除</Button>
            : null}
          {leases.map((lease) => <div className="platform-list" key={lease.id}><li>
            <div><strong>{String(lease.id).slice(0, 8)}</strong><small>{JSON.stringify(lease.body)}</small></div>
            <div>
              <QueueLeaseButton lease={lease} action="ack" invoke={invoke} done={done} />
              <QueueLeaseButton lease={lease} action="nack" invoke={invoke} done={done} />
            </div>
          </li></div>)}
        </> : <Empty>Queueを選択すると送受信できます。</Empty>}
      </Card>
      <Card title="Cron" hint="曜日・月・タイムゾーンを含む5項目の式でQueueに送信します。">
        <List items={items.cron ?? []} kind="cron" />
        <Form submit={async (form) => {
          await invoke("cron", "create", {
            name: formText(form, "name"), queueId: formText(form, "queueId"),
            expression: formText(form, "expression"), timezone: formText(form, "timezone"),
            body: json(form.get("body"), "本文"),
          });
          await done();
        }}>
          <Field label="名前"><input name="name" required placeholder="cleanup" /></Field>
          <Field label="Queue"><select name="queueId"><SelectOptions items={queues} /></select></Field>
          <Field label="cron式"><input name="expression" defaultValue="*/5 * * * *" required /></Field>
          <Field label="タイムゾーン"><select name="timezone"><option>UTC</option><option>Asia/Tokyo</option><option>America/Los_Angeles</option></select></Field>
          <Field label="本文"><textarea name="body" defaultValue="{}" /></Field>
        </Form>
      </Card>
      <Card title="Mail" hint="Mailboxの送信状態を確認します。">
        <List items={items.mail ?? []} kind="mail" />
        <Form label="Mailboxを作成" submit={async (form) => {
          await invoke("mail", "create", {
            name: formText(form, "name"), allowedFrom: [formText(form, "allowedFrom")], inboundToken: formText(form, "inboundToken"),
          });
          await done();
        }}>
          <Field label="名前"><input name="name" required placeholder="notifications" /></Field>
          <Field label="送信元"><input name="allowedFrom" type="email" required placeholder="noreply@example.com" /></Field>
          <Field label="受信トークン"><input name="inboundToken" type="password" autoComplete="off" required /></Field>
        </Form>
      </Card>
      <Card title="Actor / Workflow" hint="状態を持つ処理、開始・待機・再開可能な処理です。">
        <List items={items.actors ?? []} kind="actors" />
        <Form label="Actorを呼ぶ" submit={async (form) => {
          await invoke("actors", "call", { name: formText(form, "name"), key: formText(form, "key"), state: json(form.get("state"), "State") });
          await done();
        }}>
          <Field label="名前"><input name="name" required placeholder="counter" /></Field>
          <Field label="Key"><input name="key" required defaultValue="default" /></Field>
          <Field label="State"><textarea name="state" defaultValue='{"count":1}' /></Field>
        </Form>
        <List items={items.workflows ?? []} kind="workflows" />
        <Form label="Workflowを開始" submit={async (form) => {
          await invoke("workflows", "start", {
            name: formText(form, "name"), input: json(form.get("input"), "Input"), steps: [{ kind: formText(form, "stepKind") }],
          });
          await done();
        }}>
          <Field label="名前"><input name="name" required placeholder="sync" /></Field>
          <Field label="Input"><textarea name="input" defaultValue="{}" /></Field>
          <Field label="最初の処理"><select name="stepKind"><option value="complete">完了</option><option value="sleep">待機</option></select></Field>
        </Form>
      </Card>
      <Card title="Template" hint="構成の雛形を保存します。">
        <List items={items.templates ?? []} kind="templates" />
        <Form label="保存" submit={async (form) => {
          await invoke("templates", "create", { name: formText(form, "name"), payload: json(form.get("payload"), "構成") });
          await done();
        }}>
          <Field label="名前"><input name="name" required placeholder="web-with-queue" /></Field>
          <Field label="構成(JSON)"><textarea name="payload" defaultValue='{"services":[]}' /></Field>
        </Form>
      </Card>
      <Card title="AI構成の下書き" hint="要求からChangeの下書きを作ります。適用や承認は別操作です。">
        <Form label="下書きを作成" submit={async (form) => {
          await invoke("mcp", "ai_propose", { request: formText(form, "request") });
          await done();
        }}><Field label="やりたいこと"><textarea name="request" required placeholder="QueueとWorkerを使う検証環境を作りたい" /></Field></Form>
      </Card>
    </div>
  );
}

function QueueLeaseButton({
  lease,
  action,
  invoke,
  done,
}: {
  lease: PlatformItem;
  action: "ack" | "nack";
  invoke: PlatformInvoke;
  done: PlatformDone;
}) {
  return <Button onClick={async () => {
    const queueId = lease.queueId;
    const messageId = lease.id;
    const leaseToken = lease.leaseToken;
    if (!queueId || !messageId || !leaseToken) throw new Error("Queueの受信情報が不完全です");
    await invoke("queues", action, { queueId, messageId, leaseToken });
    await done(action === "ack" ? "確認しました" : "Queueへ戻しました");
  }}>{action === "ack" ? "確認" : "戻す"}</Button>;
}
