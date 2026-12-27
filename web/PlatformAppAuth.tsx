import { useEffect, useState } from "react";
import { api } from "./api";
import { Button, Card, Empty, Field, Form, SelectOptions } from "./PlatformUi";
import type { PlatformItem } from "./platform-types";

type AppAuthConfig = { id: string; projectId: string; environmentId: string | null; serviceId: string | null; name: string; allowedOrigins: string[]; githubEnabled: boolean; enabled: boolean };
type AppUser = { id: string; email: string; displayName: string | null; githubUserId: string | null; disabledAt: number | null };
type ResetRequest = { id: string; requestedAt: number; user: AppUser };
type Integration = { apiPath: string; apiUrl: string; runtimeVariables: Record<string, string>; usage: string; serviceId: string | null; operationId?: string };
const origins = (value: string): string[] => value.split(/[,\n]/).map((item) => item.trim()).filter(Boolean);

export function PlatformAppAuth({ projectId, environmentId, services, done }: { projectId: string | null; environmentId: string | null; services: PlatformItem[]; done: (message: string) => Promise<void> }) {
  const [apps, setApps] = useState<AppAuthConfig[]>([]);
  const [users, setUsers] = useState<AppUser[]>([]);
  const [requests, setRequests] = useState<ResetRequest[]>([]);
  const [selected, setSelected] = useState<AppAuthConfig | null>(null);
  const [error, setError] = useState("");
  const [resetLink, setResetLink] = useState("");
  const [integration, setIntegration] = useState<Integration | null>(null);
  const load = async () => {
    const response = await api<{ apps: AppAuthConfig[] }>("/app-auth/apps");
    const scoped = response.apps.filter((item) => item.projectId === projectId && item.environmentId === environmentId);
    setApps(scoped);
    setSelected((current) => scoped.find((item) => item.id === current?.id) ?? null);
  };
  useEffect(() => { if (projectId) void load().catch((reason) => setError(reason instanceof Error ? reason.message : "アプリ認証を読み込めませんでした")); }, [projectId, environmentId]);
  const choose = async (config: AppAuthConfig) => {
    setSelected(config);
    setResetLink("");
    try {
      const [response, pending, integrationResponse] = await Promise.all([
        api<{ users: AppUser[] }>(`/app-auth/apps/${config.id}/users`),
        api<{ requests: ResetRequest[] }>(`/app-auth/apps/${config.id}/reset-requests`),
        api<Integration>(`/app-auth/apps/${config.id}/integration`),
      ]);
      setUsers(response.users);
      setRequests(pending.requests);
      setIntegration(integrationResponse);
      setError("");
    } catch (reason) {
      setUsers([]);
      setRequests([]);
      setIntegration(null);
      setError(reason instanceof Error ? reason.message : "アプリ利用者を読み込めませんでした");
    }
  };
  if (!projectId || !environmentId) return <Empty>環境を選択するとアプリ認証を設定できます。</Empty>;
  return <div className="platform-grid">
    <Card title="アプリ利用者の認証" hint="利用者はアプリごとに分離されます。Knotplaneの管理者やチームアカウントとは共有しません。">
      <Form label="認証を有効にする" submit={async (form) => {
        const result = await api<AppAuthConfig>("/app-auth/apps", { method: "POST", body: { projectId, environmentId, serviceId: String(form.get("serviceId") || "") || null, name: String(form.get("name") || ""), allowedOrigins: origins(String(form.get("origins") || "")), githubClientId: String(form.get("githubClientId") || "") || null, githubClientSecret: String(form.get("githubClientSecret") || "") || null } });
        await load(); await choose(result); await done("アプリ認証を有効にしました");
      }}>
        <Field label="表示名"><input name="name" required maxLength={80} placeholder="Customer Portal" /></Field>
        <Field label="対象サービス"><select name="serviceId"><option value="">サービスに紐付けない</option><SelectOptions items={services} /></select></Field>
        <Field label="許可するアプリURL"><textarea name="origins" required rows={3} placeholder="https://app.example.com" /></Field>
        <Field label="GitHub OAuth Client ID"><input name="githubClientId" autoComplete="off" /></Field>
        <Field label="GitHub OAuth Client Secret"><input name="githubClientSecret" type="password" autoComplete="new-password" /></Field>
      </Form>
    </Card>
    <Card title="接続済みアプリ" hint="OAuthはGitHub Appとは別のアプリ利用者向けOAuth設定です。">
      {error ? <p role="alert">{error}</p> : null}
      {apps.length ? <ul className="platform-list">{apps.map((config) => <li key={config.id}><div><strong>{config.name}</strong><small>{config.enabled ? "有効" : "停止中"} / {config.githubEnabled ? "GitHub OAuth" : "パスワード"}</small></div><Button onClick={() => void choose(config)}>利用者を表示</Button></li>)}</ul> : <Empty>この環境では未設定です。</Empty>}
    </Card>
    {selected ? <Card title={`${selected.name} の実行時設定`} hint="適用すると対象サービスを再デプロイし、アプリIDだけを環境変数に渡します。利用者の資格情報やOAuth Secretは渡しません。">
      {integration ? <><code>{JSON.stringify(integration.runtimeVariables)}</code><p>{integration.usage}</p><code>{integration.apiUrl}</code></> : null}
      <Button disabled={!selected.serviceId} onClick={() => void api<Integration>(`/app-auth/apps/${selected.id}/integration/apply`, { method: "POST", body: {} }).then(async (result) => { setIntegration(result); await done("認証設定を対象サービスへ適用しました"); }).catch((reason) => setError(reason instanceof Error ? reason.message : "認証設定を適用できませんでした"))}>対象サービスへ適用</Button>
    </Card> : null}
    {selected ? <Card title={`${selected.name} の利用者`} hint="利用者からの再設定リクエストはここに保留されます。発行したリンクは一度だけ表示され、1時間で失効します。">
      {resetLink ? <output className="platform-secret">{resetLink}</output> : null}
      {users.length ? <ul className="platform-list">{users.map((user) => <li key={user.id}><div><strong>{user.displayName || user.email}</strong><small>{user.email}{user.githubUserId ? " / GitHub連携済み" : ""}</small></div></li>)}</ul> : <Empty>利用者はまだ登録されていません。</Empty>}
      {requests.length ? <ul className="platform-list">{requests.map((request) => <li key={request.id}><div><strong>{request.user.displayName || request.user.email}</strong><small>{new Date(request.requestedAt).toLocaleString("ja-JP")}</small></div><Button onClick={() => void api<{ resetUrl: string }>(`/app-auth/apps/${selected.id}/reset-links`, { method: "POST", body: { requestId: request.id } }).then((result) => { setResetLink(result.resetUrl); void choose(selected); }).catch((reason) => setError(reason instanceof Error ? reason.message : "再設定リンクを作成できませんでした"))}>再設定リンクを発行</Button></li>)}</ul> : <Empty>保留中の再設定リクエストはありません。</Empty>}
    </Card> : null}
  </div>;
}
