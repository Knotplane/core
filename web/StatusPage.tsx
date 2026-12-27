import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog } from "./Dialog";

export type StatusService = {
  id: string;
  name: string;
  state: string;
};

export type StatusEnvironment = {
  id: string;
  name: string;
  services: StatusService[];
};

export type StatusPageConfig = {
  title: string;
  environmentId: string | null;
  serviceIds: string[];
  displayNames: Record<string, string>;
  published: boolean;
  publicPath: string | null;
  environments: StatusEnvironment[];
};

type Props = {
  projectId: string;
  config: StatusPageConfig | null;
  error: string;
  save: (body: {
    title: string;
    environmentId: string | null;
    serviceIds: string[];
    displayNames: Record<string, string>;
    published: boolean;
  }) => Promise<void>;
};

function stateLabel(state: string) {
  return ({
    running: "稼働中",
    pending: "起動中",
    stopped: "停止中",
    failed: "失敗",
    unknown: "確認できません",
  } as Record<string, string>)[state] ?? "確認できません";
}

function publicUrl(path: string) {
  return new URL(path, window.location.origin).toString();
}

export function StatusPage({ projectId, config, error, save }: Props) {
  const [title, setTitle] = useState("");
  const [environmentId, setEnvironmentId] = useState("");
  const [serviceIds, setServiceIds] = useState<string[]>([]);
  const [displayNames, setDisplayNames] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<"save" | "publish" | "stop" | null>(null);
  const [actionError, setActionError] = useState("");
  const [dirty, setDirty] = useState(false);
  const [confirming, setConfirming] = useState<"publish" | "stop" | null>(null);
  const loadedProjectId = useRef<string | null>(null);
  const publishCancelRef = useRef<HTMLButtonElement>(null);
  const stopCancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!config) return;
    // Refreshes should keep a locally edited draft intact.  A successful save
    // clears `dirty`, so the canonical response can still refresh the form.
    if (loadedProjectId.current === projectId && dirty) return;
    setTitle(config.title);
    setEnvironmentId(config.environmentId ?? "");
    setServiceIds(config.serviceIds);
    setDisplayNames(config.displayNames ?? {});
    setActionError("");
    loadedProjectId.current = projectId;
  }, [config, dirty, projectId]);

  const environment = useMemo(
    () => config?.environments.find((item) => item.id === environmentId) ?? null,
    [config, environmentId],
  );
  const selectedServices = useMemo(
    () => environment?.services.filter((item) => serviceIds.includes(item.id)) ?? [],
    [environment, serviceIds],
  );
  const hasStaleSelection = Boolean(
    config?.environmentId && (
      !environment || serviceIds.some((serviceId) => !environment.services.some((service) => service.id === serviceId))
    ),
  );
  const validTitle = title.trim().length > 0 && title.trim().length <= 100;
  const canPublish = validTitle && Boolean(environmentId) && serviceIds.length > 0 && serviceIds.length <= 100;
  const canSave = validTitle;
  const publicPath = config?.publicPath ?? null;
  const changedEnvironment = config?.published && environmentId !== (config.environmentId ?? "");
  const removedPublishedServices = config?.published
    ? config.serviceIds.filter((serviceId) => !serviceIds.includes(serviceId))
    : [];
  const needsHistoryConfirmation = Boolean(changedEnvironment || removedPublishedServices.length);
  const selectedDisplayNames = () => Object.fromEntries(
    serviceIds.flatMap((serviceId) => {
      const name = displayNames[serviceId]?.trim();
      return name ? [[serviceId, name]] : [];
    }),
  );
  const displayName = (service: StatusService) =>
    displayNames[service.id]?.trim() || service.name;

  const submit = async (kind: "save" | "publish" | "stop") => {
    if (!config) return;
    if (kind !== "stop" && !validTitle) {
      setActionError("ページ名は1〜100文字にしてください。");
      return;
    }
    setBusy(kind);
    setActionError("");
    try {
      const savedConfiguration = kind === "stop"
        ? {
          title: config.title,
          environmentId: config.environmentId,
          serviceIds: config.serviceIds,
          displayNames: config.displayNames ?? {},
        }
        : {
          title: title.trim(),
          environmentId: environmentId || null,
          serviceIds,
          displayNames: selectedDisplayNames(),
        };
      await save({ ...savedConfiguration, published: kind === "publish" });
      setDirty(false);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : "保存できませんでした");
    } finally {
      setBusy(null);
    }
  };

  const changeEnvironment = (nextEnvironmentId: string) => {
    setDirty(true);
    setEnvironmentId(nextEnvironmentId);
    setServiceIds([]);
  };
  const toggleService = (serviceId: string) => {
    setDirty(true);
    setServiceIds((current) => current.includes(serviceId)
      ? current.filter((id) => id !== serviceId)
      : [...current, serviceId]);
  };

  if (error) {
    return <p className="platform-inline-error" role="alert">{error}</p>;
  }
  if (!config) {
    return <p className="platform-empty" aria-busy="true">ステータスページの設定を読み込んでいます。</p>;
  }

  const publish = () => {
    if (needsHistoryConfirmation) {
      setConfirming("publish");
      return;
    }
    void submit("publish");
  };

  return (
    <>
      <section className="platform-card status-page-card" aria-labelledby="status-page-heading">
      <h3 id="status-page-heading">公開ステータスページ</h3>
      <p>
        このプロジェクトの選んだ環境とサービスだけを公開します。追加したサービスは自動では公開されません。
        表示はKnotplaneが認識するランタイム状態で、HTTP応答、稼働率、外部からの死活確認を表すものではありません。
      </p>

      <div className="platform-form status-page-form">
        <label>
          ページ名
          <input
            value={title}
            onChange={(event) => {
              setDirty(true);
              setTitle(event.target.value);
            }}
            maxLength={100}
            required
            disabled={busy !== null}
            aria-invalid={!validTitle}
            aria-describedby={validTitle ? "status-page-title-note" : "status-page-title-note status-page-title-error"}
          />
        </label>
        <p id="status-page-title-note" className="platform-form-note">1〜100文字。公開する名前だけを入力してください。</p>
        {!validTitle ? <p id="status-page-title-error" className="platform-inline-error" role="alert">ページ名は1〜100文字にしてください。</p> : null}

        <label>
          公開する環境
          <select value={environmentId} disabled={busy !== null} onChange={(event) => changeEnvironment(event.target.value)}>
            <option value="">選択してください</option>
            {config.environments.map((item) => (
              <option key={item.id} value={item.id}>{item.name}</option>
            ))}
          </select>
        </label>

        {environment
          ? (
            <section className="platform-volume-section status-page-section" aria-labelledby="status-page-services-heading">
              <strong id="status-page-services-heading">公開するサービス</strong>
              <p className="platform-form-note">公開対象を明示的に選択します。</p>
              {environment.services.length
                ? (
                  <ul className="platform-list">
                    {environment.services.map((service) => (
                      <li key={service.id}>
                        <div className="status-page-service">
                          <label className="platform-volume-confirm">
                            <input
                              type="checkbox"
                              checked={serviceIds.includes(service.id)}
                              disabled={busy !== null}
                              onChange={() => toggleService(service.id)}
                            />
                            <span>
                              <strong>{service.name}</strong>
                              <small>{stateLabel(service.state)}</small>
                            </span>
                          </label>
                          {serviceIds.includes(service.id)
                            ? (
                              <label className="status-page-display-name">
                                公開表示名
                                <input
                                  aria-label={`${service.name} の公開表示名`}
                                  value={displayNames[service.id] ?? ""}
                                  onChange={(event) => {
                                    setDirty(true);
                                    setDisplayNames((current) => ({
                                      ...current,
                                      [service.id]: event.target.value,
                                    }));
                                  }}
                                  placeholder={service.name}
                                  maxLength={100}
                                  disabled={busy !== null}
                                />
                                <small>空欄では内部名「{service.name}」を表示します。</small>
                              </label>
                            )
                            : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                )
                : <p className="platform-empty">このEnvironmentには公開できるサービスがありません。</p>}
            </section>
          )
          : null}

        <section className="platform-volume-section status-page-section" aria-labelledby="status-page-preview-heading">
          <strong id="status-page-preview-heading">公開内容の確認</strong>
          <p className="platform-form-note">公開ページ名: {title.trim() || "未入力"}</p>
          {hasStaleSelection
            ? <p className="platform-inline-error" role="alert">保存済みの環境またはサービスは利用できなくなりました。公開する環境とサービスを選び直してください。</p>
            : null}
          {selectedServices.length
            ? (
              <ul className="platform-list">
                {selectedServices.map((service) => (
                  <li key={service.id}>
                    <div>
                      <strong>{displayName(service)}</strong>
                      <small>{stateLabel(service.state)}</small>
                    </div>
                  </li>
                ))}
              </ul>
            )
            : <p className="platform-empty">公開するサービスを選択してください。</p>}
          <p className="platform-metering-note">
            <strong>履歴の公開範囲</strong><br />
            公開後に検知した障害・復旧の時刻を表示します。サービスを対象から外すとその履歴を削除します。公開を停止すると全履歴を削除し、再公開時は新しいURLを発行します。
          </p>
        </section>

        {config.published && publicPath
          ? (
            <section className="platform-volume-section status-page-section" aria-labelledby="status-page-links-heading">
              <strong id="status-page-links-heading">公開中: {config.title}</strong>
              <a className="platform-result status-page-url" href={publicPath} target="_blank" rel="noreferrer">
                {publicUrl(publicPath)}
              </a>
              <p className="platform-form-note">任意のクラウド連携には、下のJSON URLだけを設定してください。ページ本体のURLや管理APIは設定しません。</p>
              <code className="platform-result status-page-url">{publicUrl(`${publicPath}/snapshot.json`)}</code>
            </section>
          )
          : <p className="platform-form-note">現在は非公開です。保存しても公開URLは発行されません。</p>}

        <div className="platform-actions status-page-actions">
          {config.published
            ? (
              <>
                <button
                  type="button"
                  className="button primary"
                  disabled={busy !== null || !canPublish}
                  onClick={publish}
                >
                  {busy === "publish" ? "更新中…" : "公開内容を更新"}
                </button>
                <button type="button" className="button" disabled={busy !== null} onClick={() => setConfirming("stop")}>
                  {busy === "stop" ? "停止中…" : "公開を停止"}
                </button>
              </>
            )
            : (
              <>
                <button type="button" className="quiet" disabled={busy !== null || !canSave} onClick={() => void submit("save")}>
                  {busy === "save" ? "保存中…" : "非公開で保存"}
                </button>
                <button
                  type="button"
                  className="button primary"
                  disabled={busy !== null || !canPublish}
                  onClick={publish}
                >
                  {busy === "publish" ? "公開中…" : "この内容で公開"}
                </button>
              </>
            )}
        </div>
        {actionError ? <p className="platform-inline-error" role="alert">{actionError}</p> : null}
      </div>
      </section>
      {confirming === "publish"
        ? (
          <Dialog
            title="公開範囲を変更しますか"
            className="platform-modal"
            backdropClassName="platform-modal-backdrop"
            closeClassName="quiet"
            initialFocusRef={publishCancelRef}
            onClose={() => setConfirming(null)}
          >
            <p>
              {changedEnvironment
                ? "公開する環境を変更すると、現在の公開URLは維持されますが、すべての障害・復旧履歴が削除されます。"
                : "公開対象から外したサービスの障害・復旧履歴が削除されます。"}
            </p>
            <div className="platform-actions">
              <button ref={publishCancelRef} type="button" className="button" onClick={() => setConfirming(null)}>キャンセル</button>
              <button type="button" className="button primary" onClick={() => { setConfirming(null); void submit("publish"); }}>更新する</button>
            </div>
          </Dialog>
        )
        : null}
      {confirming === "stop"
        ? (
          <Dialog
            title="公開を停止しますか"
            className="platform-modal"
            backdropClassName="platform-modal-backdrop"
            closeClassName="quiet"
            initialFocusRef={stopCancelRef}
            onClose={() => setConfirming(null)}
          >
            <p>現在の公開URLは失効し、公開中の障害・復旧履歴はすべて削除されます。再公開時には新しいURLが発行されます。</p>
            {dirty ? <p>未保存の変更は破棄され、現在の公開内容だけを停止します。</p> : null}
            <div className="platform-actions">
              <button ref={stopCancelRef} type="button" className="button" onClick={() => setConfirming(null)}>キャンセル</button>
              <button type="button" className="button primary" onClick={() => { setConfirming(null); void submit("stop"); }}>公開を停止</button>
            </div>
          </Dialog>
        )
        : null}
    </>
  );
}
