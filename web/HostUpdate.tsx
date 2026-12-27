import { useEffect, useState } from "react";
import { api, type ApiError } from "./api";

type UpdateStatus = {
  state: "idle" | "unknown" | "queued" | "running" | "succeeded" | "failed";
  requestId?: string;
  requestedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  releaseId?: string;
  error?: string;
  currentReleaseId?: string;
  latestReleaseId?: string;
  updateAvailable?: boolean;
  checkedAt?: string;
};
type UpdateState = { available: boolean; status: UpdateStatus | null; reason?: string };

const labels: Record<UpdateStatus["state"], string> = {
  idle: "更新を確認しました",
  unknown: "更新を確認できません",
  queued: "更新を準備中です",
  running: "更新しています",
  succeeded: "更新が完了しました",
  failed: "更新に失敗しました",
};

export function HostUpdate() {
  const [value, setValue] = useState<UpdateState | null>(null);
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    try {
      setValue(await api<UpdateState>("/host-update"));
      setError("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "更新の状態を確認できませんでした");
    }
  };
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5_000);
    return () => window.clearInterval(timer);
  }, []);
  const active = value?.status?.state === "queued" || value?.status?.state === "running";
  const updateAvailable = value?.status?.updateAvailable === true;
  const request = async () => {
    setBusy(true);
    setError("");
    try {
      await api<UpdateStatus>("/host-update", { method: "POST", body: {} });
      setConfirming(false);
      await refresh();
    } catch (caught) {
      const detail = caught as ApiError;
      setError(detail instanceof Error ? detail.message : "更新を開始できませんでした");
    } finally {
      setBusy(false);
    }
  };
  return <section className="host-update" aria-live="polite">
    {!value && !error ? <p>更新の可否を確認しています…</p> : null}
    {value?.available && !value.status ? <p>ホストからの更新確認を待っています…</p> : null}
    {value && !value.available ? <p>{value.reason ?? "このホストでは管理画面から更新できません"}</p> : null}
    {value?.available && value.status ? <div className={`host-update-status is-${value.status.state}`}>
      <strong>{labels[value.status.state]}</strong>
      <p>現在 {value.status.currentReleaseId ?? "確認中"} · 最新 {value.status.latestReleaseId ?? "確認中"}</p>
      {value.status.releaseId ? <p>リリース {value.status.releaseId}</p> : null}
      {value.status.error ? <p role="alert">{value.status.error}</p> : null}
    </div> : null}
    {value?.available && !active ? (
      updateAvailable && confirming ? <div className="host-update-confirm">
        <p>公開済みの検証済みリリースを確認して更新します。管理画面は再起動中に一時的に切断されます。</p>
        <div className="form-actions">
          <button type="button" className="button primary" onClick={() => void request()} disabled={busy}>{busy ? "開始中…" : "更新を開始"}</button>
          <button type="button" className="button" onClick={() => setConfirming(false)} disabled={busy}>戻る</button>
        </div>
      </div> : updateAvailable ? <button type="button" className="button" onClick={() => setConfirming(true)}>更新を確認</button> : <p>更新できる公開済みリリースはありません。</p>
    ) : null}
    {active ? <p>管理画面は更新中に一時的に接続できなくなります。この画面を開いたまま待つか、数分後に開き直してください。</p> : null}
    {error ? <p className="form-error" role="alert">{error}</p> : null}
  </section>;
}
