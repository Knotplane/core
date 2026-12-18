import {
  StrictMode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import {
  Link,
  Navigate,
  Outlet,
  RouterProvider,
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
  useMatch,
  useNavigate,
} from "@tanstack/react-router";
import "../public/styles.css";
import "../public/canvas.css";
import "../public/platform.css";
import "../public/passkey.css";
import "../public/github-app.css";
import "./auth.css";
import "./passkey-setup.css";
import { createPasskey, GitHubReturn, newRecoveryKey, PasskeyLogin, passkeysSupported } from "./Account";
import { ApiError, api, setAuthenticationFailureHandler } from "./api";
import { Dashboard } from "./Dashboard";
import { ProjectsHome } from "./ProjectsHome";

type Session = {
  initialized: boolean;
  authenticated: boolean;
  passkeysAvailable: boolean;
  adminDomainEnabled?: boolean;
  passkeySetupOrigin?: string;
};

type SetupCompletion = { adminDomain?: string } | null;

type SessionContextValue = {
  session: Session;
  afterSetup: SetupCompletion;
  clearAfterSetup: () => void;
  refresh: () => Promise<void>;
  setupCompleted: (completion?: Exclude<SetupCompletion, null>) => Promise<void>;
};

const SessionContext = createContext<SessionContextValue | null>(null);
const projectSearch = (search: Record<string, unknown>): { project?: string } => ({
  project: typeof search.project === "string" && search.project.length <= 128 ? search.project || undefined : undefined,
});
const platformTabs = new Set(["overview", "observability", "team", "routes", "config", "media", "events", "ai", "data", "automation", "runtime", "recovery", "scale"]);

// A setup URL may carry the initial one-time token in its fragment. Browsers
// never send fragments in HTTP requests, so this is deliberately captured
// before routing and immediately removed from the address bar. Keep it only
// in this module until setup succeeds or the user leaves /setup.
const setupTokenPattern = /^[A-Za-z0-9_-]{32}$/;
let linkedSetupToken: string | null = null;
if (typeof window !== "undefined" && window.location.pathname === "/setup" && window.location.hash) {
  const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
  if (token && setupTokenPattern.test(token)) linkedSetupToken = token;
  window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}`);
}

function clearLinkedSetupToken() {
  linkedSetupToken = null;
}

function useSession() {
  const value = useContext(SessionContext);
  if (!value) throw new Error("Session context is unavailable");
  return value;
}

function Header() {
  return (
    <header className="topbar">
      <Link className="brand" to="/" aria-label="Knotplane home">
        <i>K</i> knotplane
      </Link>
    </header>
  );
}

function SessionFailure({ retry }: { retry: () => Promise<void> }) {
  const [retrying, setRetrying] = useState(false);

  return (
    <main className="auth-view">
      <p className="kicker">KNOTPLANE CONTROL</p>
      <h1>Controlに接続できません</h1>
      <p>ネットワークまたはControlの起動状態を確認して、もう一度試してください。</p>
      <button
        className="button primary"
        type="button"
        disabled={retrying}
        onClick={() => {
          setRetrying(true);
          void retry().finally(() => setRetrying(false));
        }}
      >
        {retrying ? "再接続中…" : "再試行"}
      </button>
    </main>
  );
}

function RootLayout() {
  const [session, setSession] = useState<Session | null>(null);
  const [failed, setFailed] = useState(false);
  const [afterSetup, setAfterSetup] = useState<SetupCompletion>(null);
  const request = useRef(0);
  const controller = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    const current = ++request.current;
    controller.current?.abort();
    const nextController = new AbortController();
    controller.current = nextController;

    try {
      const next = await api<Session>("session", { signal: nextController.signal });
      if (current !== request.current) return;
      setSession(next);
      setFailed(false);
    } catch (error) {
      if (current !== request.current || (error instanceof DOMException && error.name === "AbortError")) {
        return;
      }
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    setAuthenticationFailureHandler(() => void refresh());
    return () => {
      controller.current?.abort();
      setAuthenticationFailureHandler(null);
    };
  }, [refresh]);

  if (failed && !session) return <SessionFailure retry={refresh} />;
  if (!session) return <main className="auth-view" aria-busy="true" />;

  return (
    <SessionContext.Provider
      value={{
        session,
        afterSetup,
        clearAfterSetup: () => setAfterSetup(null),
        refresh,
        setupCompleted: async (completion = {}) => {
          setAfterSetup(completion);
          await refresh();
        },
      }}
    >
      <Outlet />
    </SessionContext.Provider>
  );
}

function SetupPage() {
  const { session, setupCompleted } = useSession();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [hasLinkedToken, setHasLinkedToken] = useState(() => linkedSetupToken !== null);
  const [preferPassword, setPreferPassword] = useState(false);
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState("");
  const passkeyAvailable = session.passkeySetupOrigin === window.location.origin && passkeysSupported();
  const setupWithPasskey = passkeyAvailable && !preferPassword;


  useEffect(() => () => {
    // StrictMode runs an effect cleanup while the same route is still active.
    // Defer the check so that only an actual route change forgets the token.
    queueMicrotask(() => {
      if (window.location.pathname !== "/setup") clearLinkedSetupToken();
    });
  }, []);

  if (session.initialized) {
    clearLinkedSetupToken();
    return <Navigate to={session.authenticated ? "/" : "/login"} replace />;
  }

  return (
    <>
      <Header />
      <main>
        <section id="setup-view" className="auth-view">
          <h1>Knotplane の初期設定</h1>
          <p>最初の管理者アカウントを作成します。</p>
          <form
            id="setup-form"
            className="auth-card"
            data-testid="setup-form"
            onSubmit={async (event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              const token = hasLinkedToken ? linkedSetupToken : String(form.get("token") ?? "").trim();
              const adminDomain = String(form.get("adminDomain") ?? "").trim().toLowerCase();
              if (!token) {
                setMessage("セットアップトークンを入力してください。");
                return;
              }
              if (setupWithPasskey && !recoveryKey) {
                setRecoveryKey(newRecoveryKey());
                setMessage("");
                return;
              }
              if (setupWithPasskey && form.get("recoveryKeySaved") !== "on") {
                setMessage("復旧キーを保存してから続けてください。");
                return;
              }
              if (adminDomain && !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(adminDomain)) {
                setMessage("独自ドメインは control.example.com の形式で入力してください。");
                return;
              }
              setBusy(true);
              setMessage("");
              try {
                if (setupWithPasskey) {
                  const options = await api("setup/passkey/options", { body: { token } });
                  const response = await createPasskey(options);
                  await api("setup/passkey/verify", { body: { token, response, recoveryKey } });
                  setRecoveryKey(null);
                } else {
                  await api("setup", {
                    body: { token, password: form.get("password"), ...(adminDomain ? { adminDomain } : {}) },
                  });
                }
                clearLinkedSetupToken();
                await setupCompleted(adminDomain ? { adminDomain } : {});
              } catch (error) {
                if (hasLinkedToken && error instanceof ApiError && error.status === 401) {
                  clearLinkedSetupToken();
                  setHasLinkedToken(false);
                  setMessage("インストールURLのトークンは無効です。セットアップトークンを入力してください。");
                } else {
                  setMessage(error instanceof Error ? error.message : "セットアップに失敗しました");
                }
              } finally {
                setBusy(false);
              }
            }}
          >
            <h2>管理者を登録</h2>
            {hasLinkedToken ? (
              <p className="setup-link-token-help">インストールURLのトークンを受け取りました。</p>
            ) : (
              <label>
                セットアップトークン
                <input name="token" type="password" autoComplete="one-time-code" required />
              </label>
            )}
            {setupWithPasskey ? (
              <div className="setup-passkey-fields">
                {recoveryKey ? (
                  <>
                    <p>パスキーが使えなくなったときは、ログイン画面にこの復旧キーを入力します。パスワードマネージャーなど安全な場所に保存してください。</p>
                    <div className="setup-recovery-key">
                      <code data-testid="setup-recovery-key">{recoveryKey}</code>
                      <button className="button" type="button" disabled={busy} onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(recoveryKey);
                          setCopyStatus("コピーしました。");
                        } catch {
                          setCopyStatus("復旧キーを選択してコピーしてください。");
                        }
                      }}>コピー</button>
                    </div>
                    <span className="setup-copy-status" aria-live="polite">{copyStatus}</span>
                    <label className="setup-recovery-confirm">
                      <input name="recoveryKeySaved" type="checkbox" disabled={busy} required />
                      復旧キーを保存した
                    </label>
                  </>
                ) : (
                  <p>指紋や顔認証など、端末のロック解除でログインできます。</p>
                )}
                {session.adminDomainEnabled ? (
                  <small>管理画面に独自ドメインを使う場合は、パスワードで設定してから、独自ドメインでパスキーを登録してください。</small>
                ) : null}
              </div>
            ) : (
              <>
                <label>
                  管理者パスワード
                  <input
                    name="password"
                    type="password"
                    minLength={12}
                    autoComplete="new-password"
                    required
                  />
                </label>
                {session.adminDomainEnabled ? (
                  <label>
                    管理画面の独自ドメイン <span className="optional-field">任意</span>
                    <input
                      name="adminDomain"
                      type="text"
                      inputMode="url"
                      autoComplete="url"
                      placeholder="control.example.com"
                      aria-describedby="admin-domain-help"
                    />
                    <small id="admin-domain-help">このサーバーのIPへDNSを向けてから入力してください。証明書が使える状態になるまで少し時間がかかる場合があります。</small>
                  </label>
                ) : null}
              </>
            )}
            <button className="button primary" type="submit" disabled={busy}>
              {busy ? "設定中…" : setupWithPasskey ? recoveryKey ? "パスキーを登録" : "パスキーで設定" : "管理者アカウントを作成"}
            </button>
            {passkeyAvailable ? (
              <button className="button setup-mode-toggle" type="button" disabled={busy} onClick={() => {
                setPreferPassword(!preferPassword);
                setRecoveryKey(null);
                setCopyStatus("");
                setMessage("");
              }}>
                {setupWithPasskey ? "代わりにパスワードで設定" : "代わりにパスキーで設定"}
              </button>
            ) : null}
            <output aria-live="polite">{message}</output>
          </form>
        </section>
      </main>
    </>
  );
}

function LoginPanel() {
  const { session, refresh } = useSession();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  if (!session.initialized) return <Navigate to="/setup" replace />;
  if (session.authenticated) return <Navigate to="/" replace />;

  return (
    <>
      <Header />
      <main>
        <section id="login-view" className="auth-view">
          <p className="kicker">KNOTPLANE CONTROL</p>
          <h1>Knotplane にログイン</h1>
          <p>パスキー、パスワード、または復旧キーでログインできます。</p>
          <form
            id="login-form"
            className="auth-card"
            data-testid="login-form"
            onSubmit={async (event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              setBusy(true);
              setMessage("");
              try {
                await api("login", { body: { password: form.get("password") } });
                await refresh();
              } catch (error) {
                setMessage(error instanceof Error ? error.message : "ログインに失敗しました");
              } finally {
                setBusy(false);
              }
            }}
          >
            <h2>ログイン</h2>
            {session.passkeysAvailable ? <PasskeyLogin onSuccess={() => void refresh()} /> : null}
            <label>
              パスワードまたは復旧キー
              <input
                id="login-password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
              />
            </label>
            <button className="button primary" disabled={busy}>
              {busy ? "ログイン中…" : "パスワードでログイン"}
            </button>
            <output aria-live="polite">{message}</output>
          </form>
        </section>
      </main>
    </>
  );
}

function CallbackPage() {
  const { session } = useSession();
  const navigate = useNavigate();
  const finishGitHubReturn = useCallback(
    (_message: string) => {
      void navigate({ to: "/canvas", replace: true });
    },
    [navigate],
  );

  if (!session.initialized) return <Navigate to="/setup" replace />;

  return (
    <>
      <GitHubReturn authenticated={session.authenticated} onDone={finishGitHubReturn} />
      {!session.authenticated ? <LoginPanel /> : null}
    </>
  );
}

function AuthenticatedLayout() {
  const { session, afterSetup, clearAfterSetup, refresh } = useSession();
  const navigate = useNavigate();
  const homeMatch = useMatch({ from: "/authenticated/", shouldThrow: false });
  const canvasMatch = useMatch({ from: "/authenticated/canvas", shouldThrow: false });
  const platformMatch = useMatch({ from: "/authenticated/platform/$tab", shouldThrow: false });
  const platformTab = platformMatch?.params.tab ?? null;
  const project = canvasMatch?.search.project ?? platformMatch?.search.project;

  const logout = useCallback(async () => {
    await api("logout", { method: "POST", body: {} });
    clearAfterSetup();
    await refresh();
    void navigate({ to: "/login" });
  }, [clearAfterSetup, navigate, refresh]);

  const navigatePlatform = useCallback(
    (tab: string | null) => {
      if (tab && platformTabs.has(tab)) {
        void navigate({ to: "/platform/$tab", params: { tab }, search: { project } });
      } else {
        void navigate({ to: "/canvas", search: { project } });
      }
    },
    [navigate, project],
  );
  const navigateProject = useCallback(
    (id: string) => {
      if (platformTab) {
        void navigate({ to: "/platform/$tab", params: { tab: platformTab }, search: { project: id } });
      } else {
        void navigate({ to: "/canvas", search: { project: id } });
      }
    },
    [navigate, platformTab],
  );

  if (!session.initialized) return <Navigate to="/setup" replace />;
  if (!session.authenticated) return <Navigate to="/login" replace />;
  if (homeMatch) return <ProjectsHome onLogout={logout} afterSetup={afterSetup} clearAfterSetup={clearAfterSetup} passkeysAvailable={session.passkeysAvailable} refreshSession={refresh} />;

  return (
    <>
      <Dashboard
        afterSetup={afterSetup}
        onLogout={logout}
        platformTab={platformTab}
        navigatePlatform={navigatePlatform}
        requestedProject={project}
        navigateProject={navigateProject}
      />
      <Outlet />
    </>
  );
}

function NotFoundPage() {
  return (
    <main className="auth-view">
      <p className="kicker">404</p>
      <h1>ページが見つかりません</h1>
      <Link className="button primary" to="/">
        Controlへ戻る
      </Link>
    </main>
  );
}

const rootRoute = createRootRoute({ component: RootLayout, notFoundComponent: NotFoundPage });
const setupRoute = createRoute({ getParentRoute: () => rootRoute, path: "/setup", component: SetupPage });
const loginRoute = createRoute({ getParentRoute: () => rootRoute, path: "/login", component: LoginPanel });
const githubCallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/github-app/callback",
  component: CallbackPage,
});
const githubInstalledRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/github-app/installed",
  component: CallbackPage,
});
const authenticatedRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "authenticated",
  component: AuthenticatedLayout,
});
const homeRoute = createRoute({ getParentRoute: () => authenticatedRoute, path: "/" });
const canvasRoute = createRoute({ getParentRoute: () => authenticatedRoute, path: "/canvas", validateSearch: projectSearch });
const platformRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/platform/$tab",
  validateSearch: projectSearch,
  beforeLoad: ({ params }) => {
    if (!platformTabs.has(params.tab)) throw redirect({ to: "/canvas" });
  },
});
const routeTree = rootRoute.addChildren([
  setupRoute,
  loginRoute,
  githubCallbackRoute,
  githubInstalledRoute,
  authenticatedRoute.addChildren([homeRoute, canvasRoute, platformRoute]),
]);
const router = createRouter({ routeTree, defaultPreload: "intent" });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
