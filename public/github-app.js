(() => {
  "use strict";

  const root = "/api/v1/github-app";
  const $ = (selector, from = document) => from.querySelector(selector);
  const esc = (value) => String(value ?? "").replace(/[&<>\"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]);
  const icon = (name, className = "github-app-icon") => {
    const paths = {
      github: '<path d="M7.2 15.9c-3.7 1.1-3.7-1.9-5.2-2.3m10.4 4.6v-2.9c0-.8.1-1.2-.4-1.7 2.1-.2 4.3-1 4.3-4.6a3.6 3.6 0 0 0-1-2.5 3.3 3.3 0 0 0-.1-2.5s-.8-.3-2.6 1a9.1 9.1 0 0 0-4.8 0c-1.8-1.3-2.6-1-2.6-1a3.3 3.3 0 0 0-.1 2.5 3.6 3.6 0 0 0-1 2.5c0 3.6 2.2 4.4 4.3 4.6-.4.4-.5.8-.5 1.7v2.9"/>',
      repo: '<path d="M4 4.6A2.6 2.6 0 0 1 6.6 2H16v14H6.6A2.6 2.6 0 0 0 4 18.6v-14ZM4 4.6v14M7 5h5M7 8h5"/>',
      arrow: '<path d="M4 10h11M11 5l5 5-5 5"/>',
      info: '<circle cx="10" cy="10" r="7"/><path d="M10 9v4M10 6.4h.01"/>',
    };
    return `<svg class="${className}" viewBox="0 0 20 20" aria-hidden="true">${paths[name] || paths.info}</svg>`;
  };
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
  function callbackNotice(message, error = false) { const notice = $("#github-app-callback-notice"); if (!notice) return; notice.classList.toggle("github-app-callback-error", error); notice.replaceChildren(); const graphic = document.createElement("span"); graphic.className = "github-app-notice-icon"; graphic.innerHTML = icon(error ? "info" : "info"); const text = document.createElement("span"); text.textContent = message; const dismiss = document.createElement("button"); dismiss.type = "button"; dismiss.className = "github-app-notice-close"; dismiss.setAttribute("aria-label", "通知を閉じる"); dismiss.textContent = "×"; dismiss.onclick = () => notice.remove(); notice.append(graphic, text, dismiss); }
  function toast(message) { window.dispatchEvent(new CustomEvent("knotplane:toast", { detail: { message } })); }
  function refresh() { window.dispatchEvent(new Event("knotplane:refresh")); }
  function close(dialog) { dialog?.remove(); }
  function dialog(title, content, id = "github-app-dialog") {
    $("#" + id)?.querySelector(".github-app-close")?.click();
    const overlay = document.createElement("div"); overlay.id = id; overlay.className = "github-app-backdrop";
    overlay.innerHTML = `<section class="github-app-dialog" role="dialog" aria-modal="true" aria-labelledby="github-app-dialog-title"><button type="button" class="github-app-close" aria-label="閉じる">×</button><p class="github-app-eyebrow"><span class="github-app-dialog-mark">${icon("github")}</span>GitHub App</p><h2 id="github-app-dialog-title">${esc(title)}</h2><div class="github-app-dialog-body">${content}</div></section>`;
    const focusable = () => [...overlay.querySelectorAll("button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled])")].filter((item) => !item.hidden);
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
  function localWarning() { return developmentOrigin() ? `<p class="github-app-warning">${icon("info")}<span>localhost はGitHubからWebhookを受信できません。本番ではHTTPSの公開URLで設定してください。</span></p>` : ""; }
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
    list.innerHTML = `<form data-testid="github-app-connection-form"><fieldset><legend>Repository</legend>${matching.map((repo, index) => { const checked = index === 0; return `<label class="github-app-repo"><input type="radio" name="repositoryId" value="${Number(repo.repositoryId)}" data-installation-id="${Number(repo.installationId)}" data-default-branch="${esc(repo.defaultBranch)}" ${checked ? "checked" : ""}>${icon("repo")}<span><strong>${esc(repo.repository)}</strong><small>${repo.private ? "Private" : "Public"} · default: ${esc(repo.defaultBranch)}</small></span></label>`; }).join("")}</fieldset><label>Branch<input name="branch" required></label><label class="github-app-check"><input type="checkbox" name="autoDeploy" checked> pushで本番へ自動デプロイ</label><label class="github-app-check"><input type="checkbox" name="previews" checked> PRごとにPreviewを作成</label><button type="submit" class="github-app-primary" data-testid="github-app-connection-submit">連携を保存</button></form>`;
    const form = $("form", list), branch = form.elements.branch;
    const syncBranch = () => { branch.value = form.querySelector("input[name=repositoryId]:checked")?.dataset.defaultBranch || "main"; }; form.querySelectorAll("input[name=repositoryId]").forEach((input) => input.onchange = syncBranch); syncBranch();
    form.onsubmit = async (event) => { event.preventDefault(); const button = $("button[type=submit]", form), selected = form.querySelector("input[name=repositoryId]:checked"); button.disabled = true; tell(output, "連携を保存しています…");
      try { const values = new FormData(form); await api("/connections", { method: "POST", body: { serviceId: service.id, repositoryId: Number(selected.value), installationId: Number(selected.dataset.installationId), branch: String(values.get("branch")), autoDeploy: values.get("autoDeploy") === "on", previews: values.get("previews") === "on" } }); modal.close(); toast("GitHub連携を保存しました"); refresh(); }
      catch (error) { tell(output, error.message, true); button.disabled = false; }
    };
  }
  function importServiceName(repository, usedNames) {
    const base = String(repository || "").split("/").at(-1)?.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "web";
    const names = new Set((usedNames || []).map((name) => String(name).toLowerCase()));
    let candidate = base.slice(0, 63).replace(/-+$/g, "") || "web", suffix = 2;
    while (names.has(candidate)) { candidate = `${base.slice(0, Math.max(1, 62 - String(suffix).length)).replace(/-+$/g, "") || "web"}-${suffix}`; suffix += 1; }
    return candidate;
  }
  function validImportScope(scope) {
    return Boolean(scope && /^[0-9a-f-]{36}$/i.test(String(scope.environmentId || "")));
  }
  function importOutput(output, message, error = false) { tell(output, message, error); }
  function openManualGit(modal) { modal.close(); window.dispatchEvent(new Event("knotplane:manual-git")); }
  async function openImport(scope) {
    if (!validImportScope(scope)) { toast("環境を選び直してください"); return; }
    const modal = dialog("GitHubからデプロイ", `<p>GitHub Appで許可したリポジトリを選ぶと、固定したcommitから安全にデプロイします。</p><div class="github-app-import-loading" aria-live="polite">GitHub Appを確認しています…</div>`, "github-app-import");
    try {
      const status = await api();
      if (!status.configured) {
        modal.overlay.querySelector(".github-app-dialog-body").innerHTML = `<p>GitHub Appを接続すると、許可済みのリポジトリを選ぶだけでデプロイできます。</p><div class="github-app-actions"><button type="button" class="github-app-primary" data-testid="github-app-import-connect">GitHub Appを接続</button><button type="button" class="github-app-secondary" data-testid="github-app-import-manual">URLを手動入力</button></div>`;
        $("[data-testid=github-app-import-connect]", modal.overlay).onclick = () => { modal.close(); chooseSetup(); };
        $("[data-testid=github-app-import-manual]", modal.overlay).onclick = () => openManualGit(modal);
        return;
      }
      const response = await api("/repositories");
      const repositories = Array.isArray(response.repositories) ? response.repositories.filter((repository) => repository && typeof repository === "object" && Number.isSafeInteger(repository.installationId) && Number.isSafeInteger(repository.repositoryId) && typeof repository.repository === "string" && typeof repository.defaultBranch === "string") : [];
      renderImport(modal, scope, repositories);
    } catch (error) {
      modal.overlay.querySelector(".github-app-dialog-body").innerHTML = `<p class="github-app-error">${esc(error.message)}</p><div class="github-app-actions"><button type="button" class="github-app-secondary" data-testid="github-app-import-retry">再試行</button><button type="button" class="github-app-secondary" data-testid="github-app-import-permissions">GitHub Appを確認</button></div>`;
      $("[data-testid=github-app-import-retry]", modal.overlay).onclick = () => { modal.close(); void openImport(scope); };
      $("[data-testid=github-app-import-permissions]", modal.overlay).onclick = () => { modal.close(); void openSettings(); };
    }
  }
  function renderImport(modal, scope, repositories, selectedIndex = null) {
    const body = $(".github-app-dialog-body", modal.overlay);
    const selected = Number.isInteger(selectedIndex) ? repositories[selectedIndex] : null;
    const warning = developmentOrigin() ? `<p class="github-app-warning github-app-import-warning">localhostではGitHubからのWebhookを受信できません。</p>` : "";
    body.innerHTML = selected
      ? `<div class="github-app-import-chosen">${icon("repo")}<div><strong>${esc(selected.repository)}</strong><small>${selected.private ? "Private" : "Public"} · ${esc(selected.defaultBranch)}</small></div><button type="button" class="github-app-text-button" data-testid="github-app-import-back">変更</button></div>${warning}${importForm(selected, scope)}`
      : `${warning}<label class="github-app-import-search-label">リポジトリを検索<input type="search" autocomplete="off" placeholder="owner/repository" data-testid="github-app-import-search"></label><div class="github-app-import-results" aria-live="polite"></div>${repositories.length ? `<button type="button" class="github-app-text-button" data-testid="github-app-import-manual">URLを手動入力</button>` : `<p class="github-app-empty" data-testid="github-app-import-empty">許可されたリポジトリがありません。</p><div class="github-app-actions"><button type="button" class="github-app-secondary" data-testid="github-app-import-permissions">GitHubのアクセス許可を変更</button><button type="button" class="github-app-secondary" data-testid="github-app-import-retry">再読み込み</button><button type="button" class="github-app-secondary" data-testid="github-app-import-manual">URLを手動入力</button></div>`}`;
    const results = $(".github-app-import-results", body);
    const renderResults = () => {
      const query = String($("[data-testid=github-app-import-search]", body)?.value || "").trim().toLowerCase();
      const filtered = repositories.map((repository, index) => ({ repository, index })).filter(({ repository }) => !query || repository.repository.toLowerCase().includes(query));
      results.innerHTML = filtered.length ? filtered.map(({ repository, index }) => `<button type="button" class="github-app-repo github-app-import-repository" data-testid="github-app-import-repository" data-repository-index="${index}">${icon("repo")}<span><strong>${esc(repository.repository)}</strong><small>${repository.private ? "Private" : "Public"} · default: ${esc(repository.defaultBranch)}</small></span><b>選ぶ</b></button>`).join("") : `<p class="github-app-empty">一致するリポジトリがありません。</p>`;
      results.querySelectorAll("[data-repository-index]").forEach((button) => button.onclick = () => renderImport(modal, scope, repositories, Number(button.dataset.repositoryIndex)));
    };
    const search = $("[data-testid=github-app-import-search]", body);
    if (search && results) { search.oninput = renderResults; renderResults(); }
    $("[data-testid=github-app-import-permissions]", body)?.addEventListener("click", () => { modal.close(); void openSettings(); });
    $("[data-testid=github-app-import-retry]", body)?.addEventListener("click", () => { modal.close(); void openImport(scope); });
    $("[data-testid=github-app-import-manual]", body)?.addEventListener("click", () => openManualGit(modal));
    $("[data-testid=github-app-import-back]", body)?.addEventListener("click", () => renderImport(modal, scope, repositories));
    const form = $("[data-testid=github-app-import-form]", body);
    if (!form || !selected) return;
    const kind = form.elements.kind, port = form.elements.port, portLabel = port.closest("label");
    const syncKind = () => { portLabel.hidden = kind.value !== "web"; port.disabled = kind.value !== "web"; };
    kind.onchange = syncKind; syncKind();
    form.onsubmit = async (event) => {
      event.preventDefault();
      const submit = $("[data-testid=github-app-import-submit]", form), output = $("[data-testid=github-app-import-output]", form), values = new FormData(form);
      const name = String(values.get("name") || "").trim();
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) { importOutput(output, "サービス名は小文字の英数字とハイフンで入力してください。", true); return; }
      const branch = String(values.get("branch") || "").trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(branch) || branch.includes("..") || branch.includes("//")) { importOutput(output, "Branchを正しく入力してください。", true); return; }
      const selectedKind = String(values.get("kind"));
      const portValue = Number(values.get("port"));
      if (selectedKind === "web" && (!Number.isSafeInteger(portValue) || portValue < 1 || portValue > 65535)) { importOutput(output, "Portは1から65535で入力してください。", true); return; }
      const domains = String(values.get("domains") || "").split(",").map((value) => value.trim()).filter(Boolean);
      const subdirectory = String(values.get("subdirectory") || "").trim();
      const idempotencyKey = form.dataset.importIdempotencyKey ||= crypto.randomUUID();
      submit.disabled = true; importOutput(output, "commitを確認して変更を作成しています…");
      try {
        const result = await api("/import", { method: "POST", headers: { "Idempotency-Key": idempotencyKey }, body: { environmentId: scope.environmentId, installationId: selected.installationId, repositoryId: selected.repositoryId, name, kind: selectedKind, branch, ...(selectedKind === "web" ? { port: portValue, domains } : {}), ...(subdirectory ? { subdirectory } : {}), autoDeploy: values.get("autoDeploy") === "on", previews: values.get("previews") === "on" } });
        modal.close();
        toast(result.change?.status === "awaiting_approval" || scope.protected ? "GitHubサービスをステージしました。変更を確認してください。" : `${selected.repository} のデプロイを開始しました`);
        refresh();
      } catch (error) { importOutput(output, error.message, true); submit.disabled = false; }
    };
  }
  function importForm(repository, scope) {
    const name = importServiceName(repository.repository, scope.usedNames);
    return `<form data-testid="github-app-import-form" class="github-app-import-form"><input type="hidden" name="repositoryId" value="${Number(repository.repositoryId)}"><div class="github-app-import-row"><label class="github-app-import-name">サービス名<input name="name" value="${esc(name)}" maxlength="63" required data-testid="github-app-import-name"></label><label class="github-app-import-kind">種類<select name="kind" data-testid="github-app-import-kind"><option value="web">Web / API</option><option value="bot">Bot / Worker</option></select></label><label data-github-app-import-port>Port<input name="port" type="number" min="1" max="65535" value="3000" required data-testid="github-app-import-port"></label></div><label>Branch<input name="branch" value="${esc(repository.defaultBranch)}" maxlength="128" required data-testid="github-app-import-branch"></label><div class="github-app-import-switches"><label class="github-app-check"><input name="autoDeploy" type="checkbox" checked data-testid="github-app-import-auto-deploy"> pushで本番へ自動デプロイ</label><label class="github-app-check"><input name="previews" type="checkbox" checked data-testid="github-app-import-previews"> PRごとにPreviewを作成</label></div><details><summary>詳細設定</summary><label>サブディレクトリ<input name="subdirectory" maxlength="160" placeholder="apps/web" data-testid="github-app-import-subdirectory"></label><label>Domain <span>カンマ区切り</span><input name="domains" placeholder="app.example.com" data-testid="github-app-import-domains"></label></details><button type="submit" class="github-app-primary" data-testid="github-app-import-submit">${scope.protected ? "変更を確認する" : "デプロイする"}</button><output aria-live="polite" hidden data-testid="github-app-import-output"></output></form>`;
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

  window.KnotplaneGitHubApp = { openOnboarding: chooseSetup, openSettings, openConnection, openImport };
  window.addEventListener("knotplane:auth", () => void completeCallback());
  document.addEventListener("DOMContentLoaded", captureReturn);
})();
