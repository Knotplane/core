import { useEffect, useMemo, useState } from "react";
import type { FormEvent, ReactNode } from "react";

type Row = Record<string, any>;
type Invoke = (
  domain: string,
  action?: string,
  body?: Row,
  includeGroup?: boolean,
) => Promise<Row | null>;
type Done = (message?: string, error?: boolean) => Promise<void>;
const list = <T,>(value: unknown): T[] =>
  Array.isArray(value) ? value as T[] : [];
const text = (value: unknown) => typeof value === "string" ? value : "";
const approvalCancelled = (reason: unknown) =>
  reason instanceof Error && reason.name === "ApprovalCancelled";
const reportActionError = (done: Done) => (reason: unknown) => {
  if (!approvalCancelled(reason)) {
    void done(
      reason instanceof Error ? reason.message : "操作に失敗しました",
      true,
    );
  }
};
const bytes = (value: number) =>
  value >= 1024 * 1024
    ? `${(value / 1024 / 1024).toFixed(1)} MB`
    : value >= 1024
    ? `${(value / 1024).toFixed(1)} KB`
    : `${Math.max(0, value)} B`;
const json = (value: FormDataEntryValue | null, label: string) => {
  try {
    return JSON.parse(String(value ?? "{}"));
  } catch {
    throw new Error(`${label} はJSONで入力してください`);
  }
};

function Card(
  { title, hint, children }: {
    title: string;
    hint: string;
    children: ReactNode;
  },
) {
  return (
    <section className="platform-card" data-platform-card={title}>
      <h3>{title}</h3>
      <p>{hint}</p>
      {children}
    </section>
  );
}
function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label>{label}{children}</label>;
}
function ActionForm(
  { label = "保存", submit, children }: {
    label?: string;
    submit: (form: FormData) => Promise<void>;
    children: ReactNode;
  },
) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    setBusy(true);
    setError("");
    try {
      await submit(new FormData(form));
      form.reset();
    } catch (reason) {
      if (approvalCancelled(reason)) return;
      setError(reason instanceof Error ? reason.message : "操作に失敗しました");
    } finally {
      form.querySelectorAll<HTMLInputElement>('input[type="password"]')
        .forEach((input) => {
          input.value = "";
        });
      setBusy(false);
    }
  };
  return (
    <form className="platform-form" onSubmit={send}>
      {children}
      <button className="button primary" disabled={busy}>
        {busy ? "処理中…" : label}
      </button>
      <output aria-live="polite">{error}</output>
    </form>
  );
}
function Select(
  { name, items, label = "対象サービス" }: {
    name: string;
    items: Row[];
    label?: string;
  },
) {
  return (
    <Field label={label}>
      <select name={name} required>
        {items.map((item) => (
          <option key={String(item.id)} value={String(item.id)}>
            {text(item.name) || text(item.id)}
          </option>
        ))}
      </select>
    </Field>
  );
}

