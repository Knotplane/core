import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { api } from "./api.js";
import { HostUpdate } from "./HostUpdate";

type Message = { text: string; error?: boolean } | null;
type Repository = {
  installationId: number;
  repositoryId: number;
  repository: string;
  defaultBranch: string;
  private: boolean;
};
type AccountProps = {
  projectId: string | null;
  environmentId: string | null;
  afterSetup: boolean;
  onRefresh: () => void;
  onManualGit: () => void;
  onGitHubClose?: () => void;
  toast: (message: string, error?: boolean) => void;
  openImportRequest?: {
    environmentId: string;
    protected: boolean;
    usedNames: string[];
    requestId: number;
  } | null;
  openConnectionRequest?: { serviceId: string; repositoryUrl?: string; requestId: number } | null;
};
type GitHubStatus = {
  configured?: boolean;
  appId?: number;
  slug?: string;
  installUrl?: string;
  webhookUrl?: string;
};
let pendingGitHubCallback: { state: string; code: string } | null = null;
let openGitHubSettingsAfterCallback = false;
let completingGitHubCallback: Promise<boolean> | null = null;
let pendingGitHubCallbackState: "ready" | "failed" = "ready";
let pendingGitHubCallbackError: string | null = null;

const message = (error: unknown) => (error instanceof Error ? error.message : "操作に失敗しました。");
const developmentOrigin = () => /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(location.origin);
const validManifestAction = (value: unknown) => {
  try {
    const url = new URL(String(value));
    return url.protocol === "https:" &&
      url.hostname === "github.com" &&
      /^(?:\/settings\/apps\/new|\/organizations\/[^/]+\/settings\/apps\/new)$/.test(url.pathname)
      ? url.toString()
      : null;
  } catch {
    return null;
  }
};
export const passkeysSupported = () =>
  Boolean(window.PublicKeyCredential && navigator.credentials && window.isSecureContext);
const b64 = (value: ArrayBuffer | Uint8Array) => {
  const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : value;
  let raw = "";
  bytes.forEach((byte) => {
    raw += String.fromCharCode(byte);
  });
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};
const bytes = (value: string) => {
  const raw = atob(
    value
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(value.length / 4) * 4, "="),
  );
  return Uint8Array.from(raw, (character) => character.charCodeAt(0));
};
function credentialOptions(value: unknown, kind: "create" | "get") {
  const raw =
    (value as { options?: unknown; publicKey?: unknown })?.options ??
    (value as { publicKey?: unknown })?.publicKey ??
    value;
  const native =
    kind === "create"
      ? PublicKeyCredential.parseCreationOptionsFromJSON
      : PublicKeyCredential.parseRequestOptionsFromJSON;
  if (typeof native === "function") return native(raw as never);
  const copy = structuredClone(raw) as {
    challenge: string | BufferSource;
    user?: { id: string | BufferSource };
    excludeCredentials?: { id: string | BufferSource }[];
    allowCredentials?: { id: string | BufferSource }[];
  };
  if (typeof copy.challenge === "string") copy.challenge = bytes(copy.challenge);
  if (typeof copy.user?.id === "string") copy.user.id = bytes(copy.user.id);
  copy.excludeCredentials?.forEach((entry) => {
    if (typeof entry.id === "string") entry.id = bytes(entry.id);
  });
  copy.allowCredentials?.forEach((entry) => {
    if (typeof entry.id === "string") entry.id = bytes(entry.id);
  });
  return copy;
}
function credentialJson(credential: Credential) {
  const possible = credential as PublicKeyCredential & {
    toJSON?: () => unknown;
    response: AuthenticatorAssertionResponse | AuthenticatorAttestationResponse;
    getClientExtensionResults?: () => AuthenticationExtensionsClientOutputs;
  };
  if (typeof possible.toJSON === "function") return possible.toJSON();
  const response = possible.response;
  const result: Record<string, unknown> = {
    id: credential.id,
    rawId: b64(possible.rawId),
    type: credential.type,
    response: { clientDataJSON: b64(response.clientDataJSON) },
    clientExtensionResults: possible.getClientExtensionResults?.() ?? {},
  };
  if ("attestationObject" in response)
    (result.response as Record<string, unknown>).attestationObject = b64(response.attestationObject);
  if ("authenticatorData" in response) {
    Object.assign(result.response as Record<string, unknown>, {
      authenticatorData: b64(response.authenticatorData),
      signature: b64(response.signature),
      ...(response.userHandle ? { userHandle: b64(response.userHandle) } : {}),
    });
  }
  return result;
}
const cancelled = (error: unknown) =>
  error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError");

export async function createPasskey(options: unknown): Promise<unknown> {
  try {
    const credential = await navigator.credentials.create({
      publicKey: credentialOptions(options, "create") as PublicKeyCredentialCreationOptions,
    });
    if (!credential) throw new Error("パスキーの登録が完了しませんでした。");
    return credentialJson(credential);
  } catch (error) {
    if (cancelled(error)) throw new Error("パスキーの登録を取り消しました。端末のパスキー設定を確認して、もう一度試してください。");
    throw error;
  }
}

export function newRecoveryKey(): string {
  return `kp-recovery-${b64(crypto.getRandomValues(new Uint8Array(24)))}`;
}

