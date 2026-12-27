import { useState } from "react";
import type { ButtonHTMLAttributes, FormEvent, ReactNode } from "react";
import type { PlatformItem } from "./platform-types";

export function Card({
  title,
  hint,
  children,
  className = "",
}: {
  title: string;
  hint: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`platform-card ${className}`.trim()}>
      <h3>{title}</h3>
      <p>{hint}</p>
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="platform-empty">{children}</p>;
}

export function Button({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" className="quiet" {...props}>{children}</button>;
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label>{label}{children}</label>;
}

export function SelectOptions({ items }: { items: PlatformItem[] }) {
  return <>{items.map((item) => <option key={item.id} value={item.id}>{item.name ?? item.id}</option>)}</>;
}

export function List({
  items,
  kind,
  sitesUrl,
  onResource,
  onSnapshot,
}: {
  items: PlatformItem[];
  kind: string;
  sitesUrl?: string;
  onResource?: (item: PlatformItem, kind: string) => void;
  onSnapshot?: (item: PlatformItem) => void;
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
              {published ? <a target="_blank" rel="noreferrer" href={published}>公開URL</a> : null}
              {kind === "snapshots" ? <Button onClick={() => onSnapshot?.(item)}>別Groupへ復元</Button> : null}
              {["databases", "documents", "buckets", "sites", "queues"].includes(kind)
                ? <Button onClick={() => onResource?.(item, kind)}>{kind === "queues" ? "選択" : "追加"}</Button>
                : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function Form({
  children,
  submit,
  label = "作成",
  isCancelled,
}: {
  children: ReactNode;
  submit: (form: FormData) => Promise<void>;
  label?: string;
  isCancelled?: (reason: unknown) => boolean;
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
      if (isCancelled?.(reason) || (reason instanceof Error && reason.name === "ApprovalCancelled")) return;
      setError(reason instanceof Error ? reason.message : "処理に失敗しました");
    } finally {
      form.querySelectorAll<HTMLInputElement>('input[type="password"]')
        .forEach((input) => { input.value = ""; });
      setBusy(false);
    }
  };
  return (
    <form className="platform-form" onSubmit={onSubmit}>
      {children}
      <button className="button primary" disabled={busy}>{busy ? "処理中…" : label}</button>
      <output aria-live="polite">{error}</output>
    </form>
  );
}
