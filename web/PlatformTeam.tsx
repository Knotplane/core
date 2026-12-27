import { useEffect, useState } from "react";
import type { ButtonHTMLAttributes, FormEvent, ReactNode } from "react";
import type { PlatformItem } from "./platform-types";

type PlatformTeamProps = {
  team: PlatformItem | null;
  error: string;
  projects: PlatformItem[];
  environments: PlatformItem[];
  currentEnvironment: PlatformItem | null;
  invite: (body: PlatformItem) => Promise<PlatformItem>;
  revoke: (id: string) => Promise<unknown>;
  revokeMember: (member: PlatformItem) => Promise<unknown>;
  issued: (result: PlatformItem) => void;
  done: (message?: string) => Promise<void>;
};

const array = <T,>(value: readonly T[] | null | undefined): T[] => value ? [...value] : [];

function when(value?: number | null) {
  return value
    ? new Date(value).toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" })
    : "期限なし";
}

function Card({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return <section className="platform-card"><h3>{title}</h3><p>{hint}</p>{children}</section>;
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="platform-empty">{children}</p>;
}

function Button({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" className="quiet" {...props}>{children}</button>;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label>{label}{children}</label>;
}

function SelectOptions({ items }: { items: PlatformItem[] }) {
  return <>{items.map((item) => <option key={item.id} value={item.id}>{item.name ?? item.id}</option>)}</>;
}

function Form({ children, submit, label = "作成" }: {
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
      setError(reason instanceof Error ? reason.message : "処理に失敗しました");
    } finally {
      form.querySelectorAll<HTMLInputElement>('input[type="password"]').forEach((input) => { input.value = ""; });
      setBusy(false);
    }
  };
  return <form className="platform-form" onSubmit={onSubmit}>
    {children}
    <button className="button primary" disabled={busy}>{busy ? "処理中…" : label}</button>
    <output aria-live="polite">{error}</output>
  </form>;
}

export function scopeText(value: PlatformItem, projects: PlatformItem[], environments: PlatformItem[]) {
  if (value.role === "owner") return "すべてのProject";
  const project = projects.find((item) => String(item.id) === String(value.projectId));
  const environment = environments.find((item) => String(item.id) === String(value.environmentId));
  if (environment) return `${String(project?.name ?? "Project")} / ${String(environment.name)}`;
  if (project) return `${String(project.name)} / すべてのEnvironment`;
  return "範囲を確認中";
}

export function PlatformTeam({
  team, error, projects, environments, currentEnvironment, invite, revoke, revokeMember, issued, done,
}: PlatformTeamProps) {
  const members = array<PlatformItem>(team?.members);
  const invitations = array<PlatformItem>(team?.invitations);
  const initialProjectId = String(currentEnvironment?.projectId ?? projects[0]?.id ?? "");
  const initialEnvironmentId = String(currentEnvironment?.id ?? "");
  const [scopeProjectId, setScopeProjectId] = useState(initialProjectId);
  const [scopeEnvironmentId, setScopeEnvironmentId] = useState(initialEnvironmentId);
  useEffect(() => {
    setScopeProjectId(initialProjectId);
    setScopeEnvironmentId(initialEnvironmentId);
  }, [initialEnvironmentId, initialProjectId]);
  const scopedEnvironments = environments.filter((environment) => String(environment.projectId) === scopeProjectId);
  return <div className="platform-grid">
    <Card title="メンバー" hint="役割と対象範囲を確認できます。権限のない対象は操作できません。">
      {error ? <p className="platform-inline-error">{error}</p> : members.length ? <ul className="platform-list">
        {members.map((member) => <li key={String(member.id ?? member.email)}>
          <div><strong>{String(member.displayName ?? member.email ?? (member.role === "owner" ? "オーナー" : "メンバー"))}</strong><small>{String(member.role ?? "viewer")} / {scopeText(member, projects, environments)}</small></div>
          {member.role !== "owner" && member.id && member.projectId ? <Button onClick={async () => { await revokeMember(member); await done("メンバーの範囲を取り消しました"); }}>取り消す</Button> : null}
        </li>)}
      </ul> : <Empty>まだメンバーはいません。</Empty>}
    </Card>
    <Card title="招待" hint="招待リンクは発行時に一度だけ表示されます。メール本文やトークンは一覧に保存しません。">
      {invitations.length ? <ul className="platform-list">
        {invitations.map((invitation) => <li key={String(invitation.id)}>
          <div><strong>{String(invitation.email)}</strong><small>{String(invitation.role ?? "viewer")} / {scopeText(invitation, projects, environments)} / {when(Number(invitation.expiresAt))}</small></div>
          <Button onClick={async () => { await revoke(String(invitation.id)); await done("招待を取り消しました"); }}>取り消す</Button>
        </li>)}
      </ul> : <Empty>有効な招待はありません。</Empty>}
      <Form label="招待を発行" submit={async (form) => {
        const projectId = scopeProjectId;
        const environmentId = scopeEnvironmentId;
        if (!projectId) throw new Error("招待するProjectを選択してください。");
        const result = await invite({
          email: String(form.get("email") ?? ""),
          role: String(form.get("role") ?? ""),
          projectId,
          ...(environmentId ? { environmentId } : {}),
          expiresAt: Date.now() + Number(form.get("expires")) * 3_600_000,
        });
        await done("招待を発行しました");
        issued(result);
      }}>
        <Field label="メールアドレス"><input name="email" type="email" required autoComplete="email" placeholder="developer@example.com" /></Field>
        <Field label="役割"><select name="role" defaultValue="developer"><option value="admin">Admin</option><option value="developer">Developer</option><option value="viewer">Viewer</option></select></Field>
        <Field label="Projectの範囲"><select name="projectId" value={scopeProjectId} required onChange={(event) => {
          const projectId = event.target.value;
          setScopeProjectId(projectId);
          setScopeEnvironmentId(environments.find((environment) => String(environment.projectId) === projectId)?.id?.toString() ?? "");
        }}><SelectOptions items={projects} /></select></Field>
        <Field label="Environmentの範囲"><select name="environmentId" value={scopeEnvironmentId} onChange={(event) => setScopeEnvironmentId(event.target.value)}>
          <option value="">このProjectのすべてのEnvironment</option>
          {scopedEnvironments.map((environment) => <option key={String(environment.id)} value={String(environment.id)}>{String(environment.name ?? environment.id)}</option>)}
        </select></Field>
        <Field label="有効時間"><select name="expires" defaultValue="72"><option value="24">24時間</option><option value="72">3日</option><option value="168">7日</option></select></Field>
      </Form>
    </Card>
  </div>;
}