function AccessRow(
  { item, invoke, done }: { item: Row; invoke: Invoke; done: Done },
) {
  const [sensitivePathAction, setSensitivePathAction] = useState(
      item.sensitive_path_action === "block" ? "block" : "detect",
    ),
    [maxConcurrentRequests, setMaxConcurrentRequests] = useState(
      item.max_concurrent_requests == null ? "" : String(item.max_concurrent_requests),
    ),
    [busy, setBusy] = useState(false);
  const saveSecurity = async () => {
    setBusy(true);
    try {
      await invoke("access", "update", {
        serviceId: item.service_id,
        id: item.id,
        pathPrefix: item.path_prefix,
        mode: item.mode,
        rateLimitId: item.rate_limit_id ?? null,
        cachePolicyId: item.cache_policy_id ?? null,
        sensitivePathAction,
        maxConcurrentRequests: maxConcurrentRequests === ""
          ? null
          : Number(maxConcurrentRequests),
      });
      await done("ルートの防御設定を更新しました");
    } catch (reason) {
      if (!approvalCancelled(reason)) {
        await done(reason instanceof Error ? reason.message : "更新に失敗しました", true);
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="extension-row" key={item.id}>
      <span>
        <strong>{item.path_prefix}</strong>
        <small>{item.mode} / {item.service_id}</small>
        <label>
          機密パス
          <select
            aria-label={`${item.path_prefix} の機密パス保護`}
            value={sensitivePathAction}
            onChange={(event) => setSensitivePathAction(event.target.value)}
          >
            <option value="detect">検知のみ</option>
            <option value="block">遮断</option>
          </select>
        </label>
        <label>
          同時処理上限
          <input
            aria-label={`${item.path_prefix} の同時処理上限`}
            type="number"
            min="1"
            max="10000"
            placeholder="無効"
            value={maxConcurrentRequests}
            onChange={(event) => setMaxConcurrentRequests(event.target.value)}
          />
        </label>
      </span>
      <span>
        <button className="quiet" disabled={busy} onClick={() => void saveSecurity()}>
          {busy ? "保存中…" : "防御を保存"}
        </button>
        <button
          className="quiet"
          onClick={() =>
            void invoke("access", "delete", {
              serviceId: item.service_id,
              id: item.id,
            }).then(() => done("ポリシーを削除しました")).catch(reportActionError(done))}
        >
          削除
        </button>
      </span>
    </div>
  );
}

export function RoutesPanel(
  { items, services, invoke, done }: {
    items: Record<string, Row[]>;
    services: Row[];
    invoke: Invoke;
    done: Done;
  },
) {
  const web = services.filter((service) =>
    service.kind === "web" && list(service.domains).length
  );
  const access = items.access ?? [],
    limits = items["rate-limits"] ?? [],
    caches = items["http-cache"] ?? [];
  const remove = async (domain: string, serviceId: string, id: string) => {
    await invoke(domain, "delete", { serviceId, id });
    await done("ポリシーを削除しました");
  };
  if (!web.length) {
    return (
      <div className="platform-grid">
        <Card
          title="ルートポリシー"
          hint="公開ドメインを持つWebサービスにだけ、受信ルールを設定できます。"
        >
          <p className="platform-empty">
            先に公開ドメインを設定したWebサービスをデプロイしてください。
          </p>
        </Card>
      </div>
    );
  }
  return (
    <div className="platform-grid">
      <Card
        title="アクセス制御"
        hint="公開ルートをメンバー限定または公開にします。メンバー用トークンは表示・保存しません。"
      >
        {access.map((item) => <AccessRow key={item.id} item={item} invoke={invoke} done={done} />)}
        <ActionForm
          label="ルートを追加"
          submit={async (form) => {
            await invoke("access", "create", {
              serviceId: form.get("serviceId"),
              pathPrefix: form.get("pathPrefix"),
              mode: form.get("mode"),
              rateLimitId: form.get("rateLimitId") || null,
              cachePolicyId: form.get("cachePolicyId") || null,
              sensitivePathAction: form.get("sensitivePathAction"),
              maxConcurrentRequests: form.get("maxConcurrentRequests")
                ? Number(form.get("maxConcurrentRequests"))
                : null,
            });
            await done("ルートポリシーを保存しました");
          }}
        >
          <Select name="serviceId" items={web} />
          <Field label="パス">
            <input name="pathPrefix" defaultValue="/" required />
          </Field>
          <Field label="公開範囲">
            <select name="mode">
              <option value="public">公開</option>
              <option value="member">メンバー限定</option>
            </select>
          </Field>
          <Field label="レート制限（任意）">
            <select name="rateLimitId">
              <option value="">なし</option>
              {limits.map((item) => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </select>
          </Field>
          <Field label="キャッシュ（公開時のみ）">
            <select name="cachePolicyId">
              <option value="">なし</option>
              {caches.map((item) => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </select>
          </Field>
          <Field label="機密パス（.env・.git）">
            <select name="sensitivePathAction" defaultValue="detect">
              <option value="detect">検知のみ</option>
              <option value="block">遮断する</option>
            </select>
          </Field>
          <Field label="同時処理上限（任意）">
            <input name="maxConcurrentRequests" type="number" min="1" max="10000" placeholder="無効" />
          </Field>
        </ActionForm>
      </Card>
      <Card
        title="レート制限"
        hint="ルートごとの上限です。集計に使うキーを明示します。"
      >
        {limits.map((item) => (
          <div className="extension-row" key={item.id}>
            <span>
              <strong>{item.name}</strong>
              <small>
                {item.limit_count}/{item.window_seconds}s · {item.key_kind}
              </small>
            </span>
            <button
              className="quiet"
              onClick={() =>
                void remove("rate-limits", item.service_id, item.id).catch(
                  reportActionError(done),
                )}
            >
              削除
            </button>
          </div>
        ))}
        <ActionForm
          label="制限を追加"
          submit={async (form) => {
            await invoke("rate-limits", "create", {
              serviceId: form.get("serviceId"),
              name: form.get("name"),
              limit: Number(form.get("limit")),
              windowSeconds: Number(form.get("window")),
              key: form.get("key"),
            });
            await done("レート制限を保存しました");
          }}
        >
          <Select name="serviceId" items={web} />
          <Field label="名前">
            <input name="name" required pattern="[a-z][a-z0-9-]{0,62}" />
          </Field>
          <Field label="回数">
            <input name="limit" type="number" min="1" defaultValue="100" />
          </Field>
          <Field label="集計期間（秒）">
            <input name="window" type="number" min="1" defaultValue="60" />
          </Field>
          <Field label="集計キー">
            <select name="key">
              <option value="ip">IP</option>
              <option value="token">トークン</option>
              <option value="user">ユーザー</option>
            </select>
          </Field>
        </ActionForm>
      </Card>
      <Card
        title="HTTPキャッシュ"
        hint="Cookieを送らないGET/HEADだけを保守的にキャッシュします。"
      >
        {caches.map((item) => (
          <div className="extension-row" key={item.id}>
            <span>
              <strong>{item.name}</strong>
              <small>{item.ttl_seconds}s · epoch {item.epoch}</small>
            </span>
            <span>
              <button
                className="quiet"
                onClick={() =>
                  void invoke("http-cache", "purge", {
                    serviceId: item.service_id,
                    id: item.id,
                  }).then(() => done("キャッシュを空にしました")).catch(
                    reportActionError(done),
                  )}
              >
                空にする
              </button>
              <button
                className="quiet"
                onClick={() =>
                  void remove("http-cache", item.service_id, item.id).catch(
                    reportActionError(done),
                  )}
              >
                設定を削除
              </button>
            </span>
          </div>
        ))}
        <ActionForm
          label="キャッシュを追加"
          submit={async (form) => {
            await invoke("http-cache", "create", {
              serviceId: form.get("serviceId"),
              name: form.get("name"),
              ttlSeconds: Number(form.get("ttl")),
            });
            await done("キャッシュポリシーを保存しました");
          }}
        >
          <Select name="serviceId" items={web} />
          <Field label="名前">
            <input name="name" required pattern="[a-z][a-z0-9-]{0,62}" />
          </Field>
          <Field label="保持時間（秒）">
            <input name="ttl" type="number" min="1" defaultValue="60" />
          </Field>
        </ActionForm>
      </Card>
    </div>
  );
}

export function ConfigPanel(
  { items, services, invoke, done }: {
    items: Record<string, Row[]>;
    services: Row[];
    invoke: Invoke;
    done: Done;
  },
) {
  const secrets = items.secrets ?? [], flags = items.flags ?? [];
  const activeServices = services.filter((service) =>
    service.state === "running" && service.desired === "running"
  );
  if (!activeServices.length) {
    return (
      <div className="platform-grid">
        <Card
          title="設定サービス"
          hint="シークレットと機能フラグは、稼働中のサービスにだけ紐付けます。"
        >
          <p className="platform-empty">
            稼働中のサービスがないため、設定を作成できません。
          </p>
        </Card>
      </div>
    );
  }
  return (
    <div className="platform-grid">
      <Card
        title="シークレット"
        hint="値は作成・ローテーション時だけ送信し、一覧や監査ログには出しません。"
      >
        {secrets.map((item) => (
          <div className="extension-row" key={item.id}>
            <span>
              <strong>{item.name}</strong>
              <small>
                {item.state} · reads {item.reads ?? 0} ·{" "}
                {item.expiresAt
                  ? new Date(item.expiresAt).toLocaleString()
                  : ""}
              </small>
            </span>
            <button
              className="quiet"
              onClick={() =>
                void invoke("secrets", "revoke", { secretId: item.id }).then(
                  () => done("シークレットを無効化しました"),
                ).catch(reportActionError(done))}
            >
              無効化
            </button>
          </div>
        ))}
        <ActionForm
          label="シークレットを作成"
          submit={async (form) => {
            await invoke("secrets", "create", {
              name: form.get("name"),
              value: form.get("value"),
              serviceId: form.get("serviceId"),
              expiresInSeconds: Number(form.get("expires")),
            });
            await done("シークレットを作成しました");
          }}
        >
          <Select name="serviceId" items={activeServices} />
          <Field label="名前">
            <input name="name" required pattern="[A-Z][A-Z0-9_]{0,62}" />
          </Field>
          <Field label="値">
            <input name="value" type="password" autoComplete="off" required />
          </Field>
          <Field label="有効時間 (秒)">
            <input name="expires" type="number" min="60" defaultValue="86400" />
          </Field>
        </ActionForm>
        {secrets.length
          ? (
            <ActionForm
              label="ローテーション"
              submit={async (form) => {
                await invoke("secrets", "rotate", {
                  secretId: form.get("secretId"),
                  value: form.get("value"),
                  expiresInSeconds: Number(form.get("expires")),
                });
                await done("シークレットをローテーションしました");
              }}
            >
              <Field label="シークレット">
                <select name="secretId">
                  {secrets.map((item) => (
                    <option key={item.id} value={item.id}>{item.name}</option>
                  ))}
                </select>
              </Field>
              <Field label="新しい値">
                <input
                  name="value"
                  type="password"
                  autoComplete="off"
                  required
                />
              </Field>
              <Field label="有効時間 (秒)">
                <input
                  name="expires"
                  type="number"
                  min="60"
                  defaultValue="86400"
                />
              </Field>
            </ActionForm>
          )
          : null}
      </Card>
      <Card
        title="機能フラグ"
        hint="停止は即時反映され、再デプロイは不要です。"
      >
        {flags.map((item) => (
          <FlagRow key={item.id} flag={item} invoke={invoke} done={done} />
        ))}
        <ActionForm
          label="機能フラグを作成"
          submit={async (form) => {
            await invoke("flags", "create", {
              name: form.get("name"),
              serviceId: form.get("serviceId"),
              enabled: form.get("enabled") === "on",
              rolloutPercent: Number(form.get("rollout")),
              targets: String(form.get("targets") ?? "").split("\n").map((
                value,
              ) => value.trim()).filter(Boolean),
            });
            await done("機能フラグを作成しました");
          }}
        >
          <Select name="serviceId" items={activeServices} />
          <Field label="名前">
            <input name="name" required pattern="[a-z][a-z0-9-]{0,62}" />
          </Field>
          <Field label="段階公開（%）">
            <input
              name="rollout"
              type="number"
              min="0"
              max="100"
              defaultValue="0"
            />
          </Field>
          <Field label="対象（1行ずつ）">
            <textarea name="targets" rows={2} />
          </Field>
          <label className="check">
            <input name="enabled" type="checkbox" defaultChecked />有効
          </label>
        </ActionForm>
      </Card>
    </div>
  );
}
function FlagRow(
  { flag, invoke, done }: { flag: Row; invoke: Invoke; done: Done },
) {
  const [enabled, setEnabled] = useState(Boolean(flag.enabled)),
    [rollout, setRollout] = useState(Number(flag.rolloutPercent)),
    [history, setHistory] = useState<Row[] | null>(null);
  return (
    <div className="extension-row">
      <span>
        <strong>{flag.name}</strong>
        <small>
          {enabled ? "有効" : "停止"} · {rollout}% · v{flag.version}
        </small>
      </span>
      <span>
        <input
          aria-label={`${flag.name} の段階公開率`}
          type="number"
          min="0"
          max="100"
          value={rollout}
          onChange={(event) => setRollout(Number(event.target.value))}
        />
        <button
          className="quiet"
          onClick={() =>
            void invoke("flags", "update", {
              flagId: flag.id,
              rolloutPercent: rollout,
            }).then(() => done("段階公開率を更新しました")).catch(
              reportActionError(done),
            )}
        >
          段階公開
        </button>
        <button
          className="quiet"
          onClick={() =>
            void invoke("flags", "update", {
              flagId: flag.id,
              enabled: !enabled,
            }).then(() => {
              setEnabled(!enabled);
              return done(
                !enabled
                  ? "機能フラグを有効にしました"
                  : "機能フラグを即時停止しました",
              );
            }).catch(reportActionError(done))}
        >
          {enabled ? "停止" : "有効化"}
        </button>
        <button
          className="quiet"
          onClick={() =>
            void invoke("flags", "history", { flagId: flag.id }).then(
              (result) => setHistory(list<Row>(result)),
            ).catch(reportActionError(done))}
        >
          履歴
        </button>
        <button
          className="quiet"
          onClick={() =>
            void invoke("flags", "remove", { flagId: flag.id }).then(() =>
              done("機能フラグを削除しました")
            ).catch(reportActionError(done))}
        >
          削除
        </button>
      </span>
      {history
        ? (
          <small className="platform-form-note">
            {history.map((entry) =>
              `v${entry.version} ${
                entry.enabled ? "有効" : "停止"
              } ${entry.rolloutPercent}%`
            ).join(" · ")}
          </small>
        )
        : null}
    </div>
  );
}

export function MediaPanel(
  { stores, invoke, done }: { stores: Row[]; invoke: Invoke; done: Done },
) {
  const options = stores.map((store) => (
    <option key={store.id} value={store.id}>{store.name}</option>
  ));
  return (
    <div className="platform-grid">
      <Card
        title="画像変換"
        hint="保存済みオブジェクトから、新しいバージョン付き成果物を作ります。"
      >
        <ActionForm
          label="変換"
          submit={async (form) => {
            await invoke("images", "transform", {
              storeId: form.get("storeId"),
              sourceKey: form.get("sourceKey"),
              resultKey: form.get("resultKey"),
              width: Number(form.get("width")),
              height: Number(form.get("height")),
              format: form.get("format"),
              fit: form.get("fit"),
            });
            await done("画像変換を開始しました");
          }}
        >
          <Field label="保存先">
            <select name="storeId">{options}</select>
          </Field>
          <Field label="変換元キー">
            <input name="sourceKey" required />
          </Field>
          <Field label="出力先キー">
            <input name="resultKey" required placeholder="media/result.webp" />
          </Field>
          <Field label="サイズ">
            <input name="width" type="number" defaultValue="1024" />{" "}
            <input name="height" type="number" defaultValue="1024" />
          </Field>
          <Field label="形式">
            <select name="format">
              <option>webp</option>
              <option>png</option>
              <option>jpeg</option>
              <option>avif</option>
            </select>
          </Field>
          <Field label="収め方">
            <select name="fit">
              <option>inside</option>
              <option>cover</option>
              <option>contain</option>
            </select>
          </Field>
        </ActionForm>
      </Card>
      <Card
        title="ブラウザ出力"
        hint="許可済みのHTTPSオリジンと静的HTMLだけを、隔離環境で画像またはPDFにします。"
      >
        <ActionForm
          label="画像を作成"
          submit={async (form) => {
            await invoke(
              "browser",
              form.get("kind") === "pdf" ? "pdf" : "capture",
              {
                storeId: form.get("storeId"),
                ...(form.get("sourceMode") === "stored" &&
                    String(form.get("sourceKey") ?? "").trim()
                  ? { sourceKey: String(form.get("sourceKey")).trim() }
                  : {}),
                ...(String(form.get("resultKey") ?? "").trim()
                  ? { resultKey: String(form.get("resultKey")).trim() }
                  : {}),
                url: form.get("url"),
                width: Number(form.get("width")),
                height: Number(form.get("height")),
                format: form.get("format"),
              },
            );
            await done("ブラウザ出力を開始しました");
          }}
        >
          <Field label="保存先">
            <select name="storeId">{options}</select>
          </Field>
          <Field label="HTMLの取得元">
            <select name="sourceMode" defaultValue="stored">
              <option value="stored">保存済みのHTMLを使う</option>
              <option value="url">許可済みURLから一度だけ取得する</option>
            </select>
          </Field>
          <Field label="保存済みHTMLのキー（保存済みを選ぶ場合）">
            <input name="sourceKey" placeholder="pages/report.html" />
          </Field>
          <Field label="許可済み HTTPS URL">
            <input name="url" type="url" required />
          </Field>
          <Field label="出力">
            <select name="kind">
              <option value="capture">スクリーンショット</option>
              <option value="pdf">PDF</option>
            </select>
          </Field>
          <Field label="出力先キー（省略時は自動生成）">
            <input name="resultKey" placeholder="media/page.png" />
          </Field>
          <Field label="形式">
            <select name="format">
              <option>png</option>
              <option>jpeg</option>
              <option>webp</option>
            </select>
          </Field>
          <Field label="サイズ">
            <input name="width" type="number" defaultValue="1280" />{" "}
            <input name="height" type="number" defaultValue="720" />
          </Field>
        </ActionForm>
      </Card>
    </div>
  );
}

export function EventsPanel(
  { items, resources, invoke, done }: {
    items: Record<string, Row[]>;
    resources: Row[];
    invoke: Invoke;
    done: Done;
  },
) {
  const streams = items.streams ?? [], pipelines = items.pipelines ?? [];
  const [analytics, setAnalytics] = useState<Row[]>([]);
  const sinks = resources.filter((resource) =>
    resource.type === "documents" || resource.type === "buckets" ||
    resource.domain === "documents" || resource.domain === "buckets"
  );
  const canCreatePipeline = streams.length > 0 && sinks.length > 0;
  return (
    <div className="platform-grid">
      <Card
        title="イベントストリーム"
        hint="購読には位置があり、受信後は明示的に確認または再生できます。"
      >
        {streams.map((item) => (
          <StreamRow key={item.id} stream={item} invoke={invoke} done={done} />
        ))}
        <ActionForm
          label="ストリームを作成"
          submit={async (form) => {
            await invoke("streams", "create", {
              name: form.get("name"),
              retentionMs: Number(form.get("retention")),
              schema: json(form.get("schema"), "スキーマ"),
            });
            await done("ストリームを作成しました");
          }}
        >
          <Field label="名前">
            <input name="name" required pattern="[a-z][a-z0-9-]{0,62}" />
          </Field>
          <Field label="保持期間（ミリ秒）">
            <input
              name="retention"
              type="number"
              min="60000"
              defaultValue="86400000"
            />
          </Field>
          <Field label="スキーマ">
            <textarea name="schema" rows={3} defaultValue="{}" />
          </Field>
        </ActionForm>
      </Card>
      <Card
        title="パイプライン"
        hint="ストリームから同じグループのドキュメントまたはバケットへ、宣言的に書き込みます。"
      >
        {pipelines.map((item) => (
          <div className="extension-row" key={item.id}>
            <span>
              <strong>{item.name}</strong>
              <small>
                位置 {item.offset} · {item.sink?.domain ?? item.sink_domain}
              </small>
            </span>
            <button
              className="quiet"
              onClick={() =>
                void invoke("pipelines", "run", {
                  pipelineId: item.id,
                  limit: 100,
                }).then(() => done("パイプラインを実行しました")).catch(
                  reportActionError(done),
                )}
            >
              実行
            </button>
          </div>
        ))}
        {canCreatePipeline
          ? (
            <ActionForm
              label="パイプラインを作成"
              submit={async (form) => {
                await invoke("pipelines", "create", {
                  name: form.get("name"),
                  streamId: form.get("streamId"),
                  transform: json(form.get("transform"), "変換ルール"),
                  sink: {
                    domain: form.get("sinkDomain"),
                    resourceId: form.get("resourceId"),
                  },
                });
                await done("パイプラインを作成しました");
              }}
            >
              <Field label="ストリーム">
                <select name="streamId">
                  {streams.map((item) => (
                    <option key={item.id} value={item.id}>{item.name}</option>
                  ))}
                </select>
              </Field>
              <Field label="出力先の種類">
                <select name="sinkDomain">
                  <option value="documents">ドキュメント</option>
                  <option value="buckets">バケット</option>
                </select>
              </Field>
              <Select name="resourceId" items={sinks} label="出力先" />
              <Field label="変換ルール">
                <textarea
                  name="transform"
                  rows={3}
                  defaultValue='{"select":[]}'
                />
              </Field>
              <Field label="名前">
                <input name="name" required />
              </Field>
            </ActionForm>
          )
          : (
            <p className="platform-empty">
              先にストリームとドキュメントまたはバケットを作成してください。
            </p>
          )}
      </Card>
      <Card title="分析" hint="配信済みイベントを分単位の実数で表示します。">
        {analytics.length
          ? (
            <div className="extension-bars">
              {analytics.map((point) => (
                <span
                  key={`${point.bucketAt}-${point.pipelineId}`}
                  style={{
                    height: `${
                      Math.min(100, Math.max(4, Number(point.count) * 8))
                    }%`,
                  }}
                  title={`${point.count}`}
                />
              ))}
            </div>
          )
          : (
            <p className="platform-empty">
              パイプラインを選択して集計を表示します。
            </p>
          )}
        {pipelines.length
          ? (
            <ActionForm
              label="集計を表示"
              submit={async (form) => {
                const result = await invoke("analytics", "query", {
                  pipelineId: form.get("pipelineId"),
                  from: Date.now() - 86_400_000,
                  to: Date.now(),
                });
                setAnalytics(list<Row>(result?.points));
              }}
            >
              <Field label="パイプライン">
                <select name="pipelineId">
                  {pipelines.map((item) => (
                    <option key={item.id} value={item.id}>{item.name}</option>
                  ))}
                </select>
              </Field>
            </ActionForm>
          )
          : null}
      </Card>
    </div>
  );
}
function StreamRow(
  { stream, invoke, done }: { stream: Row; invoke: Invoke; done: Done },
) {
  const [subscriberId, setSubscriberId] = useState(""),
    [events, setEvents] = useState<Row[]>([]);
  return (
    <details className="extension-details">
      <summary>{stream.name} · 連番 {stream.nextSequence ?? 0}</summary>
      <ActionForm
        label="イベントを送信"
        submit={async (form) => {
          await invoke("streams", "publish", {
            streamId: stream.id,
            sourceId: form.get("sourceId") || undefined,
            body: json(form.get("body"), "イベント"),
          });
          await done("イベントを送信しました");
        }}
      >
        <Field label="イベントJSON">
          <textarea name="body" defaultValue="{}" />
        </Field>
        <Field label="送信元ID">
          <input name="sourceId" />
        </Field>
      </ActionForm>
      <ActionForm
        label="購読"
        submit={async (form) => {
          const result = await invoke("streams", "subscribe", {
            streamId: stream.id,
            name: form.get("name"),
          });
          setSubscriberId(text(result?.id));
          await done("購読者を作成しました");
        }}
      >
        <Field label="購読者名">
          <input name="name" required />
        </Field>
      </ActionForm>
      {subscriberId
        ? (
          <>
            <p className="platform-form-note">
              この画面で作成した購読者を選択中です。
            </p>
            <button
              className="quiet"
              onClick={() =>
                void invoke("streams", "consume", {
                  streamId: stream.id,
                  subscriberId,
                  limit: 100,
                }).then((result) => setEvents(list<Row>(result?.events))).catch(
                  reportActionError(done),
                )}
            >
              受信
            </button>
            <ActionForm
              label="再生"
              submit={async (form) => {
                await invoke("streams", "replay", {
                  streamId: stream.id,
                  subscriberId,
                  fromSequence: Number(form.get("sequence")),
                });
                setEvents([]);
                await done("指定位置から再生します");
              }}
            >
              <Field label="開始位置">
                <input name="sequence" type="number" min="1" defaultValue="1" />
              </Field>
            </ActionForm>
            <ul className="platform-list">
              {events.map((event) => (
                <li key={event.id}>
                  <div>
                    <strong>#{event.sequence}</strong>
                    <small>{JSON.stringify(event.body)}</small>
                  </div>
                  <button
                    className="quiet"
                    onClick={() =>
                      void invoke("streams", "ack", {
                        streamId: stream.id,
                        subscriberId,
                        sequence: event.sequence,
                      }).then(() =>
                        done(`連番 ${event.sequence} を確認しました`)
                      ).catch(reportActionError(done))}
                  >
                    確認
                  </button>
                </li>
              ))}
            </ul>
          </>
        )
        : null}
    </details>
  );
}

function AiBindingRow(
  { binding, invoke, done }: { binding: Row; invoke: Invoke; done: Done },
) {
  const [model, setModel] = useState(text(binding.model));
  const [usage, setUsage] = useState<Row | null>(null);
  return (
    <div className="extension-row">
      <span>
        <strong>{binding.name}</strong>
        <small>{binding.model} · {binding.region}</small>
        {usage
          ? (
            <small>
              実利用 {Number(usage.actualMicroUsd ?? 0)} μUSD · リクエスト{" "}
              {Number(usage.attempts ?? 0)}
            </small>
          )
          : null}
      </span>
      <span>
        <input
          aria-label={`${binding.name} のモデル`}
          value={model}
          onChange={(event) => setModel(event.target.value)}
        />
        <button
          className="quiet"
          onClick={() =>
            void invoke("ai-gateway", "setModel", {
              bindingId: binding.id,
              model,
            }).then(() => done("AIモデルを切り替えました")).catch(
              reportActionError(done),
            )}
        >
          切り替え
        </button>
        <button
          className="quiet"
          onClick={() =>
            void invoke("ai-gateway", "usage", { bindingId: binding.id })
              .then((result) => setUsage(result)).catch(
                reportActionError(done),
              )}
        >
          使用量
        </button>
      </span>
    </div>
  );
}

export function AiPanel(
  { items, invoke, done }: {
    items: Record<string, Row[]>;
    invoke: Invoke;
    done: Done;
  },
) {
  const bindings = items["ai-gateway"] ?? [], indexes = items.vectors ?? [];
  const [matches, setMatches] = useState<Row[]>([]);
  return (
    <div className="platform-grid">
      <Card
        title="AIゲートウェイ"
        hint="プロバイダーの認証情報は保管庫にだけ保存され、設定時以外は返りません。"
      >
        {bindings.map((item) => (
          <AiBindingRow
            key={item.id}
            binding={item}
            invoke={invoke}
            done={done}
          />
        ))}
        <ActionForm
          label="プロバイダーを登録"
          submit={async (form) => {
            await invoke("ai-gateway", "configure", {
              name: form.get("name"),
              provider: "openai-compatible",
              endpoint: form.get("endpoint"),
              credential: form.get("credential"),
              model: form.get("model"),
              region: form.get("region"),
              maxRequestsPerMinute: Number(form.get("rpm")),
              budgetMicroUsd: Number(form.get("budget")),
              timeoutMs: 15000,
              maxRetries: 1,
              storeResponses: false,
            });
            await done("AIプロバイダーを登録しました");
          }}
        >
          <Field label="名前">
            <input name="name" required />
          </Field>
          <Field label="接続先">
            <input
              name="endpoint"
              type="url"
              defaultValue="https://api.openai.com"
              required
            />
          </Field>
          <Field label="APIキー">
            <input
              name="credential"
              type="password"
              autoComplete="off"
              required
            />
          </Field>
          <Field label="モデル">
            <input name="model" defaultValue="gpt-4o-mini" required />
          </Field>
          <Field label="リージョン">
            <input name="region" defaultValue="global" required />
          </Field>
          <Field label="RPM">
            <input name="rpm" type="number" defaultValue="60" />
          </Field>
          <Field label="予算（μUSD）">
            <input name="budget" type="number" defaultValue="1000000" />
          </Field>
        </ActionForm>
      </Card>
      <Card
        title="ベクトル検索"
        hint="小規模なコサイン類似度検索です。値はグループ内のインデックスに限定されます。"
      >
        {indexes.map((item) => (
          <div className="extension-row" key={item.id}>
            <span>
              <strong>{item.name}</strong>
              <small>
                {item.usedVectors}/{item.maxVectors} ·{" "}
                {bytes(Number(item.usedBytes ?? 0))}
              </small>
            </span>
          </div>
        ))}
        <ActionForm
          label="インデックスを作成"
          submit={async (form) => {
            await invoke("vectors", "create", {
              name: form.get("name"),
              dimension: Number(form.get("dimension")),
              maxVectors: Number(form.get("maxVectors")),
              maxBytes: Number(form.get("maxBytes")),
            });
            await done("ベクトルインデックスを作成しました");
          }}
        >
          <Field label="名前">
            <input name="name" required />
          </Field>
          <Field label="次元数">
            <input name="dimension" type="number" min="1" defaultValue="3" />
          </Field>
          <Field label="最大ベクトル数">
            <input name="maxVectors" type="number" defaultValue="1000" />
          </Field>
          <Field label="最大バイト数">
            <input name="maxBytes" type="number" defaultValue="1048576" />
          </Field>
        </ActionForm>
        {indexes.length
          ? (
            <>
              <ActionForm
                label="ベクトルを登録"
                submit={async (form) => {
                  await invoke("vectors", "upsert", {
                    indexId: form.get("indexId"),
                    namespace: form.get("namespace"),
                    vectors: json(form.get("vectors"), "ベクトル一覧"),
                  });
                  await done("ベクトルを登録しました");
                }}
              >
                <Field label="インデックス">
                  <select name="indexId">
                    {indexes.map((item) => (
                      <option key={item.id} value={item.id}>{item.name}</option>
                    ))}
                  </select>
                </Field>
                <Field label="名前空間">
                  <input name="namespace" defaultValue="default" />
                </Field>
                <Field label="ベクトル一覧">
                  <textarea
                    name="vectors"
                    rows={4}
                    defaultValue='[{"key":"first","values":[0,0,0],"metadata":{}}]'
                  />
                </Field>
              </ActionForm>
              <ActionForm
                label="検索"
                submit={async (form) => {
                  const result = await invoke("vectors", "query", {
                    indexId: form.get("indexId"),
                    namespace: form.get("namespace"),
                    values: json(form.get("values"), "検索ベクトル"),
                    filter: json(form.get("filter"), "絞り込み条件"),
                    topK: Number(form.get("topK")),
                  });
                  setMatches(list<Row>(result?.matches));
                }}
              >
                <Field label="インデックス">
                  <select name="indexId">
                    {indexes.map((item) => (
                      <option key={item.id} value={item.id}>{item.name}</option>
                    ))}
                  </select>
                </Field>
                <Field label="名前空間">
                  <input name="namespace" defaultValue="default" />
                </Field>
                <Field label="検索ベクトル">
                  <input name="values" defaultValue="[0,0,0]" />
                </Field>
                <Field label="絞り込み条件">
                  <input name="filter" defaultValue="{}" />
                </Field>
                <Field label="最大件数">
                  <input name="topK" type="number" defaultValue="10" />
                </Field>
              </ActionForm>
              <ul className="platform-list">
                {matches.map((item) => (
                  <li key={item.key}>
                    <div>
                      <strong>{item.key}</strong>
                      <small>類似度 {Number(item.score).toFixed(3)}</small>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )
          : null}
      </Card>
    </div>
  );
}