function Modal({
  title,
  children,
  onClose,
  className = "github-app-dialog",
  id,
  eyebrow = "GitHub App",
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  className?: string;
  id?: string;
  eyebrow?: string;
}) {
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, [onClose]);
  return createPortal(
    <div
      className="github-app-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.currentTarget === event.target) onClose();
      }}
    >
      <section id={id} className={className} role="dialog" aria-modal="true" aria-label={title}>
        <button type="button" className="github-app-close" aria-label="閉じる" onClick={onClose}>
          ×
        </button>
        <p className="github-app-eyebrow">{eyebrow}</p>
        <h2>{title}</h2>
        <div className="github-app-dialog-body">{children}</div>
      </section>
    </div>,
    document.body,
  );
}
function Output({ value, testId }: { value: Message; testId?: string }) {
  return (
    <output
      data-testid={testId}
      aria-live="polite"
      hidden={!value}
      className={value?.error ? "is-error" : ""}
    >
      {value?.text}
    </output>
  );
}

export function PasskeyLogin({ onSuccess }: { onSuccess: () => void }) {
  const [status, setStatus] = useState<Message>(null);
  const [busy, setBusy] = useState(false);
  const login = async () => {
    if (!passkeysSupported()) {
      setStatus({
        text: "このブラウザではパスキーを利用できません。パスワードまたは復旧キーでログインしてください。",
        error: true,
      });
      return;
    }
    setBusy(true);
    setStatus({ text: "パスキーを確認しています…" });
    try {
      const options = await api("/passkeys/authentication/options", { method: "POST", body: {} });
      const credential = await navigator.credentials.get({
        publicKey: credentialOptions(options, "get") as PublicKeyCredentialRequestOptions,
      });
      if (!credential) throw new Error("パスキーの選択が完了しませんでした。");
      await api("/passkeys/authentication/verify", {
        method: "POST",
        body: { response: credentialJson(credential) },
      });
      setStatus({ text: "ログインしました。" });
      onSuccess();
    } catch (error) {
      setStatus({
        text: cancelled(error) ? "パスキーの選択を取り消しました。" : message(error),
        error: !cancelled(error),
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="passkey-login">
      <button
        type="button"
        className="passkey-primary passkey-login-button"
        data-testid="passkey-login"
        disabled={busy || !passkeysSupported()}
        onClick={() => void login()}
      >
        <span className="passkey-key-icon" aria-hidden="true">
          ⌘
        </span>
        <span>この端末のパスキーでログイン</span>
      </button>
      <div className="passkey-separator">
        <span>またはパスワード・復旧キー</span>
      </div>
      <output
        aria-live="polite"
        data-testid="passkey-login-status"
        hidden={!status}
        className={status?.error ? "is-error" : ""}
      >
        {status?.text}
      </output>
    </div>
  );
}

function PasskeySettings({ onClose, onRefresh }: { onClose: () => void; onRefresh: () => void }) {
  type Passkey = { id: string; createdAt?: number; lastUsedAt?: number };
  const [passkeys, setPasskeys] = useState<Passkey[] | null>(null);
  const [view, setView] = useState<"register" | { revoke: Passkey } | null>(null);
  const [notice, setNotice] = useState<Message>(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const registerButton = useRef<HTMLButtonElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);

  const reload = async () => {
    try {
      const data = await api<{ passkeys?: Passkey[] }>("/passkeys");
      setPasskeys(data.passkeys ?? []);
    } catch (error) {
      setNotice({ text: message(error), error: true });
    }
  };
  useEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    if (!modal.open) {
      trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      modal.showModal();
      closeButton.current?.focus();
    }
    void reload();
  }, []);
  useEffect(() => {
    if (view) passwordInput.current?.focus();
    else if (returnFocus.current?.isConnected) returnFocus.current.focus();
    else if (returnFocus.current) (registerButton.current ?? closeButton.current)?.focus();
  }, [view, passkeys]);

  const dismiss = () => {
    if (busy) return;
    dialog.current?.close();
    onClose();
    trigger.current?.focus();
  };
  const select = (next: NonNullable<typeof view>, element: HTMLElement) => {
    returnFocus.current = element;
    setNotice(null);
    setView(next);
  };
  const back = () => {
    setNotice(null);
    setView(null);
  };
  const time = (value: number) => new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
  const title = view === "register" ? "パスキーを追加" : view ? "パスキーを削除" : "パスキーの管理";
  const revoking = view !== null && view !== "register";

  return (
    <dialog
      ref={dialog}
      id="passkey-panel"
      className="passkey-dialog"
      aria-labelledby="passkey-dialog-title"
      onCancel={(event) => {
        event.preventDefault();
        if (busy) return;
        if (view) back();
        else dismiss();
      }}
    >
      <header>
        <h2 id="passkey-dialog-title">{title}</h2>
        <button ref={closeButton} type="button" className="passkey-dialog-close" aria-label="パスキー管理を閉じる" disabled={busy} onClick={dismiss}>×</button>
      </header>
      {!view ? (
        <section className="passkey-settings">
          <p>登録した端末のロック解除でログインできます。</p>
          <button
            className="passkey-primary"
            type="button"
            ref={registerButton}
            data-testid="passkey-register"
            disabled={!passkeysSupported()}
            onClick={(event) => select("register", event.currentTarget)}
          >
            パスキーを追加
          </button>
          <div className="passkey-list" aria-live="polite">
            {passkeys === null ? (
              notice?.error ? <button type="button" className="button" onClick={() => { setNotice(null); void reload(); }}>再試行</button>
                : <span className="passkey-loading">読み込み中…</span>
            ) : passkeys.length ? (
              passkeys.map((item, index) => (
                <div className="passkey-row" key={item.id}>
                  <div>
                    <strong>パスキー {index + 1}</strong>
                    <small>
                      {item.createdAt ? `登録 ${time(item.createdAt)} · ` : ""}
                      {item.lastUsedAt ? `最終使用 ${time(item.lastUsedAt)}` : "未使用"}
                    </small>
                  </div>
                  <button type="button" className="passkey-remove" aria-label={`パスキー ${index + 1}を削除`}
                    data-testid="passkey-revoke" onClick={(event) => select({ revoke: item }, event.currentTarget)}>
                    削除
                  </button>
                </div>
              ))
            ) : (
              <p className="passkey-empty">まだパスキーは登録されていません。</p>
            )}
          </div>
        </section>
      ) : (
        <>
          <p>{revoking ? "このパスキーではログインできなくなります。" : "本人確認のあと、端末のパスキー登録画面を開きます。"}</p>
          <form
            data-testid={revoking ? "passkey-revoke-form" : "passkey-register-form"}
            onSubmit={async (event) => {
              event.preventDefault();
              if (busy) return;
              const password = String(new FormData(event.currentTarget).get("password") ?? "");
              setBusy(true);
              setNotice(null);
              try {
                if (view === "register") {
                  const options = await api("/passkeys/registration/options", { method: "POST", body: { password } });
                  const response = await createPasskey(options);
                  await api("/passkeys/registration/verify", { method: "POST", body: { response } });
                } else {
                  await api(`/passkeys/${encodeURIComponent(view.revoke.id)}`, { method: "DELETE", body: { password } });
                }
                setView(null);
                await reload();
                onRefresh();
              } catch (error) {
                setNotice({ text: cancelled(error) ? "登録を取り消しました。もう一度試せます。" : message(error), error: !cancelled(error) });
              } finally {
                if (passwordInput.current) passwordInput.current.value = "";
                setBusy(false);
              }
            }}
          >
            <label>
              パスワードまたは復旧キー
              <input ref={passwordInput} name="password" type="password" autoComplete="current-password" required readOnly={busy} />
            </label>
            <div className="passkey-dialog-actions">
              <button type="button" className="button" disabled={busy} onClick={back}>戻る</button>
              <button type="submit" className={revoking ? "passkey-danger" : "passkey-primary"} disabled={busy}
                data-testid={revoking ? "passkey-revoke-submit" : "passkey-register-submit"}>
                {busy ? "処理中…" : revoking ? "削除する" : "パスキーを登録"}
              </button>
            </div>
          </form>
        </>
      )}
      <Output value={notice} />
    </dialog>
  );
}

export function GitHubReturn({
  authenticated,
  onDone,
}: {
  authenticated: boolean;
  onDone: (message: string) => void;
}) {
  const [result, setResult] = useState<Message>({ text: "GitHub Appの登録を確認しています…" });
  const [phase, setPhase] = useState<"ready" | "waiting" | "submitting" | "failed" | "none">(
    pendingGitHubCallback ? pendingGitHubCallbackState : "none",
  );
  const attempted = useRef(false);
  const waitingForReauthentication = useRef(false);
  const sawUnauthenticated = useRef(!authenticated);

  const complete = async () => {
    if (!authenticated || !pendingGitHubCallback || attempted.current) return;
    attempted.current = true;
    setPhase("submitting");
    try {
      const completed = await completeGitHubCallback();
      if (!completed) return;
      pendingGitHubCallbackState = "ready";
      pendingGitHubCallbackError = null;
      openGitHubSettingsAfterCallback = true;
      setResult({ text: "GitHub Appを作成しました。GitHubでインストールを続けてください。" });
      onDone("GitHub Appを接続しました");
    } catch (error) {
      if ((error as { status?: number }).status === 401) {
        // The API client asks RootLayout to refresh the session. Do not send
        // the one-time callback credentials again until that refresh reports
        // a signed-out session and the user signs in again.
        pendingGitHubCallbackState = "ready";
        pendingGitHubCallbackError = null;
        attempted.current = false;
        waitingForReauthentication.current = true;
        sawUnauthenticated.current = false;
        setResult({ text: "ログインし直すとGitHub Appの登録を再開できます。" });
        setPhase("waiting");
        return;
      }
      const detail = message(error);
      pendingGitHubCallbackState = "failed";
      pendingGitHubCallbackError = detail;
      setResult({ text: `GitHub Appの登録を完了できませんでした: ${detail}`, error: true });
      setPhase("failed");
    }
  };

  useEffect(() => {
    const url = new URL(location.href);
    const callback = location.pathname === "/github-app/callback";
    const installed = location.pathname === "/github-app/installed";
    const state = url.searchParams.get("state");
    const code = url.searchParams.get("code");
    if (!callback) {
      if (installed) {
        history.replaceState({}, document.title, "/canvas");
        openGitHubSettingsAfterCallback = true;
        setResult({ text: "GitHub Appのインストールを確認しています…" });
        onDone("GitHub Appのインストールを確認しました");
        return;
      }
      if (pendingGitHubCallback) {
        if (pendingGitHubCallbackState === "failed") {
          setResult({ text: `GitHub Appの登録を完了できませんでした: ${pendingGitHubCallbackError ?? "もう一度試してください。"}`, error: true });
          setPhase("failed");
        } else {
          setPhase(authenticated ? "ready" : "waiting");
          if (!authenticated) setResult({ text: "ログイン後にGitHub Appの登録を完了します。" });
        }
        return;
      }
      setResult({ text: "GitHub Appのインストールを確認しています…" });
      return;
    }
    if (!state || !code) {
      if (pendingGitHubCallback) {
        if (pendingGitHubCallbackState === "failed") {
          setResult({ text: `GitHub Appの登録を完了できませんでした: ${pendingGitHubCallbackError ?? "もう一度試してください。"}`, error: true });
          setPhase("failed");
        } else {
          setPhase(authenticated ? "ready" : "waiting");
        }
        return;
      }
      history.replaceState({}, document.title, "/github-app/callback");
      setResult({ text: "GitHubから必要な情報を受け取れませんでした。", error: true });
      setPhase("none");
      return;
    }
    pendingGitHubCallback = { state, code };
    pendingGitHubCallbackState = "ready";
    pendingGitHubCallbackError = null;
    attempted.current = false;
    waitingForReauthentication.current = false;
    sawUnauthenticated.current = !authenticated;
    history.replaceState({}, document.title, "/github-app/callback");
    setPhase(authenticated ? "ready" : "waiting");
    if (!authenticated) setResult({ text: "ログイン後にGitHub Appの登録を完了します。" });
  }, []);

  useEffect(() => {
    if (!pendingGitHubCallback || phase === "failed" || phase === "none") return;
    if (!authenticated) {
      sawUnauthenticated.current = true;
      if (phase !== "waiting") setPhase("waiting");
      return;
    }
    if (phase === "waiting") {
      if (waitingForReauthentication.current && !sawUnauthenticated.current) return;
      waitingForReauthentication.current = false;
      setPhase("ready");
      return;
    }
    if (phase === "ready") void complete();
  }, [authenticated, phase]);

  const retry = () => {
    if (!authenticated || !pendingGitHubCallback) return;
    pendingGitHubCallbackState = "ready";
    pendingGitHubCallbackError = null;
    attempted.current = false;
    waitingForReauthentication.current = false;
    setResult({ text: "GitHub Appの登録を再試行しています…" });
    setPhase("ready");
  };
  const cancel = () => {
    pendingGitHubCallback = null;
    pendingGitHubCallbackError = null;
    pendingGitHubCallbackState = "ready";
    attempted.current = true;
    waitingForReauthentication.current = false;
    setPhase("none");
    openGitHubSettingsAfterCallback = false;
    onDone("GitHub Appの登録を中止しました");
  };

  return (
    <div
      id="github-app-callback-notice"
      className={`github-app-callback-notice${result?.error ? " github-app-callback-error" : ""}`}
      role="status"
    >
      <span>{result?.text}</span>
      {phase === "failed" && authenticated && (
        <button type="button" className="github-app-secondary" data-testid="github-app-callback-retry" onClick={retry}>
          再試行
        </button>
      )}
      {pendingGitHubCallback && phase !== "submitting" && (
        <button type="button" className="github-app-text-button" data-testid="github-app-callback-cancel" onClick={cancel}>
          中止
        </button>
      )}
      {!pendingGitHubCallback && phase === "none" && (
        <button type="button" className="github-app-text-button" data-testid="github-app-callback-return" onClick={() => onDone("Canvasへ戻りました")}>
          Canvasへ戻る
        </button>
      )}
    </div>
  );
}

export async function completeGitHubCallback() {
  if (completingGitHubCallback) return completingGitHubCallback;
  const pending = pendingGitHubCallback;
  if (!pending) return false;
  completingGitHubCallback = (async () => {
    try {
      await api("/github-app/callback", {
        method: "POST",
        body: { state: pending.state, code: pending.code },
      });
      pendingGitHubCallback = null;
      return true;
    } finally {
      completingGitHubCallback = null;
    }
  })();
  return completingGitHubCallback;
}

function GitHubDialog({ props, onClose }: { props: AccountProps; onClose: () => void }) {
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const [mode, setMode] = useState<"settings" | "manual" | "manifest" | "import" | "connection">(
    props.openImportRequest ? "import" : "settings",
  );
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [notice, setNotice] = useState<Message>(null);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<Repository | null>(null);
  const [disconnectConfirm, setDisconnectConfirm] = useState(false);
  const load = async () => {
    const next = await api<GitHubStatus>("/github-app");
    setStatus(next);
    if (next.configured) {
      const repos = await api<{ repositories?: Repository[] }>("/github-app/repositories");
      setRepositories(repos.repositories ?? []);
    }
  };
  const retryRepositories = async () => {
    setNotice(null);
    try {
      const repos = await api<{ repositories?: Repository[] }>("/github-app/repositories");
      setRepositories(repos.repositories ?? []);
    } catch (error) {
      setNotice({ text: message(error), error: true });
    }
  };
  useEffect(() => {
    void load().catch((error) => setNotice({ text: message(error), error: true }));
  }, []);
  useEffect(() => {
    if (props.openImportRequest) setMode("import");
  }, [props.openImportRequest?.requestId]);
  useEffect(() => {
    if (props.openConnectionRequest) setMode("connection");
  }, [props.openConnectionRequest?.requestId]);
  const formAction = async (event: FormEvent<HTMLFormElement>, action: () => Promise<void>) => {
    event.preventDefault();
    setNotice(null);
    try {
      await action();
    } catch (error) {
      setNotice({ text: message(error), error: true });
    }
  };
  const warning = developmentOrigin() ? (
    <p className="github-app-warning">
      localhost はGitHubからWebhookを受信できません。本番ではHTTPSの公開URLで設定してください。
    </p>
  ) : null;
  if (!status)
    return (
      <Modal id="github-app-dialog" title="GitHub App" onClose={onClose}>
        <p>接続状態を確認しています…</p>
        <Output value={notice} />
      </Modal>
    );
  if (mode === "manual")
    return (
      <Modal id="github-app-dialog" title="既存のGitHub Appを接続" onClose={onClose}>
        {warning}
        <form
          data-testid="github-app-manual-form"
          onSubmit={(event) =>
            formAction(event, async () => {
              const form = new FormData(event.currentTarget);
              await api("/github-app/configure", {
                method: "POST",
                body: {
                  appId: Number(form.get("appId")),
                  privateKey: String(form.get("privateKey") ?? ""),
                  webhookSecret: String(form.get("webhookSecret") ?? ""),
                  publicUrl: location.origin,
                },
              });
              props.toast("GitHub Appを接続しました");
              props.onRefresh();
              await load();
              setMode("settings");
            })
          }
        >
          <label>
            App ID
            <input name="appId" inputMode="numeric" required />
          </label>
          <label>
            Private key
            <textarea name="privateKey" rows={5} required />
          </label>
          <label>
            Webhook secret
            <input name="webhookSecret" type="password" required />
          </label>
          <label>
            Public URL
            <input value={location.origin} readOnly />
          </label>
          <button className="github-app-primary" data-testid="github-app-manual-submit">
            GitHub Appを接続
          </button>
          <Output value={notice} />
        </form>
      </Modal>
    );
  if (mode === "manifest")
    return (
      <ManifestForm
        warning={warning}
        notice={notice}
        onClose={onClose}
        onManual={() => setMode("manual")}
        onError={setNotice}
      />
    );
  if (mode === "import") {
    if (!status.configured)
      return (
        <Modal id="github-app-import" title="GitHubからデプロイ" onClose={onClose}>
          <p>GitHub Appを接続すると、許可済みのリポジトリを選ぶだけでデプロイできます。</p>
          <div className="github-app-actions">
            <button
              type="button"
              className="github-app-primary"
              data-testid="github-app-import-connect"
              onClick={() => setMode("settings")}
            >
              GitHub Appを接続
            </button>
            <button
              type="button"
              className="github-app-secondary"
              data-testid="github-app-import-manual"
              onClick={() => {
                onClose();
                props.onManualGit();
              }}
            >
              URLを手動入力
            </button>
          </div>
        </Modal>
      );
    const available = repositories.filter((repo) =>
      repo.repository.toLowerCase().includes(query.toLowerCase()),
    );
    return (
      <Modal id="github-app-import" title="GitHubからデプロイ" onClose={onClose}>
        {chosen ? (
          <ImportForm
            repository={chosen}
            environmentId={props.openImportRequest?.environmentId ?? props.environmentId}
            usedNames={props.openImportRequest?.usedNames ?? []}
            protected={props.openImportRequest?.protected ?? false}
            onDone={() => {
              props.toast("GitHubサービスをステージしました");
              props.onRefresh();
              onClose();
            }}
            onBack={() => setChosen(null)}
          />
        ) : (
          <>
            <label className="github-app-import-search-label">
              リポジトリを検索
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="owner/repository"
                data-testid="github-app-import-search"
              />
            </label>
            <div className="github-app-import-results">
              {available.map((repo) => (
                <button
                  type="button"
                  className="github-app-repo github-app-import-repository"
                  data-testid="github-app-import-repository"
                  key={repo.repositoryId}
                  onClick={() => setChosen(repo)}
                >
                  <span>
                    <strong>{repo.repository}</strong>
                    <small>
                      {repo.private ? "Private" : "Public"} · default: {repo.defaultBranch}
                    </small>
                  </span>
                  <b>選ぶ</b>
                </button>
              ))}
              {!available.length && (
                <p className="github-app-empty" data-testid="github-app-import-empty">
                  許可されたリポジトリがありません。
                </p>
              )}
            </div>
            {notice?.error && (
              <button
                type="button"
                className="github-app-secondary"
                data-testid="github-app-import-retry"
                onClick={() => void retryRepositories()}
              >
                再試行
              </button>
            )}
            <button
              type="button"
              className="github-app-secondary"
              onClick={() => {
                onClose();
                props.onManualGit();
              }}
            >
              URLを手動入力
            </button>
          </>
        )}
      </Modal>
    );
  }
  if (mode === "connection") {
    const request = props.openConnectionRequest;
    const source = request?.repositoryUrl
      ?.replace(/\.git$/i, "")
      .replace(/^https:\/\/github\.com\//i, "")
      .toLowerCase();
    const candidates = source
      ? repositories.filter((repository) => repository.repository.toLowerCase() === source)
      : repositories;
    return (
      <Modal id="github-app-connection" title="GitHub Appを接続" onClose={onClose}>
        {!status.configured ? (
          <>
            <p>GitHub Appを接続すると、サービスのpushとPR Previewを設定できます。</p>
            <button type="button" className="github-app-primary" onClick={() => setMode("manifest")}>
              GitHub Appを作成
            </button>
            <button type="button" className="github-app-secondary" onClick={() => setMode("manual")}>
              既存のAppを接続
            </button>
          </>
        ) : !request ? (
          <p className="github-app-error">対象サービスを確認できませんでした。</p>
        ) : (
          <ConnectionForm
            serviceId={request.serviceId}
            repositories={candidates}
            onDone={() => {
              props.toast("GitHub連携を保存しました");
              props.onRefresh();
              onClose();
            }}
            onSettings={() => setMode("settings")}
          />
        )}
      </Modal>
    );
  }
  if (disconnectConfirm && status.configured)
    return (
      <DisconnectConfirm
        status={status}
        onCancel={() => setDisconnectConfirm(false)}
        onDone={() => {
          props.toast("GitHub Appを解除しました");
          props.onRefresh();
          onClose();
        }}
      />
    );
  return (
    <Modal id="github-app-dialog" title="GitHub App" onClose={onClose}>
      {status.configured ? (
        <>
          <p>接続済みのAppで許可されたリポジトリを選び、pushとPRのデプロイを設定できます。</p>
          {warning}
          <dl className="github-app-status">
            <dt>App</dt>
            <dd>
              {status.slug || "GitHub App"}
              {status.appId ? ` #${status.appId}` : ""}
            </dd>
            <dt>Webhook</dt>
            <dd>
              <code>{status.webhookUrl || "準備中"}</code>
            </dd>
          </dl>
          <div className="github-app-actions">
            {status.installUrl?.startsWith("https://github.com/apps/") && (
              <a
                className="github-app-primary"
                href={status.installUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="github-app-install"
              >
                GitHubでインストール
              </a>
            )}
            <button
              type="button"
              className="github-app-secondary"
              data-testid="github-app-repositories"
              onClick={() => void load()}
            >
              リポジトリを更新
            </button>
            <button
              type="button"
              className="github-app-danger-link"
              data-testid="github-app-disconnect"
              onClick={() => setDisconnectConfirm(true)}
            >
              接続を解除
            </button>
          </div>
          <div className="github-app-repository-list">
            {repositories.map((repo) => (
              <div className="github-app-repository" key={repo.repositoryId}>
                <strong>{repo.repository}</strong>
                <small>
                  {repo.private ? "Private" : "Public"} · {repo.defaultBranch}
                </small>
              </div>
            ))}
          </div>
          <button
            type="button"
            className="github-app-primary"
            onClick={() => setMode("import")}
            disabled={!props.environmentId}
          >
            GitHubからデプロイ
          </button>
          {props.afterSetup && (
            <button
              type="button"
              className="github-app-secondary"
              data-testid="github-app-later"
              onClick={onClose}
            >
              あとで設定する
            </button>
          )}
        </>
      ) : (
        <>
          <p>GitHub Appを接続すると、許可済みのリポジトリを選ぶだけでデプロイできます。</p>
          {warning}
          <div className="github-app-actions">
            <button
              type="button"
              className="github-app-primary"
              data-testid="github-app-create"
              onClick={() => setMode("manifest")}
            >
              GitHub Appを作成
            </button>
            <button
              type="button"
              className="github-app-secondary"
              data-testid="github-app-existing"
              onClick={() => setMode("manual")}
            >
              既存のAppを接続
            </button>
            <button
              type="button"
              className="github-app-secondary"
              data-testid="github-app-later"
              onClick={onClose}
            >
              あとで設定する
            </button>
          </div>
        </>
      )}
      <Output value={notice} />
    </Modal>
  );
}
function DisconnectConfirm({
  status,
  onCancel,
  onDone,
}: {
  status: GitHubStatus;
  onCancel: () => void;
  onDone: () => void;
}) {
  const [notice, setNotice] = useState<Message>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal id="github-app-disconnect-confirm" title="GitHub Appを解除" onClose={onCancel}>
      <p>
        <strong>{status.slug || "GitHub App"}</strong>
        の接続を解除します。既存のサービスは削除されませんが、pushの自動デプロイとPR Previewは止まります。
      </p>
      <div className="github-app-confirm">
        <button
          type="button"
          className="github-app-danger"
          data-testid="github-app-disconnect-confirm"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setNotice({ text: "解除しています…" });
            void api("/github-app/disconnect", { method: "POST", body: {} })
              .then(onDone)
              .catch((error: unknown) => {
                setNotice({ text: message(error), error: true });
                setBusy(false);
              });
          }}
        >
          解除する
        </button>
        <button type="button" className="github-app-secondary" onClick={onCancel} disabled={busy}>
          キャンセル
        </button>
      </div>
      <Output value={notice} />
    </Modal>
  );
}
function ConnectionForm({
  serviceId,
  repositories,
  onDone,
  onSettings,
}: {
  serviceId: string;
  repositories: Repository[];
  onDone: () => void;
  onSettings: () => void;
}) {
  const [selected, setSelected] = useState(repositories[0]?.repositoryId ?? 0);
  const [notice, setNotice] = useState<Message>(null);
  const repository = repositories.find((item) => item.repositoryId === selected);
  const [branch, setBranch] = useState(repository?.defaultBranch ?? "main");
  useEffect(() => {
    const next = repositories.find((item) => item.repositoryId === selected);
    if (next) setBranch(next.defaultBranch);
  }, [repositories, selected]);
  if (!repositories.length)
    return (
      <>
        <p className="github-app-empty">このサービスのリポジトリはGitHub Appに許可されていません。</p>
        <button
          type="button"
          className="github-app-secondary"
          data-testid="github-app-permissions"
          onClick={onSettings}
        >
          GitHubのアクセス許可を変更
        </button>
      </>
    );
  return (
    <form
      data-testid="github-app-connection-form"
      onSubmit={(event) => {
        event.preventDefault();
        const repo = repositories.find((item) => item.repositoryId === selected);
        if (!repo) return;
        const values = new FormData(event.currentTarget);
        void api("/github-app/connections", {
          method: "POST",
          body: {
            serviceId,
            repositoryId: repo.repositoryId,
            installationId: repo.installationId,
            branch,
            autoDeploy: values.get("autoDeploy") === "on",
            previews: values.get("previews") === "on",
          },
        })
          .then(onDone)
          .catch((error: unknown) => setNotice({ text: message(error), error: true }));
      }}
    >
      <fieldset>
        <legend>Repository</legend>
        {repositories.map((item) => (
          <label className="github-app-repo" key={item.repositoryId}>
            <input
              type="radio"
              name="repositoryId"
              checked={selected === item.repositoryId}
              onChange={() => setSelected(item.repositoryId)}
            />
            <span>
              <strong>{item.repository}</strong>
              <small>
                {item.private ? "Private" : "Public"} · default: {item.defaultBranch}
              </small>
            </span>
          </label>
        ))}
      </fieldset>
      <label>
        Branch
        <input value={branch} onChange={(event) => setBranch(event.target.value)} required />
      </label>
      <label className="github-app-check">
        <input name="autoDeploy" type="checkbox" defaultChecked /> pushで本番へ自動デプロイ
      </label>
      <label className="github-app-check">
        <input name="previews" type="checkbox" defaultChecked /> PRごとにPreviewを作成
      </label>
      <button type="submit" className="github-app-primary" data-testid="github-app-connection-submit">
        連携を保存
      </button>
      <Output value={notice} />
    </form>
  );
}

