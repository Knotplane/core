(() => {
  "use strict";

  const root = "/api/v1/github-app";
  const $ = (selector, from = document) => from.querySelector(selector);
  const esc = (value) => String(value ?? "").replace(/[&<>\"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]);
  let callback = null;
  let callbackBusy = false;

  async function api(path = "", options = {}) {
    const init = { credentials: "same-origin", ...options, headers: { ...(options.headers || {}) } };
    if (init.body && typeof init.body !== "string") { init.body = JSON.stringify(init.body); init.headers["Content-Type"] = "application/json"; }
    if (["POST", "PUT", "PATCH", "DELETE"].includes(init.method)) init.headers["Idempotency-Key"] ||= crypto.randomUUID();
    const response = await fetch(`${root}${path}`, init);
    const payload = (response.headers.get("content-type") || "").includes("application/json") ? await response.json() : {};
    if (!response.ok) throw new Error(payload.error || `GitHub Appの操作に失敗しました（${response.status}）`);
    return payload;
  }
  function tell(node, message = "", error = false) { if (!node) return; node.textContent = message; node.classList.toggle("is-error", error); node.hidden = !message; }
  function callbackNotice(message, error = false) { const notice = $("#github-app-callback-notice"); if (!notice) return; notice.classList.toggle("github-app-callback-error", error); notice.replaceChildren(); const text = document.createElement("span"); text.textContent = message; const dismiss = document.createElement("button"); dismiss.type = "button"; dismiss.className = "github-app-notice-close"; dismiss.setAttribute("aria-label", "通知を閉じる"); dismiss.textContent = "×"; dismiss.onclick = () => notice.remove(); notice.append(text, dismiss); }
  function toast(message) { window.dispatchEvent(new CustomEvent("knotplane:toast", { detail: { message } })); }
  function refresh() { window.dispatchEvent(new Event("knotplane:refresh")); }
  function close(dialog) { dialog?.remove(); }
  function dialog(title, content, id = "github-app-dialog") {
    $("#" + id)?.querySelector(".github-app-close")?.click();
    const overlay = document.createElement("div"); overlay.id = id; overlay.className = "github-app-backdrop";
    overlay.innerHTML = `<section class="github-app-dialog" role="dialog" aria-modal="true" aria-labelledby="github-app-dialog-title"><button type="button" class="github-app-close" aria-label="閉じる">×</button><p class="github-app-eyebrow">GITHUB APP</p><h2 id="github-app-dialog-title">${esc(title)}</h2><div class="github-app-dialog-body">${content}</div></section>`;
    const focusable = () => [...overlay.querySelectorAll("button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled])")].filter((item) => !item.hidden);
    const onKeydown = (event) => { if (event.key === "Escape") { event.preventDefault(); dismiss(); } else if (event.key === "Tab") { const items = focusable(); if (!items.length) return; const first = items[0], last = items.at(-1); if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); } } };
    const dismiss = () => { overlay.querySelectorAll("input[type=password], textarea").forEach((input) => { input.value = ""; }); document.removeEventListener("keydown", onKeydown); close(overlay); }; overlay.onclick = (event) => { if (event.target === overlay) dismiss(); }; $(".github-app-close", overlay).onclick = dismiss; document.addEventListener("keydown", onKeydown);
    document.body.append(overlay); requestAnimationFrame(() => $("input, textarea, button:not(.github-app-close)", overlay)?.focus()); return { overlay, close: dismiss };
  }
  function sameOrigin() { return window.location.origin; }
  function developmentOrigin() { return /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(sameOrigin()); }
  function validGitHubUrl(value, pathPattern) {
    try { const url = new URL(value); return url.protocol === "https:" && url.hostname === "github.com" && (!pathPattern || pathPattern.test(url.pathname)) ? url.toString() : null; } catch { return null; }
  }
  function validManifestAction(value) { return validGitHubUrl(value, /^\/(?:settings\/apps\/new|organizations\/[^/]+\/settings\/apps\/new)$/); }
  function validInstallUrl(value) { return validGitHubUrl(value, /^\/apps\/[^/]+\/installations\//); }
  function localWarning() { return developmentOrigin() ? `<p class="github-app-warning">localhost はGitHubからWebhookを受信できません。本番ではHTTPSの公開URLで設定してください。</p>` : ""; }
  async function authenticated() {
    const response = await fetch("/api/v1/session", { credentials: "same-origin" });
    if (!response.ok) return false; const session = await response.json(); return Boolean(session.initialized && session.authenticated);
  }
  function manuallyConfigure() {
    const modal = dialog("既存のGitHub Appを接続", `${localWarning()}<p>GitHub Appの設定画面から、App ID・秘密鍵・Webhook secretを入力します。秘密鍵は送信後にブラウザへ保存されません。</p><form data-testid="github-app-manual-form"><label>App ID<input name="appId" inputmode="numeric" autocomplete="off" required></label><label>Private key<textarea name="privateKey" rows="5" autocomplete="off" spellcheck="false" required></textarea></label><label>Webhook secret<input name="webhookSecret" type="password" autocomplete="new-password" required></label><label>Public URL<input name="publicUrl" value="${esc(sameOrigin())}" readonly aria-readonly="true"></label><button type="submit" class="github-app-primary" data-testid="github-app-manual-submit">GitHub Appを接続</button><output aria-live="polite" hidden></output></form>`);
    const form = $("form", modal.overlay), output = $("output", form);
    form.onsubmit = async (event) => { event.preventDefault(); const button = $("button[type=submit]", form); button.disabled = true; tell(output, "接続しています…");
      try { const values = new FormData(form); await api("/configure", { method: "POST", body: { appId: Number(values.get("appId")), privateKey: String(values.get("privateKey") || ""), webhookSecret: String(values.get("webhookSecret") || ""), publicUrl: sameOrigin() } }); form.reset(); modal.close(); toast("GitHub Appを接続しました"); refresh(); await openSettings(); }
      catch (error) { form.elements.privateKey.value = ""; form.elements.webhookSecret.value = ""; tell(output, error.message, true); button.disabled = false; }
    };
  }
  function submitManifest(result) {
    const action = validManifestAction(result?.action); if (!action || !result?.manifest || typeof result.manifest !== "object") throw new Error("GitHubへの接続先を検証できませんでした。");
    const form = document.createElement("form"); form.method = "POST"; form.action = action; form.hidden = true;
    const input = document.createElement("input"); input.type = "hidden"; input.name = "manifest"; input.value = JSON.stringify(result.manifest); form.append(input); document.body.append(form); form.submit();
  }
  function createApp() {
    const modal = dialog("GitHub Appを作成", `${localWarning()}<p>名前と公開URLをKnotplaneが設定します。GitHubでAppを作ったあと、作成時に発行される情報を安全に登録します。</p><form data-testid="github-app-manifest-form"><label>App name<input name="name" value="Knotplane" maxlength="34" autocomplete="off" required></label><label>GitHub organization <span>任意</span><input name="organization" autocomplete="off" placeholder="個人アカウントなら空欄"></label><label>Public URL<input name="publicUrl" value="${esc(sameOrigin())}" readonly aria-readonly="true"></label><button type="submit" class="github-app-primary" data-testid="github-app-manifest-submit">GitHubでAppを作成</button><output aria-live="polite" hidden></output></form><button type="button" class="github-app-text-button" data-testid="github-app-manual-open">すでにあるAppを入力する</button>`);
    const form = $("form", modal.overlay), output = $("output", form);
    $("[data-testid=github-app-manual-open]", modal.overlay).onclick = () => { modal.close(); manuallyConfigure(); };
    form.onsubmit = async (event) => { event.preventDefault(); const button = $("button[type=submit]", form); button.disabled = true; tell(output, "GitHubを開いています…");
      try { const values = new FormData(form); const result = await api("/manifest", { method: "POST", body: { name: String(values.get("name") || "Knotplane"), ...(String(values.get("organization") || "").trim() ? { organization: String(values.get("organization")).trim() } : {}), publicUrl: sameOrigin() } }); submitManifest(result); }
      catch (error) { tell(output, error.message, true); button.disabled = false; }
    };
  }
  function chooseSetup() {
    const modal = dialog("GitHubを接続", `${localWarning()}<p>pushで本番へ自動デプロイし、PRごとのPreviewを作れるようにします。後からいつでも設定できます。</p><div class="github-app-choices"><button type="button" data-testid="github-app-create"><strong>新しいGitHub Appを作成</strong><span>推奨 · 必要な権限を自動で設定</span></button><button type="button" data-testid="github-app-existing"><strong>既存のAppを入力</strong><span>すでに組織で管理している場合</span></button><button type="button" data-testid="github-app-later"><strong>あとで設定</strong><span>GitHub AppなしでCanvasを始める</span></button></div>`);
    $("[data-testid=github-app-create]", modal.overlay).onclick = () => { modal.close(); createApp(); };
    $("[data-testid=github-app-existing]", modal.overlay).onclick = () => { modal.close(); manuallyConfigure(); };
    $("[data-testid=github-app-later]", modal.overlay).onclick = () => modal.close();
  }
  async function repositories(output) {
    try { const result = await api("/repositories"); return Array.isArray(result.repositories) ? result.repositories : []; } catch (error) { tell(output, error.message, true); return null; }
  }
  function repositorySource(service) {
    const url = String(service?.git?.url || "").replace(/^git@github\.com:/, "https://github.com/").replace(/\.git$/i, "");
    const match = url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)$/i); return match?.[1]?.toLowerCase() || "";
  }
  async function openConnection(service) {
    if (!service?.id) return openSettings();
    const modal = dialog(`${service.name} をGitHubに連携`, `<p>許可済みのリポジトリだけが表示されます。URLと一致する候補を先に選択しています。</p><div class="github-app-repository-list" aria-live="polite"><span>リポジトリを読み込んでいます…</span></div><output aria-live="polite" hidden></output>`);
    const list = $(".github-app-repository-list", modal.overlay), output = $("output", modal.overlay);
    try { const status = await api(); if (!status.configured) { modal.close(); chooseSetup(); return; } } catch (error) { list.replaceChildren(); tell(output, error.message, true); return; }
    const repos = await repositories(output); if (repos === null) { list.replaceChildren(); return; }
    const source = repositorySource(service);
    const matching = source ? repos.filter((repo) => String(repo.repository).toLowerCase() === source) : [];
    if (!matching.length) { list.innerHTML = `<p class="github-app-empty">${source ? `${esc(source)} はこのGitHub Appに許可されていません。` : "このサービスのGitHub URLを確認できません。"}</p><button type="button" class="github-app-secondary" data-testid="github-app-permissions">GitHubのアクセス許可を変更</button>`; $("[data-testid=github-app-permissions]", list).onclick = () => { modal.close(); openSettings(); }; return; }
    list.innerHTML = `<form data-testid="github-app-connection-form"><fieldset><legend>Repository</legend>${matching.map((repo, index) => { const checked = index === 0; return `<label class="github-app-repo"><input type="radio" name="repositoryId" value="${Number(repo.repositoryId)}" data-installation-id="${Number(repo.installationId)}" data-default-branch="${esc(repo.defaultBranch)}" ${checked ? "checked" : ""}><span><strong>${esc(repo.repository)}</strong><small>${repo.private ? "Private" : "Public"} · default: ${esc(repo.defaultBranch)}</small></span></label>`; }).join("")}</fieldset><label>Branch<input name="branch" required></label><label class="github-app-check"><input type="checkbox" name="autoDeploy" checked> pushで本番へ自動デプロイ</label><label class="github-app-check"><input type="checkbox" name="previews" checked> PRごとにPreviewを作成</label><button type="submit" class="github-app-primary" data-testid="github-app-connection-submit">連携を保存</button></form>`;
    const form = $("form", list), branch = form.elements.branch;
    const syncBranch = () => { branch.value = form.querySelector("input[name=repositoryId]:checked")?.dataset.defaultBranch || "main"; }; form.querySelectorAll("input[name=repositoryId]").forEach((input) => input.onchange = syncBranch); syncBranch();
    form.onsubmit = async (event) => { event.preventDefault(); const button = $("button[type=submit]", form), selected = form.querySelector("input[name=repositoryId]:checked"); button.disabled = true; tell(output, "連携を保存しています…");
      try { const values = new FormData(form); await api("/connections", { method: "POST", body: { serviceId: service.id, repositoryId: Number(selected.value), installationId: Number(selected.dataset.installationId), branch: String(values.get("branch")), autoDeploy: values.get("autoDeploy") === "on", previews: values.get("previews") === "on" } }); modal.close(); toast("GitHub連携を保存しました"); refresh(); }
      catch (error) { tell(output, error.message, true); button.disabled = false; }
    };
  }
  async function disconnect(status) {
    const modal = dialog("GitHub Appを解除", `<p><strong>${esc(status.slug || "GitHub App")}</strong> の接続を解除します。既存のサービスは削除されませんが、pushの自動デプロイとPR Previewは止まります。</p><div class="github-app-confirm"><button type="button" class="github-app-danger" data-testid="github-app-disconnect-confirm">解除する</button><button type="button" class="github-app-secondary">キャンセル</button></div><output aria-live="polite" hidden></output>`);
    const output = $("output", modal.overlay); $(".github-app-secondary", modal.overlay).onclick = modal.close;
    $("[data-testid=github-app-disconnect-confirm]", modal.overlay).onclick = async (event) => { const button = event.currentTarget; button.disabled = true; tell(output, "解除しています…"); try { await api("/disconnect", { method: "POST", body: {} }); modal.close(); toast("GitHub Appを解除しました"); refresh(); } catch (error) { tell(output, error.message, true); button.disabled = false; } };
  }
  async function openSettings() {
    const modal = dialog("GitHub App", `<p>接続状態を確認しています…</p>`, "github-app-settings");
    try { const status = await api(); if (!status.configured) { modal.close(); chooseSetup(); return; }
      const installUrl = validInstallUrl(status.installUrl); modal.overlay.querySelector(".github-app-dialog-body").innerHTML = `<p>接続済みのAppで許可されたリポジトリを選んで、pushとPRのデプロイを設定できます。</p>${localWarning()}<dl class="github-app-status"><dt>App</dt><dd>${esc(status.slug || "GitHub App")}${status.appId ? ` <code>#${Number(status.appId)}</code>` : ""}</dd><dt>Webhook</dt><dd><code>${esc(status.webhookUrl || "準備中")}</code></dd></dl><div class="github-app-actions">${installUrl ? `<a class="github-app-primary" href="${esc(installUrl)}" target="_blank" rel="noopener noreferrer" data-testid="github-app-install">GitHubでインストール</a>` : ""}<button type="button" class="github-app-secondary" data-testid="github-app-repositories">リポジトリを更新</button><button type="button" class="github-app-danger-link" data-testid="github-app-disconnect">接続を解除</button></div><div class="github-app-repository-list" aria-live="polite"></div>`;
      const list = $(".github-app-repository-list", modal.overlay), show = async () => { list.innerHTML = "<span>リポジトリを更新しています…</span>"; const repos = await repositories(list); if (repos === null) return; list.innerHTML = repos.length ? repos.map((repo) => `<div class="github-app-repository"><strong>${esc(repo.repository)}</strong><small>${repo.private ? "Private" : "Public"} · ${esc(repo.defaultBranch)}</small></div>`).join("") : `<p class="github-app-empty">まだリポジトリがありません。GitHubでAppをインストールしてアクセスを許可してください。</p>`; };
      $("[data-testid=github-app-repositories]", modal.overlay).onclick = show; $("[data-testid=github-app-disconnect]", modal.overlay).onclick = () => { modal.close(); disconnect(status); }; await show(); $("#github-app-callback-notice")?.remove();
    } catch (error) { modal.overlay.querySelector(".github-app-dialog-body").innerHTML = `<p class="github-app-error">${esc(error.message)}</p><button type="button" class="github-app-secondary">閉じる</button>`; $(".github-app-secondary", modal.overlay).onclick = modal.close; }
  }
  async function completeCallback() {
    if (!callback || callbackBusy) return;
    callbackBusy = true;
    try { if (!(await authenticated())) return; await api("/callback", { method: "POST", body: callback }); callback = null; $("#github-app-callback-notice")?.remove(); toast("GitHub Appを作成しました。GitHubでインストールを続けてください。"); refresh(); await openSettings(); }
    catch (error) { callbackNotice(`GitHub Appの登録を完了できませんでした: ${error.message}`, true); }
    finally { callbackBusy = false; }
  }
  function captureReturn() {
    const url = new URL(window.location.href); if (!/^\/github-app\/(callback|installed)$/.test(url.pathname)) return;
    const callbackRoute = url.pathname.endsWith("/callback");
    if (callbackRoute) { const state = url.searchParams.get("state"), code = url.searchParams.get("code"); if (state && code) callback = { state, code }; }
    history.replaceState({}, document.title, "/");
    const notice = document.createElement("div"); notice.id = "github-app-callback-notice"; notice.className = "github-app-callback-notice"; notice.setAttribute("role", "status"); document.body.append(notice); callbackNotice(callback ? "GitHub Appの登録を完了しています…" : callbackRoute ? "GitHubから必要な情報を受け取れませんでした。もう一度GitHub Appの作成を開始してください。" : "GitHub Appのインストールを確認しています…");
    if (callback) void completeCallback(); else if (callbackRoute) notice.classList.add("github-app-callback-error"); else void authenticated().then((ok) => { if (ok) return openSettings(); window.addEventListener("knotplane:auth", () => void openSettings(), { once: true }); });
  }

  window.KnotplaneGitHubApp = { openOnboarding: chooseSetup, openSettings, openConnection };
  window.addEventListener("knotplane:auth", () => void completeCallback());
  document.addEventListener("DOMContentLoaded", captureReturn);
})();
