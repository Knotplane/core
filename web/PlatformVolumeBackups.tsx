import { useCallback, useEffect, useMemo, useState } from "react";
import type { ButtonHTMLAttributes, FormEvent, ReactNode } from "react";
import { api } from "./api";
import type { PlatformItem } from "./platform-types";

const array = <T,>(value: readonly T[] | null | undefined): T[] => value ? [...value] : [];

function when(value?: number | null) {
  return value
    ? new Date(value).toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" })
    : "期限なし";
}

function formatBytes(value: number) {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function Card({ title, hint, children, className = "" }: {
  title: string;
  hint: string;
  children: ReactNode;
  className?: string;
}) {
  return <section className={`platform-card ${className}`.trim()}><h3>{title}</h3><p>{hint}</p>{children}</section>;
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
      setBusy(false);
    }
  };
  return <form className="platform-form" onSubmit={onSubmit}>
    {children}
    <button className="button primary" disabled={busy}>{busy ? "処理中…" : label}</button>
    <output aria-live="polite">{error}</output>
  </form>;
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

function volumeNames(service: PlatformItem | undefined) {
  return array<PlatformItem>(service?.volumes)
    .map((volume) => typeof volume.name === "string" ? volume.name : "")
    .filter(Boolean);
}

function writableVolumeNames(service: PlatformItem | undefined) {
  return array<PlatformItem>(service?.volumes)
    .filter((volume) => volume.readOnly !== true)
    .map((volume) => typeof volume.name === "string" ? volume.name : "")
    .filter(Boolean);
}

function isActiveEnvironment(environment: PlatformItem | undefined) {
  return Boolean(
    environment && !environment.closedAt &&
      (environment.expiresAt === undefined || environment.expiresAt === null || environment.expiresAt > Date.now()),
  );
}

function isStoppedVolumeService(service: PlatformItem | undefined) {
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

export function ServiceVolumeBackups({
  services,
  allServices,
  environments,
  currentEnvironment,
}: {
  services: PlatformItem[];
  allServices: PlatformItem[];
  environments: PlatformItem[];
  currentEnvironment: PlatformItem | null;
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
                                  const result = await api<PlatformItem>(`service-volume-backups/${encodeURIComponent(item.id)}/verify`, {
                                    method: "POST",
                                    body: {},
                                  });
                                  if (result.verified !== true || typeof result.bytes !== "number" || typeof result.checksum !== "string") {
                                    throw new Error("検証結果が不正です");
                                  }
                                  const verification = { bytes: result.bytes, checksum: result.checksum };
                                  setVerifications((current) => ({
                                    ...current,
                                    [item.id]: verification,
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