function ImportForm({
  repository,
  environmentId,
  usedNames,
  protected: protectedEnvironment,
  onDone,
  onBack,
}: {
  repository: Repository;
  environmentId: string | null;
  usedNames: string[];
  protected: boolean;
  onDone: () => void;
  onBack: () => void;
}) {
  const [kind, setKind] = useState("web");
  const [notice, setNotice] = useState<Message>(null);
  const idempotency = useRef({ fingerprint: "", key: crypto.randomUUID() });
  const suggested = useMemo(() => {
    const base =
        repository.repository
          .split("/")
          .at(-1)
          ?.toLowerCase()
          .replace(/[^a-z0-9-]+/g, "-") || "web",
      names = new Set(usedNames.map((name) => name.toLowerCase()));
    let candidate = base.slice(0, 63).replace(/-+$/g, "") || "web";
    for (let suffix = 2; names.has(candidate); suffix += 1)
      candidate = `${base.slice(0, Math.max(1, 62 - String(suffix).length)).replace(/-+$/g, "") || "web"}-${suffix}`;
    return candidate;
  }, [repository, usedNames]);
  return (
    <form
      data-testid="github-app-import-form"
      className="github-app-import-form"
      onSubmit={(event) => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const name = String(values.get("name") ?? "").trim();
        const branch = String(values.get("branch") ?? "").trim();
        if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
          setNotice({ text: "サービス名は小文字の英数字とハイフンで入力してください。", error: true });
          return;
        }
        if (!environmentId) {
          setNotice({ text: "環境を選び直してください。", error: true });
          return;
        }
        const body = {
          environmentId,
          installationId: repository.installationId,
          repositoryId: repository.repositoryId,
          name,
          kind,
          branch,
          ...(kind === "web"
            ? {
                port: Number(values.get("port")),
                domains: String(values.get("domains") ?? "")
                  .split(",")
                  .map((value) => value.trim())
                  .filter(Boolean),
              }
            : {}),
          ...(String(values.get("subdirectory") ?? "").trim()
            ? { subdirectory: String(values.get("subdirectory")).trim() }
            : {}),
          autoDeploy: values.get("autoDeploy") === "on",
          previews: values.get("previews") === "on",
        };
        const fingerprint = JSON.stringify(body);
        if (idempotency.current.fingerprint && idempotency.current.fingerprint !== fingerprint)
          idempotency.current.key = crypto.randomUUID();
        idempotency.current.fingerprint = fingerprint;
        void api("/github-app/import", {
          method: "POST",
          idempotencyKey: idempotency.current.key,
          body,
        })
          .then(onDone)
          .catch((error: unknown) => setNotice({ text: message(error), error: true }));
      }}
    >
      <div className="github-app-import-chosen">
        <div>
          <strong>{repository.repository}</strong>
          <small>
            {repository.private ? "Private" : "Public"} · {repository.defaultBranch}
          </small>
        </div>
        <button type="button" className="github-app-text-button" onClick={onBack}>
          変更
        </button>
      </div>
      <label>
        サービス名
        <input
          name="name"
          defaultValue={suggested}
          maxLength={63}
          required
          data-testid="github-app-import-name"
        />
      </label>
      <label>
        種類
        <select
          name="kind"
          value={kind}
          data-testid="github-app-import-kind"
          onChange={(event) => setKind(event.target.value)}
        >
          <option value="web">Web / API</option>
          <option value="bot">Bot / Worker</option>
        </select>
      </label>
      {kind === "web" && (
        <label>
          Port
          <input
            name="port"
            type="number"
            defaultValue="3000"
            min="1"
            max="65535"
            required
            data-testid="github-app-import-port"
          />
        </label>
      )}
      <label>
        Branch
        <input
          name="branch"
          defaultValue={repository.defaultBranch}
          required
          data-testid="github-app-import-branch"
        />
      </label>
      <div className="github-app-import-switches">
        <label className="github-app-check">
          <input
            name="autoDeploy"
            type="checkbox"
            defaultChecked
            data-testid="github-app-import-auto-deploy"
          />{" "}
          pushで本番へ自動デプロイ
        </label>
        <label className="github-app-check">
          <input name="previews" type="checkbox" defaultChecked data-testid="github-app-import-previews" />{" "}
          PRごとにPreviewを作成
        </label>
      </div>
      <details>
        <summary>詳細設定</summary>
        <label>
          サブディレクトリ
          <input name="subdirectory" placeholder="apps/web" data-testid="github-app-import-subdirectory" />
        </label>
        <label>
          Domain{" "}
          <input name="domains" placeholder="app.example.com" data-testid="github-app-import-domains" />
        </label>
      </details>
      <button type="submit" className="github-app-primary" data-testid="github-app-import-submit">
        {protectedEnvironment ? "変更を確認する" : "デプロイする"}
      </button>
      <Output value={notice} testId="github-app-import-output" />
    </form>
  );
}

function ManifestForm({
  warning,
  notice,
  onClose,
  onManual,
  onError,
}: {
  warning: ReactNode;
  notice: Message;
  onClose: () => void;
  onManual: () => void;
  onError: (value: Message) => void;
}) {
  const submitRef = useRef<HTMLFormElement>(null);
  const [target, setTarget] = useState<{ action: string; manifest: string } | null>(null);
  useEffect(() => {
    if (target) submitRef.current?.submit();
  }, [target]);
  return (
    <Modal id="github-app-dialog" title="GitHub Appを作成" onClose={onClose}>
      {warning}
      <form
        data-testid="github-app-manifest-form"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          void api<{ action?: string; manifest?: unknown }>("/github-app/manifest", {
            method: "POST",
            body: {
              name: String(form.get("name") ?? "Knotplane"),
              organization: String(form.get("organization") ?? ""),
              publicUrl: location.origin,
            },
          })
            .then((response: { action?: string; manifest?: unknown }) => {
              const action = validManifestAction(response.action);
              if (!action || !response.manifest) throw new Error("GitHubへの接続先を検証できませんでした。");
              setTarget({ action, manifest: JSON.stringify(response.manifest) });
            })
            .catch((error: unknown) => onError({ text: message(error), error: true }));
        }}
      >
        <label>
          App name
          <input name="name" defaultValue="Knotplane" maxLength={34} required />
        </label>
        <label>
          GitHub organization <span>任意</span>
          <input name="organization" />
        </label>
        <label>
          Public URL
          <input value={location.origin} readOnly />
        </label>
        <button className="github-app-primary" data-testid="github-app-manifest-submit">
          GitHubで作成を続ける
        </button>
        <Output value={notice} />
      </form>
      {target && (
        <form ref={submitRef} method="POST" action={target.action} hidden>
          <input type="hidden" name="manifest" value={target.manifest} />
        </form>
      )}
      <button type="button" className="github-app-secondary" onClick={onManual}>
        既存のAppを接続
      </button>
    </Modal>
  );
}

export function PasskeyPanel({ onClose, onRefresh }: { onClose: () => void; onRefresh: () => void }) {
  return createPortal(<PasskeySettings onClose={onClose} onRefresh={onRefresh} />, document.body);
}

export function Account(props: AccountProps) {
  const [screen, setScreen] = useState<"passkeys" | "github" | "host-update" | null>(null);
  const [onboardingShown, setOnboardingShown] = useState(false);
  useEffect(() => {
    if (openGitHubSettingsAfterCallback) {
      openGitHubSettingsAfterCallback = false;
      setScreen("github");
    }
  }, []);
  useEffect(() => {
    if (props.afterSetup && !onboardingShown) {
      setOnboardingShown(true);
      setScreen("github");
    }
  }, [onboardingShown, props.afterSetup]);
  useEffect(() => {
    if (props.openImportRequest) setScreen("github");
  }, [props.openImportRequest?.requestId]);
  useEffect(() => {
    if (props.openConnectionRequest) setScreen("github");
  }, [props.openConnectionRequest?.requestId]);
  return (
    <>
      <div className="account-actions">
        <button id="github-app-open" type="button" className="quiet" onClick={() => setScreen("github")}>
          GitHub App
        </button>
        <button id="passkey-open" type="button" className="quiet" onClick={() => setScreen("passkeys")}>
          パスキー
        </button>
        <button id="host-update-open" type="button" className="quiet" onClick={() => setScreen("host-update")}>
          本体更新
        </button>
      </div>
      {screen === "passkeys" && (
        <PasskeyPanel onClose={() => setScreen(null)} onRefresh={props.onRefresh} />
      )}
      {screen === "github" && (
        <GitHubDialog
          props={props}
          onClose={() => {
            setScreen(null);
            props.onGitHubClose?.();
          }}
        />
      )}
      {screen === "host-update" && (
        <Modal id="host-update-dialog" title="本体の更新" eyebrow="Knotplane" onClose={() => setScreen(null)}>
          <HostUpdate />
        </Modal>
      )}
    </>
  );
}
