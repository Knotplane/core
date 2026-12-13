(() => {
  const state = { data: null, session: null, projectId: null, environmentId: null, selected: null, connectFrom: null, draft: {}, poll: null, canvas: null, inspectorTab: "overview", alertsOpen: false, alertsTrigger: null, backupSubmitting: new Set(), rpcUsage: {}, activityOpen: true, activityInitialized: false, activityKind: "all", activityService: "all", activitySelected: null, noticeDismissedKey: null, noticeWasClear: true, syncError: null, gitWatchDrafts: {} };
  const $ = (value) => document.querySelector(value);
  const byId = (items, id) => (items || []).find((item) => item.id === id);
  const esc = (value) => String(value ?? "").replace(/[&<>\"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const isProtected = (environment) => Boolean(environment?.protected || environment?.name === "production" || environment?.name === "prod");
  const isPrivateDnsName = (value) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(String(value || ""));
  const resourceTypeLabel = (type) => type === "postgresql" ? "PostgreSQL" : type === "valkey" ? "Redis互換（Valkey）" : String(type || "Resource");
  const selectedEnvironment = () => byId(state.data?.environments, state.environmentId);
  const project = () => byId(state.data?.projects, state.projectId);
  const environmentServices = () => (state.data?.services || []).filter((item) => item.environmentId === state.environmentId);
  const environmentResources = () => (state.data?.resources || []).filter((item) => item.environmentId === state.environmentId);
  const environmentBackups = () => (state.data?.backups || []).filter((item) => item.environmentId === state.environmentId || item.targetEnvironmentId === state.environmentId);
  const draftFor = (service) => state.draft[service.id] || { bindings: { ...(service.bindings || {}) }, links: { ...(service.links || {}) }, rpcBindings: { ...(service.rpcBindings || {}) } };
  const effectiveBindings = (service) => draftFor(service).bindings;
  const effectiveLinks = (service) => draftFor(service).links;
  const effectiveRpcBindings = (service) => draftFor(service).rpcBindings;
  const rpcVersions = (service) => Object.entries(service?.rpc?.versions || {}).filter(([, methods]) => methods && typeof methods === "object");
  const rpcMethods = (service, version) => Object.entries(service?.rpc?.versions?.[version] || {}).filter(([, method]) => method && typeof method === "object");
  const rpcCapable = (service) => ["web", "bot"].includes(String(service?.kind || ""));
  const rpcSchemaChoices = { string: "文字列", number: "数値", boolean: "真偽値", null: "null", object: "オブジェクト", stringArray: "文字列の配列" };
  const schemaFromChoice = (choice) => choice === "object" ? { object: {} } : choice === "stringArray" ? { array: "string" } : choice;
  const schemaChoice = (schema) => schema === "string" || schema === "number" || schema === "boolean" || schema === "null" ? schema : schema?.array === "string" ? "stringArray" : "object";

  async function api(path, options = {}) {
    const init = { credentials: "same-origin", ...options, headers: { ...(options.headers || {}) } };
    if (init.body && typeof init.body !== "string") { init.body = JSON.stringify(init.body); init.headers["Content-Type"] = "application/json"; }
    if (["POST", "PUT", "PATCH", "DELETE"].includes(init.method)) init.headers["Idempotency-Key"] ||= crypto.randomUUID();
    const response = await fetch(`/api/v1${path}`, init);
    const payload = (response.headers.get("content-type") || "").includes("application/json") ? await response.json() : null;
    if (!response.ok) throw new Error(payload?.error || `Request failed (${response.status})`);
    return payload;
  }
  function toast(value) { const element = $("#toast"); element.textContent = value; element.hidden = false; clearTimeout(toast.timer); toast.timer = setTimeout(() => element.hidden = true, 3600); }
  function connection(online, label) { const item = $("#connection-status"); item.textContent = label; item.classList.toggle("offline", !online); $("#agent-dot")?.classList.toggle("offline", !online); }
  function view(id) { ["setup-view", "login-view", "dashboard-view"].forEach((item) => $("#" + item).hidden = item !== id); }
  function setOutput(id, value = "") { $(id).textContent = value; }
  window.addEventListener("knotplane:auth", (event) => { if (event.detail?.source !== "app") void refreshSession(); });
  window.addEventListener("knotplane:refresh", () => void refresh());
  window.addEventListener("knotplane:toast", (event) => toast(event.detail?.message || "更新しました"));
  window.addEventListener("knotplane:manual-git", () => { openServiceModal(); const source = $("#service-form")?.elements.source; if (source) { source.value = "git"; source.dispatchEvent(new Event("change")); } });

  async function refreshSession() {
    try {
      state.session = await api("/session");
      window.dispatchEvent(new CustomEvent("knotplane:auth", { detail: { authenticated: Boolean(state.session.authenticated), source: "app" } }));
      window.KnotplanePasskeys?.refresh?.();
      if (!state.session.initialized) { view("setup-view"); connection(true, "セットアップが必要"); return; }
      if (!state.session.authenticated) { view("login-view"); connection(true, "ログインが必要"); return; }
      view("dashboard-view"); $("#logout-button").hidden = false; await refresh();
      if (!state.poll) state.poll = setInterval(refresh, 4000);
    } catch (error) { view("login-view"); connection(false, "接続できません"); setOutput("#login-message", error.message); }
  }
  async function refresh() {
    try { state.data = await api("/state"); state.syncError = null; selectDefaults(); render(); connection(state.data.agentOnline, state.data.agentOnline ? "Agent online" : "Agent offline"); }
    catch (error) { state.syncError = "Controlとの同期に失敗しました"; renderAlerts(); renderNotice(); connection(false, "同期に失敗"); }
  }
  function selectDefaults() {
    const projects = state.data.projects || [];
    if (!projects.some((item) => item.id === state.projectId)) state.projectId = projects[0]?.id || null;
    const environments = (state.data.environments || []).filter((item) => item.projectId === state.projectId && !item.closedAt);
    if (!environments.some((item) => item.id === state.environmentId)) state.environmentId = environments.find((item) => item.name === "production")?.id || environments[0]?.id || null;
  }
  function render() {
    renderProjectPicker(); renderEnvironmentTabs(); renderCanvas(); renderChanges(); renderAlerts(); renderNotice(); renderActivity();
    window.dispatchEvent(new CustomEvent("knotplane:scope", { detail: { projectId: state.projectId, environmentId: state.environmentId } }));
  }
  function renderProjectPicker() {
    const select = $("#project-select"); select.replaceChildren();
    for (const item of state.data.projects || []) { const option = new Option(item.name, item.id, false, item.id === state.projectId); select.add(option); }
    select.disabled = !select.options.length;
  }
  function renderEnvironmentTabs() {
    const list = $("#environment-tabs"); list.replaceChildren(); const environments = (state.data.environments || []).filter((item) => item.projectId === state.projectId && !item.closedAt);
    for (const environment of environments) { const button = document.createElement("button"); button.className = `environment-tab ${environment.id === state.environmentId ? "active" : ""}`; button.textContent = environment.preview ? `↗ ${environment.name}` : environment.name; button.title = environment.protected ? "承認が必要な環境" : "環境"; button.onclick = () => { state.environmentId = environment.id; state.selected = null; state.connectFrom = null; render(); }; list.append(button); }
    const add = document.createElement("button"); add.className = "environment-tab add"; add.textContent = "+"; add.title = "環境を追加"; add.onclick = () => openEnvironmentModal(); list.append(add);
    const environment = selectedEnvironment(); $("#environment-title").textContent = environment ? environment.name : "環境を作成";
    $("#environment-note").textContent = environment ? [isProtected(environment) ? "保護された環境" : "プライベートネットワーク", environment.preview ? "Preview" : ""].filter(Boolean).join(" · ") : "";
    const headerActions = $(".head-actions");
    let headerVariables = $("#shared-variables-button");
    if (!headerVariables) { headerVariables = button("Vars", "quiet shared-variables-button", () => openSharedVariables("environment")); headerVariables.id = "shared-variables-button"; headerVariables.dataset.testid = "shared-variables-button"; headerVariables.title = "環境変数を管理"; headerActions.prepend(headerVariables); }
    headerVariables.hidden = !environment;
    let headerSync = $("#sync-environment-button");
    if (!headerSync) { headerSync = button("Sync", "quiet sync-environment-button", openSyncModal); headerSync.id = "sync-environment-button"; headerSync.dataset.testid = "sync-environment-button"; headerSync.title = "環境の構成を同期"; headerActions.prepend(headerSync); }
    headerSync.hidden = !environment;
    const actions = $("#environment-actions"); actions.replaceChildren();
    if (environment?.preview) { const close = button("Previewを閉じる", "quiet", () => closePreview(environment)); actions.append(close); }
    if (environment) { const network = button("内部ネットワーク", "quiet", openNetworkModal); const projectVariables = button("プロジェクト変数", "quiet", () => openSharedVariables("project")); const variables = button("環境変数", "quiet", () => openSharedVariables("environment")); const sync = button("Sync", "quiet", openSyncModal); actions.append(network, projectVariables, variables, sync); }
  }
  function renderCanvas() {
    const empty = $("#canvas-empty"), graph = $("#graph-canvas"); const services = environmentServices().map((service) => ({ ...service, bindings: effectiveBindings(service), links: effectiveLinks(service), rpcBindings: effectiveRpcBindings(service) })), resources = environmentResources();
    empty.hidden = Boolean(services.length || resources.length); graph.hidden = !(services.length || resources.length);
    if (!state.canvas && window.KnotplaneCanvas) {
      state.canvas = window.KnotplaneCanvas.create(graph, {
        onSelect(id) { const target = id ? [...environmentServices(), ...environmentResources()].find((item) => item.id === id) || null : null; if (state.connectFrom && target && target.id !== state.connectFrom.id) { openConnectModal(state.connectFrom, target); return; } state.selected = target; renderInspector(); },
        onConnect(sourceId, targetId) { const source = byId(environmentServices(), sourceId); const target = [...environmentServices(), ...environmentResources()].find((item) => item.id === targetId); if (source && target) openConnectModal(source, target); },
        onCreate() { openCreatePalette(); },
        onEdge(sourceId, targetId, edge) { const source = byId(environmentServices(), sourceId); const target = [...environmentServices(), ...environmentResources()].find((item) => item.id === targetId); if (source && target) { if (edge?.type === "rpc") openRpcBindingModal(source, target, edge.alias); else openConnectModal(source, target); } },
        onError(message) { toast(message); }
      });
    }
    state.canvas?.update({ environmentId: state.environmentId, services, resources, selectedId: state.selected?.id || null, connectFromId: state.connectFrom?.id || null, draftedIds: Object.keys(state.draft), sourceEnvironmentId: selectedEnvironment()?.sourceEnvironmentId });
    renderInspector();
  }
  function renderInspector() {
    const area = $("#inspector-content"), item = state.selected, inspector = $("#inspector"); document.body.classList.toggle("has-inspector", Boolean(item)); inspector.hidden = !item; if (!item) { area.className = "inspector-empty"; area.replaceChildren(); return; }
    const service = byId(environmentServices(), item.id); area.className = "inspector-body";
    if (!service) {
      const users = environmentServices().filter((candidate) => Object.values(candidate.bindings || {}).includes(item.id));
      const postgres = item.type === "postgresql";
      const jobs = environmentBackups().filter((job) => job.resourceId === item.id || job.targetResourceId === item.id).sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
      area.innerHTML = `<p class="kicker">RESOURCE</p><h2>${esc(item.name)}</h2><p class="type-pill">${esc(resourceTypeLabel(item.type))} · ${esc(item.state)}</p><p>接続中のサービス</p><div class="binding-summary">${users.length ? users.map((candidate) => esc(candidate.name)).join("<br>") : "まだ接続されていません"}</div><button id="inspect-resource-add" class="button soft">サービスをつなぐ</button>${postgres ? backupPanel(item, jobs) : ""}`;
      $("#inspect-resource-add").onclick = () => { const candidate = environmentServices()[0]; if (candidate) openConnectModal(candidate, item); else openServiceModal(); };
      if (postgres) wireBackupPanel(item, jobs);
      return;
    }
    const bound = Object.entries(effectiveBindings(service)).map(([alias, id]) => [alias, byId(state.data.resources, id)]).filter(([, resource]) => resource);
    const links = Object.entries(effectiveLinks(service)).map(([alias, name]) => [alias, environmentServices().find((candidate) => candidate.name === name)]).filter(([, target]) => target);
    const domains = (service.domains || []).map((domain) => `<a href="https://${esc(domain)}${String(domain).endsWith(".localhost") ? `:${Number(state.data?.localHttpsPort || 8443)}` : ""}" target="_blank" rel="noreferrer">${esc(domain)}</a>`).join("<br>");
    const protectedEnvironment = isProtected(selectedEnvironment());
    const restartButton = protectedEnvironment ? "" : `<button id="service-redeploy" class="tiny">再デプロイ</button>`;
    const canRestart = ["running", "ready", "active"].includes(String(service.state).toLowerCase());
    const privateAddress = service.kind === "web" && service.port && isPrivateDnsName(service.name) ? `http://${esc(service.name)}.knotplane.internal:${Number(service.port)}` : "";
    const rpcPublished = rpcVersions(service);
    const rpcBound = Object.entries(effectiveRpcBindings(service));
    const rpcUsage = state.rpcUsage[service.id];
    const rpcBindingsView = rpcBound.length ? `<div class="rpc-binding-list">${rpcBound.map(([alias, binding]) => `<div class="rpc-binding-row"><button type="button" class="rpc-binding-target" data-rpc-binding-edit="${esc(alias)}"><strong>${esc(alias)}</strong><span>呼び出し先: ${esc(binding.service)} · ${esc(binding.version)}</span><small>${esc((binding.methods || []).join(", "))}</small></button><button type="button" class="tiny rpc-binding-remove" data-rpc-binding-remove="${esc(alias)}" aria-label="${esc(alias)} を削除">削除</button></div>`).join("")}</div>` : "<p class=\"rpc-empty\">呼び出し先はまだありません。</p>";
    const rpcProviderView = rpcPublished.length ? `<div class="rpc-contract-list">${rpcPublished.map(([version, methods]) => `<div class="rpc-contract-card"><strong>${esc(version)}</strong><small>公開メソッド</small><span>${esc(Object.keys(methods).join(", ") || "メソッドなし")}</span></div>`).join("")}</div>` : "<p class=\"rpc-empty\">公開中のメソッドはありません。</p>";
    const rpcUsageView = !rpcUsage ? "<p class=\"rpc-empty\">まだ読み込んでいません。</p>" : rpcUsage.error ? `<p class="rpc-empty rpc-error">${esc(rpcUsage.error)}</p>` : rpcUsage.items?.length ? `<div class="rpc-usage-table">${rpcUsage.items.map((item) => `<div><strong>${esc(item.method)}</strong><span>呼び出し元: ${esc(item.caller)} → ${esc(item.target)}</span><small>${esc(item.version)} · ${esc(item.outcome)} · ${esc(item.count)}回 · ${esc(item.durationMs)}ms</small></div>`).join("")}</div>` : "<p class=\"rpc-empty\">記録された呼び出しはありません。</p>";
    const rpcPanel = rpcCapable(service) ? `<div class="inspector-tab rpc-tab" data-tab="rpc" ${state.inspectorTab === "rpc" ? "" : "hidden"}><p class="rpc-intro">同じ環境内だけで呼び出せる関数の契約です。Private URL と通常の Binding はそのまま使えます。</p><section class="rpc-section"><div class="rpc-section-heading"><div><p class="rpc-section-label">PROVIDER</p><h3>公開メソッド</h3></div><button id="edit-rpc-provider" class="button soft">${rpcPublished.length ? "公開設定を編集" : "公開する"}</button></div>${rpcProviderView}</section><section class="rpc-section"><div class="rpc-section-heading"><div><p class="rpc-section-label">CLIENT</p><h3>呼び出し先</h3></div><button id="add-rpc-binding" class="button soft">呼び出し先を追加</button></div>${rpcBindingsView}</section><section class="rpc-section"><div class="rpc-section-heading"><div><p class="rpc-section-label">ACTIVITY</p><h3>呼び出し履歴</h3></div><button id="refresh-rpc-usage" class="tiny">履歴を更新</button></div>${rpcUsageView}</section></div>` : "";
    const activeTab = state.inspectorTab;
    area.innerHTML = `<p class="kicker">${service.git ? "GIT SERVICE" : "SERVICE"}</p><h2>${esc(service.name)}</h2><p class="type-pill"><span class="node-state ${esc(service.state)}"></span>${esc(service.kind)} · ${esc(service.state)}</p><div class="inspector-tabs"><button class="${activeTab === "overview" ? "active" : ""}" data-inspector-tab="overview">概要</button><button class="${activeTab === "network" ? "active" : ""}" data-inspector-tab="network">Network</button>${rpcCapable(service) ? `<button class="${activeTab === "rpc" ? "active" : ""}" data-inspector-tab="rpc">RPC</button>` : ""}<button class="${activeTab === "git" ? "active" : ""}" data-inspector-tab="git">Git</button></div><div class="inspector-tab" data-tab="overview" ${activeTab === "overview" ? "" : "hidden"}><dl><dt>ソース</dt><dd>${esc(service.git?.url || service.image || "未設定")}</dd><dt>環境変数</dt><dd>${(service.variableNames || []).length ? service.variableNames.map(esc).join(" · ") : "なし"}</dd>${domains ? `<dt>公開URL</dt><dd>${domains}</dd>` : ""}</dl><div class="inspector-actions"><button id="connect-mode" class="button soft">${state.connectFrom?.id === service.id ? "Bindingをやめる" : "Bindingを追加"}</button><button id="edit-service" class="quiet">設定</button><button id="logs-service" class="quiet">ログ</button></div><div class="service-operations"><button id="service-toggle" class="tiny">${service.desired === "running" ? "停止" : "起動"}</button>${canRestart ? `<button id="service-restart" class="tiny">再起動</button>` : ""}${restartButton}<button id="service-rollback" class="tiny">ロールバック</button></div><h3>Bindings</h3><div class="binding-summary">${[...bound.map(([alias, resource]) => `<button data-unbind="${esc(alias)}">${esc(alias)} <span>· ${esc(resource.name)}</span> ×</button>`), ...links.map(([alias, target]) => `<button data-unlink="${esc(alias)}">${esc(alias)} <span>· ${esc(target.name)}</span> ×</button>`)].join("") || "Bindingはまだありません"}</div></div><div class="inspector-tab" data-tab="network" ${activeTab === "network" ? "" : "hidden"}><p class="network-copy">同じ環境のすべてのサービスは、常にこのプライベートネットワークにいます。Bindingや線は通信許可ではなく、アプリに接続先を渡すための便利機能です。</p>${privateAddress ? `<label>Private URL<div class="copy-field"><code>${privateAddress}</code><button type="button" id="copy-private-url" class="tiny">コピー</button></div></label>` : ""}</div>${rpcPanel}<div class="inspector-tab" data-tab="git" ${activeTab === "git" ? "" : "hidden"}>${service.git ? `<p class="network-copy">${esc(service.git.url)}</p><button id="inspect-git" class="button soft">GitHub連携を設定</button>` : `<p class="network-copy">GitHubリポジトリを選ぶと、pushを自動デプロイできます。</p><button id="git-from-inspector" class="button soft">Gitを接続</button>`}</div>`;
    renderGitWatchControls(area.querySelector('[data-tab="git"]'), service);
    $("#connect-mode").onclick = () => { state.connectFrom = state.connectFrom?.id === service.id ? null : service; state.selected = null; renderCanvas(); };
    $("#edit-service").onclick = () => openServiceModal(service); $("#logs-service").onclick = () => showLogs(service);
    $("#service-toggle").onclick = () => serviceOperation(service, service.desired === "running" ? "stop" : "start");
    if ($("#service-redeploy")) $("#service-redeploy").onclick = () => serviceOperation(service, "redeploy");
    $("#service-restart")?.addEventListener("click", () => restartService(service));
    $("#service-rollback").onclick = () => serviceOperation(service, "rollback");
    area.querySelectorAll("[data-unbind]").forEach((element) => element.onclick = () => unbind(service, element.dataset.unbind)); area.querySelectorAll("[data-unlink]").forEach((element) => element.onclick = () => unlink(service, element.dataset.unlink));
    area.querySelectorAll("[data-inspector-tab]").forEach((button) => button.onclick = () => { state.inspectorTab = button.dataset.inspectorTab; renderInspector(); });
    $("#edit-rpc-provider")?.addEventListener("click", () => openRpcProviderModal(service));
    $("#add-rpc-binding")?.addEventListener("click", () => openRpcBindingModal(service));
    $("#refresh-rpc-usage")?.addEventListener("click", () => loadRpcUsage(service));
    area.querySelectorAll("[data-rpc-binding-edit]").forEach((element) => element.onclick = () => openRpcBindingModal(service, undefined, element.dataset.rpcBindingEdit));
    area.querySelectorAll("[data-rpc-binding-remove]").forEach((element) => element.onclick = () => removeRpcBinding(service, element.dataset.rpcBindingRemove));
    $("#copy-private-url")?.addEventListener("click", () => navigator.clipboard.writeText(`http://${service.name}.knotplane.internal:${Number(service.port)}`).then(() => toast("Private URLをコピーしました")).catch(() => toast("コピーできませんでした")));
    $("#inspect-git")?.addEventListener("click", openGitModal); $("#git-from-inspector")?.addEventListener("click", () => { openServiceModal(service); const source = $("#service-form")?.elements.source; if (source) { source.value = "git"; source.dispatchEvent(new Event("change")); } });
  }
  function backupStatus(job) {
    const value = String(job.status || "queued");
    return value === "succeeded" ? "完了" : value === "failed" ? "失敗" : value === "running" ? "実行中" : "待機中";
  }
  function timestamp(value) {
    const date = new Date(Number(value));
    return Number.isFinite(date.valueOf()) ? new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium", timeStyle: "medium" }).format(date) : "時刻を確認中";
  }
  function relativeTime(value) {
    const recordedAt = Number(value), elapsed = Date.now() - recordedAt;
    if (!Number.isFinite(recordedAt) || recordedAt <= 0 || elapsed < 0) return "時刻を確認中";
    if (elapsed < 45_000) return "たった今";
    if (elapsed < 60 * 60_000) return `${Math.floor(elapsed / 60_000)}分前`;
    if (elapsed < 24 * 60 * 60_000) return `${Math.floor(elapsed / (60 * 60_000))}時間前`;
    return `${Math.floor(elapsed / (24 * 60 * 60_000))}日前`;
  }
  function byteSize(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return "サイズを確認中";
    return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  function backupPanel(resource, jobs) {
    const row = (job) => {
      const restore = job.kind === "backup" && job.status === "succeeded" ? `<button class="tiny" data-restore-backup="${esc(job.id)}">別環境へ復元</button>` : "";
      const retry = job.status === "failed" ? `<button class="tiny" data-retry-backup="${esc(job.id)}">もう一度</button>` : "";
      const target = job.kind === "restore" && job.status === "succeeded" && job.targetEnvironmentId ? `<button class="tiny" data-open-restored="${esc(job.targetEnvironmentId)}">環境を開く</button>` : "";
      const timeLabel = job.kind === "backup" ? "取得日時" : "開始日時";
      const recordedAt = job.kind === "backup" ? (job.completedAt || job.createdAt) : job.createdAt;
      const detail = [`${timeLabel} ${timestamp(recordedAt)}`, job.kind === "backup" && job.bytes ? `保存サイズ ${byteSize(job.bytes)}` : "", job.targetEnvironmentName ? `復元先 ${job.targetEnvironmentName}` : "", job.error || ""].filter(Boolean).map(esc).join(" · ");
      return `<article class="backup-row status-${esc(job.status)}"><div><strong>${job.kind === "restore" ? "復元" : "スナップショット"} · ${backupStatus(job)}</strong><small>${detail}</small></div><div>${restore}${retry}${target}</div></article>`;
    };
    const currentRows = jobs.slice(0, 6).map(row).join("");
    const olderRows = jobs.slice(6).map(row).join("");
    return `<section class="backup-panel"><div class="backup-heading"><div><p class="kicker">RECOVERY</p><h3>バックアップ</h3></div><button id="create-backup" class="tiny primary">今すぐ作成</button></div><p class="backup-note">このDBの内容を暗号化して、この端末のローカル保存領域に保管します。<strong>自動削除なし</strong>。復元は必ず新しい独立環境へ行い、現在のDBは変更しません。</p><div class="backup-history">${currentRows || "<span class=\"empty-small\">まだバックアップはありません。</span>"}${olderRows ? `<details class="backup-older"><summary>以前のバックアップを表示（${jobs.length - 6}件）</summary><div class="backup-history">${olderRows}</div></details>` : ""}</div></section>`;
  }
  function wireBackupPanel(resource, jobs) {
    $("#create-backup")?.addEventListener("click", () => createBackup(resource));
    document.querySelectorAll("[data-restore-backup]").forEach((element) => element.addEventListener("click", () => openRestoreModal(jobs.find((job) => job.id === element.dataset.restoreBackup), resource)));
    document.querySelectorAll("[data-retry-backup]").forEach((element) => element.addEventListener("click", () => retryBackup(jobs.find((job) => job.id === element.dataset.retryBackup), resource)));
    document.querySelectorAll("[data-open-restored]").forEach((element) => element.addEventListener("click", () => openRestoredEnvironment(element.dataset.openRestored)));
  }
  async function createBackup(resource) {
    const key = `backup:${resource.id}`;
    if (state.backupSubmitting.has(key)) return;
    state.backupSubmitting.add(key); const action = $("#create-backup"); if (action) action.disabled = true;
    try { await api("/backups", { method: "POST", body: { resourceId: resource.id } }); toast("バックアップを開始しました"); await refresh(); }
    catch (error) { toast(error.message); }
    finally { state.backupSubmitting.delete(key); if (action) action.disabled = false; }
  }
  function restoreSlug(value) { return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "restore"; }
  function defaultRestoreName(resource) {
    const taken = new Set((state.data?.environments || []).filter((environment) => environment.projectId === state.projectId).map((environment) => String(environment.name).toLowerCase()));
    const stamp = new Date().toISOString().replace(/\D/g, "").slice(4, 14);
    const base = `${restoreSlug(resource.name)}-restore-${stamp}`.slice(0, 63).replace(/-+$/g, "") || "restore";
    let candidate = base, suffix = 2;
    while (taken.has(candidate)) { const ending = `-${suffix}`; candidate = `${base.slice(0, 63 - ending.length).replace(/-+$/g, "") || "restore"}${ending}`; suffix += 1; }
    return candidate;
  }
  function openRestoreModal(job, resource) {
    if (!job) return;
    modal(`<p class="kicker">RESTORE TO ISOLATED ENVIRONMENT</p><h2>${esc(resource.name)} を別環境へ復元</h2><p>新しい環境と新しいPostgreSQLだけを作成します。現在の環境、DB、Binding、データは変更しません。</p><form id="restore-form"><label>新しい環境名<input name="environmentName" value="${esc(defaultRestoreName(resource))}" pattern="[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?" maxlength="63" required></label><p class="webhook-note">このバックアップが取得された時点の内容を復元します。作成先は既存の環境名にできず、復元後に自動で環境を切り替えることもありません。</p><button class="button primary">新しい環境へ復元</button></form>`);
    $("#restore-form").onsubmit = async (event) => { event.preventDefault(); const form = event.currentTarget, values = new FormData(form), name = String(values.get("environmentName") || "").trim(), key = `restore:${job.id}`; if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) return toast("環境名は小文字の英数字とハイフンで、先頭と末尾を英数字にしてください"); if ((state.data?.environments || []).some((environment) => environment.projectId === state.projectId && String(environment.name).toLowerCase() === name.toLowerCase())) return toast("その環境名はすでに使われています"); if (state.backupSubmitting.has(key)) return; state.backupSubmitting.add(key); const submit = form.querySelector("button[type=submit], button:not([type])"); if (submit) submit.disabled = true; try { await api(`/backups/${job.id}/restore`, { method: "POST", body: { environmentName: name } }); closeModal(); toast("別環境への復元を開始しました"); await refresh(); } catch (error) { toast(error.message); } finally { state.backupSubmitting.delete(key); if (submit) submit.disabled = false; } };
  }
  function retryBackup(job, resource) {
    if (!job) return;
    if (job.kind === "restore") return openRestoreModal({ ...job, id: job.backupId || job.id, kind: "backup", status: "succeeded" }, resource);
    createBackup(resource);
  }
  function openRestoredEnvironment(id) {
    if (!id || !state.data?.environments?.some((environment) => environment.id === id)) return toast("復元先の環境を確認中です");
    state.environmentId = id; state.selected = null; state.connectFrom = null; render();
  }
  function alertDetail(detail) { return /pre[- ]?deploy.*(?:complete|safe)/i.test(String(detail || "")) ? "デプロイの切替前に停止しました。Pre-deploy command の設定を確認してください。" : String(detail || "詳細を確認してください"); }
  function backupFailureResolved(job, jobs) {
    const failedAt = Number(job.completedAt || job.createdAt || 0);
    if (job.kind === "backup") return jobs.some((candidate) => candidate.kind === "backup" && candidate.resourceId === job.resourceId && candidate.status === "succeeded" && Number(candidate.completedAt || candidate.createdAt || 0) > failedAt);
    return jobs.some((candidate) => candidate.kind === "restore" && candidate.backupId === job.backupId && candidate.status === "succeeded" && Number(candidate.completedAt || candidate.createdAt || 0) > failedAt);
  }
  function dedupeAlerts(alerts) {
    const grouped = new Map();
    for (const alert of alerts) { const key = `${alert.targetId || alert.kind}:${alert.detail}`; const prior = grouped.get(key); if (prior) prior.count += 1; else grouped.set(key, { ...alert, count: 1 }); }
    return [...grouped.values()].map((alert) => ({ ...alert, title: alert.count > 1 ? `${alert.title}（同じ問題 ${alert.count}件）` : alert.title }));
  }
  function currentAlerts() {
    const failure = (kind, item, detail, targetId) => ({ key: `${kind}:${item.id || item.name}`, kind, title: `${item.name || "操作"} が失敗しました`, detail: alertDetail(detail), targetId });
    const serviceAlerts = environmentServices().filter((item) => item.state === "failed" || item.lastError).map((item) => failure("service", item, item.lastError, item.id));
    const resourceAlerts = environmentResources().filter((item) => item.state === "failed" || item.lastError).map((item) => failure("resource", item, item.lastError, item.id));
    const changeAlerts = (state.data?.changes || []).filter((item) => item.environmentId === state.environmentId && item.status === "partially_failed").map((item) => { const failed = item.items?.find((entry) => entry.error); const target = [...environmentServices(), ...environmentResources()].find((candidate) => candidate.name === failed?.name); return { key: `change:${item.id}`, kind: "change", title: "変更の適用に失敗しました", detail: alertDetail(failed?.error || "再試行または内容の確認が必要です"), targetId: target?.id }; });
    const jobs = environmentBackups();
    const backupAlerts = jobs.filter((item) => item.status === "failed" && !backupFailureResolved(item, jobs)).map((item) => ({ key: `backup:${item.id}`, kind: "backup", title: `${item.kind === "restore" ? "復元" : "バックアップ"}に失敗しました`, detail: alertDetail(item.error), targetId: item.targetEnvironmentId === state.environmentId && item.targetResourceId ? item.targetResourceId : item.resourceId }));
    return dedupeAlerts([...serviceAlerts, ...resourceAlerts, ...changeAlerts, ...backupAlerts]);
  }
  function currentSystemAlerts() {
    const environmentKey = state.environmentId || "none";
    if (state.syncError) return [{ key: `sync:${environmentKey}`, kind: "system", title: "Controlとの接続を確認しています", detail: state.syncError }];
    if (state.data && state.data.agentOnline === false) return [{ key: `agent:${environmentKey}`, kind: "system", title: "Agentがオフラインです", detail: "新しいデプロイと操作が保留されることがあります" }];
    return [];
  }
  function closeAlerts(restoreFocus = false) {
    state.alertsOpen = false;
    renderAlerts();
    if (restoreFocus && state.alertsTrigger?.isConnected) state.alertsTrigger.focus();
  }
  function renderAlerts() {
    const alerts = [...currentSystemAlerts(), ...currentAlerts()], buttons = [$("#alerts-button"), $("#mobile-alerts-button")].filter(Boolean), badges = [$("#alerts-count"), $("#mobile-alerts-count")].filter(Boolean), popover = $("#alerts-popover");
    badges.forEach((badge) => { badge.hidden = alerts.length === 0; badge.textContent = String(alerts.length); }); buttons.forEach((button) => { const label = alerts.length ? `通知、要確認 ${alerts.length} 件` : "通知、要確認はありません"; button.classList.toggle("has-alerts", alerts.length > 0); button.setAttribute("aria-expanded", String(state.alertsOpen)); button.setAttribute("aria-label", label); button.setAttribute("title", label); }); popover.hidden = !state.alertsOpen;
    if (!state.alertsOpen) return;
    const alertRow = (alert) => {
      const target = alert.targetId && [...environmentServices(), ...environmentResources()].some((item) => item.id === alert.targetId);
      const body = `<strong>${esc(alert.title)}</strong><small>${esc(alert.detail)}</small>`;
      return target ? `<button class="alert-row" data-alert-target="${esc(alert.targetId)}">${body}</button>` : `<div class="alert-row alert-static" role="note">${body}</div>`;
    };
    popover.innerHTML = `<header><strong>通知</strong><span>${alerts.length ? `${alerts.length}件の要確認` : "問題はありません"}</span></header>${alerts.length ? alerts.map(alertRow).join("") : "<p class=\"empty-small\">失敗した操作はありません。復旧すると自動的にこの一覧から消えます。</p>"}`;
    popover.querySelectorAll("[data-alert-target]").forEach((element) => element.addEventListener("click", () => { const target = [...environmentServices(), ...environmentResources()].find((item) => item.id === element.dataset.alertTarget); if (target) { state.selected = target; state.alertsOpen = false; render(); } }));
  }
  function currentNotice() {
    const system = currentSystemAlerts()[0];
    if (system) return { key: `system:${state.environmentId || "none"}:${system.key}:${system.detail}`, title: system.title, detail: "詳細を見る" };
    const alert = currentAlerts()[0];
    return alert ? { key: `alert:${state.environmentId || "none"}:${alert.key}:${alert.detail}`, title: alert.title, detail: "詳細を見る" } : null;
  }
  function renderNotice() {
    const notice = currentNotice(), area = $("#dashboard-notice");
    if (!area) return;
    if (!notice) { state.noticeWasClear = true; state.noticeDismissedKey = null; area.hidden = true; $("#dashboard-view")?.classList.remove("has-notice"); return; }
    if (state.noticeWasClear) { state.noticeDismissedKey = null; state.noticeWasClear = false; }
    const visible = state.noticeDismissedKey !== notice.key;
    area.hidden = !visible;
    $("#dashboard-view")?.classList.toggle("has-notice", visible);
    if (!visible) return;
    $("#dashboard-notice-title").textContent = notice.title;
    $("#dashboard-notice-detail").textContent = notice.detail;
  }
  function openAlertsFromNotice() {
    state.alertsTrigger = $("#dashboard-notice-open");
    state.alertsOpen = true;
    renderAlerts();
    $("#alerts-popover")?.focus?.();
  }
  function activityRecords() {
    const stateName = (value) => ({ running: "稼働中", stopped: "停止中", failed: "失敗", pending: "デプロイ中", ready: "準備完了", succeeded: "完了", queued: "待機中", cancelled: "中止" })[String(value || "").toLowerCase()] || "状態を確認中";
    const resultTone = (value, current = false) => {
      const stateName = String(value || "").toLowerCase();
      if (["failed", "error", "partially_failed"].includes(stateName)) return "failure";
      if (stateName === "running") return current ? "success" : "progress";
      if (["queued", "pending", "validated", "approved", "awaiting_approval"].includes(stateName)) return "progress";
      if (["succeeded", "applied", "ready", "active"].includes(stateName)) return "success";
      return "neutral";
    };
    const serviceFor = (id) => [...environmentServices(), ...environmentResources()].find((item) => item.id === id);
    const events = (state.data?.activityEvents || []).filter((event) => event.environmentId === state.environmentId).map((event) => {
      const service = serviceFor(event.serviceId);
      const failed = event.state === "failed";
      const operation = ({ reconcile: "構成の同期", restart: "再起動", rollback: "ロールバック" })[event.kind] || "操作";
      const result = ({ succeeded: "完了", running: "進行中", queued: "待機中", cancelled: "中止", failed: "失敗" })[event.state] || stateName(event.state || event.desired);
      return { id: `event:${event.id}`, kind: failed ? "failure" : "deployment", result: resultTone(event.state), serviceId: event.serviceId, tone: service?.type || service?.kind, name: service?.name || "サービス", title: `${operation}が${result}`, detail: failed ? "詳細はサービスのログを確認してください。" : `目標状態: ${stateName(event.desired)}`, at: Number(event.updatedAt || event.createdAt || 0) };
    });
    const eventServices = new Set(events.map((event) => event.serviceId));
    const current = environmentServices().filter((service) => !eventServices.has(service.id)).map((service) => ({ id: `current:${service.id}`, kind: service.state === "failed" || service.lastError ? "failure" : "deployment", result: service.lastError ? "failure" : resultTone(service.state || service.desired, true), serviceId: service.id, tone: service.kind, name: service.name, title: stateName(service.state || service.desired), detail: service.lastError || service.domains?.[0] || `${service.kind === "bot" ? "Worker" : "Web service"} の現在の状態`, at: 0 }));
    const changes = (state.data?.changes || []).filter((change) => change.environmentId === state.environmentId).map((change) => ({ id: `change:${change.id}`, kind: change.status === "partially_failed" ? "failure" : "change", result: resultTone(change.status), name: "変更", title: change.status === "partially_failed" ? "変更の適用に失敗しました" : ({ applied: "変更を適用しました", approved: "変更を承認しました", awaiting_approval: "変更の承認待ち", validated: "変更を検証しました", discarded: "変更を破棄しました", rejected: "変更を却下しました" })[change.status] || "構成を変更しました", detail: (change.items || []).map((item) => `${item.action} ${item.name}`).join(" · ") || "構成変更", at: Number(change.updatedAt || change.createdAt || 0) }));
    const backups = environmentBackups().map((job) => ({ id: `backup:${job.id}`, kind: job.status === "failed" ? "failure" : "change", result: resultTone(job.status), serviceId: job.resourceId, name: job.kind === "restore" ? "復元" : "バックアップ", title: `${job.kind === "restore" ? "復元" : "バックアップ"}: ${backupStatus(job)}`, detail: job.error || job.targetEnvironmentName || "PostgreSQLリソース", at: Number(job.completedAt || job.createdAt || 0) }));
    return [...events, ...changes, ...backups, ...current].sort((left, right) => right.at - left.at || left.id.localeCompare(right.id));
  }
  function renderActivity() {
    const panel = $("#activity-panel"); if (!panel) return;
    if (!state.activityInitialized) { state.activityOpen = !window.matchMedia?.("(max-width: 900px)").matches; state.activityInitialized = true; }
    panel.hidden = !state.activityOpen; $("#activity-reopen").hidden = state.activityOpen;
    document.body.classList.toggle("has-activity-panel", state.activityOpen);
    const services = environmentServices(); const serviceFilter = $("#activity-service");
    const existing = state.activityService; serviceFilter.replaceChildren(new Option("すべてのサービス", "all"));
    services.forEach((service) => serviceFilter.add(new Option(service.name, service.id)));
    if (services.some((service) => service.id === existing)) serviceFilter.value = existing; else state.activityService = "all";
    const records = activityRecords().filter((record) => (state.activityKind === "all" || record.kind === state.activityKind) && (state.activityService === "all" || record.serviceId === state.activityService));
    const list = $("#activity-list"), detail = $("#activity-detail");
    const mark = (record) => {
      const result = record.result || "neutral";
      const icon = result === "failure" ? '<circle cx="10" cy="10" r="6.7"/><path d="M10 6.5v4M10 13.3v.1"/>' : result === "success" ? '<circle cx="10" cy="10" r="6.7"/><path d="m6.9 10.2 2.1 2.1 4.2-4.5"/>' : result === "progress" ? '<circle cx="10" cy="10" r="6.7"/><path d="M10 6v4l2.8 1.8"/>' : record.kind === "change" ? '<path d="M5 5h10v10H5zM7.5 10h5M10 7.5v5"/>' : '<circle cx="10" cy="10" r="6.7"/><path d="M10 6.2v3.9l2.5 1.6"/>';
      return `<span class="activity-mark result-${esc(result)}" data-service-kind="${esc(record.tone || "")}" aria-hidden="true"><svg viewBox="0 0 20 20">${icon}</svg></span>`;
    };
    list.innerHTML = records.length ? records.map((record) => `<button class="activity-row ${esc(record.kind)} result-${esc(record.result || "neutral")}${state.activitySelected === record.id ? " selected" : ""}" data-activity-id="${esc(record.id)}">${mark(record)}<span><strong>${esc(record.name)}</strong><b>${esc(record.title)}</b>${record.at ? `<small title="${esc(timestamp(record.at))}">${esc(relativeTime(record.at))}</small>` : ""}</span></button>`).join("") : `<p class="activity-empty">この条件の実行・変更・失敗履歴はありません。</p>`;
    const selected = records.find((record) => record.id === state.activitySelected);
    detail.hidden = !selected; detail.innerHTML = selected ? `<strong>${esc(selected.title)}</strong><p>${esc(selected.detail)}</p>${selected.at ? `<small>${esc(timestamp(selected.at))}</small>` : ""}` : "";
    list.querySelectorAll("[data-activity-id]").forEach((element) => element.addEventListener("click", () => { state.activitySelected = element.dataset.activityId; const record = records.find((entry) => entry.id === state.activitySelected); if (record?.serviceId) state.selected = [...environmentServices(), ...environmentResources()].find((item) => item.id === record.serviceId) || state.selected; render(); }));
  }
  function renderChanges() {
    const list = $("#changes-list"); list.replaceChildren(); const changes = (state.data.changes || []).filter((item) => item.environmentId === state.environmentId && !["applied", "discarded", "rejected"].includes(item.status));
    const drafts = environmentServices().filter((service) => state.draft[service.id]);
    $("#change-count").textContent = changes.length + drafts.length;
    $("#changes-drawer").hidden = !(changes.length || drafts.length);
    if (drafts.length) { const row = document.createElement("article"); row.className = "change-row draft-row"; row.innerHTML = `<div><strong>${drafts.length}件の接続変更</strong><small>未保存の下書き</small></div><div class="change-actions"></div>`; row.querySelector(".change-actions").append(button("確認して保存", "tiny primary", stageDraft)); row.querySelector(".change-actions").append(button("破棄", "tiny quiet", () => { state.draft = {}; render(); })); list.append(row); }
    if (!changes.length && !drafts.length) { list.innerHTML = "<p class=\"empty-small\">未適用の変更はありません。接続を追加すると、ここでまとめて確認できます。</p>"; return; }
    changes.slice(0, 4).forEach((change) => { const row = document.createElement("article"); row.className = "change-row"; const parts = (change.items || []).map((item) => `${item.action} ${item.name}`).join(" · ") || "構成を変更"; const detail = (change.items || []).map((item) => [item.fields?.join("・"), item.error].filter(Boolean).join(" · ")).filter(Boolean).join(" / "); row.innerHTML = `<div><strong>${esc(parts)}</strong><small>${esc(change.status)}${detail ? ` · ${esc(detail)}` : ""}</small></div><div class="change-actions"></div>`; const actions = row.querySelector(".change-actions"); if (change.status === "awaiting_approval" || change.status === "validated") actions.append(button("承認", "tiny primary", () => changeAction(change, "approve"))); if (change.status === "awaiting_approval") actions.append(button("却下", "tiny", () => changeAction(change, "reject"))); if (["approved", "validated"].includes(change.status)) actions.append(button("適用", "tiny", () => changeAction(change, "apply"))); if (change.status === "partially_failed") actions.append(button("再試行", "tiny", () => changeAction(change, "retry"))); if (["awaiting_approval", "validated", "approved", "partially_failed"].includes(change.status)) actions.append(button("破棄", "tiny quiet", () => changeAction(change, "discard"))); list.append(row); });
  }
  function renderGit() {
    const target = $("#git-summary"), service = state.selected && byId(environmentServices(), state.selected.id); const connections = state.data.gitConnections || []; const connectionItem = service && connections.find((item) => item.serviceId === service.id);
    if (!service?.git) { target.textContent = "Gitリポジトリのサービスを選ぶと、pushで自動デプロイできます。"; return; }
    target.innerHTML = connectionItem ? `<strong>${esc(connectionItem.repository)}</strong><span>${connectionItem.branch} へのpush ${connectionItem.autoDeploy ? "で本番へ自動反映" : "は承認待ち"}</span><small>${esc(connectionItem.lastStatus || "Webhook待機中")}</small>` : "このサービスはGitHub連携されていません。";
  }
  function validateGitWatchPaths(value) {
    if (typeof value !== "string") return { error: "監視パスを確認してください" };
    if (!value) return { paths: [] };
    const paths = value.split("\n").map((item) => item.endsWith("\r") ? item.slice(0, -1) : item);
    if (paths.length > 32) return { error: "監視パスは32個までです" };
    const unique = new Set();
    for (const path of paths) {
      const segments = path.split("/");
      if (![...path].length || [...path].length > 256 || path !== path.trim() || path.startsWith("/") || path.endsWith("/") || path.includes("//") || /[\u0000-\u001f\u007f-\u009f\\,*?\[\]{}]/.test(path) || segments.some((part) => !part || part === "." || part === ".."))
        return { error: "相対パスを1行ずつ入力してください。空行、末尾の/、..、globは使えません" };
      if (unique.has(path)) return { error: "同じ監視パスが重複しています" };
      unique.add(path);
    }
    return { paths };
  }
  function gitWatchDraft(connection) {
    return state.gitWatchDrafts[connection.id] || { value: (connection.watchPaths || []).join("\n"), error: "", saving: false };
  }
  function renderGitWatchControls(tab, service) {
    if (!tab || !service.git) return;
    const connection = (state.data?.gitConnections || []).find((item) => item.serviceId === service.id);
    const section = document.createElement("section"); section.className = "git-watch-settings"; section.dataset.testid = "git-watch-settings";
    const heading = document.createElement("div"); heading.className = "git-watch-heading";
    const copy = document.createElement("div"); const label = document.createElement("p"); label.className = "kicker"; label.textContent = "GIT DEPLOY"; const title = document.createElement("h3"); title.textContent = "監視パス"; copy.append(label, title); heading.append(copy); section.append(heading);
    if (!connection) {
      const note = document.createElement("p"); note.className = "git-watch-note"; note.textContent = "GitHub連携を保存すると、monorepoでもサービスごとに監視するパスを選べます。"; section.append(note); tab.append(section); return;
    }
    const draft = gitWatchDraft(connection), paths = connection.watchPaths || [];
    const summary = document.createElement("p"); summary.className = "git-watch-summary"; summary.textContent = paths.length ? `${paths.length}個のパスの変更でpushデプロイします` : "すべての変更でpushデプロイします"; section.append(summary);
    const form = document.createElement("form"); form.className = "git-watch-form"; form.noValidate = true;
    const field = document.createElement("label"); field.textContent = "監視するリポジトリ内パス";
    const textarea = document.createElement("textarea"); textarea.name = "watchPaths"; textarea.dataset.testid = "git-watch-input"; textarea.rows = Math.min(7, Math.max(3, (draft.value.split("\n").length || 1))); textarea.placeholder = "apps/web\npackages/shared\npackage-lock.json"; textarea.value = draft.value; textarea.autocomplete = "off"; textarea.spellcheck = false; field.append(textarea); form.append(field);
    const note = document.createElement("p"); note.className = "git-watch-note"; note.textContent = "1行に1つ。完全一致またはその配下の変更だけを対象にします。PR Previewには適用されません。"; form.append(note);
    const error = document.createElement("output"); error.className = "git-watch-error"; error.dataset.testid = "git-watch-error"; error.textContent = draft.error || ""; form.append(error);
    const actions = document.createElement("div"); actions.className = "git-watch-actions";
    const save = document.createElement("button"); save.type = "submit"; save.className = "tiny primary"; save.dataset.testid = "git-watch-save"; save.textContent = draft.saving ? "保存中…" : "保存"; save.disabled = draft.saving;
    const all = document.createElement("button"); all.type = "button"; all.className = "tiny"; all.dataset.testid = "git-watch-all"; all.textContent = "すべての変更に戻す"; all.disabled = draft.saving || (!draft.value && !paths.length); actions.append(save, all); form.append(actions); section.append(form); tab.append(section);
    textarea.addEventListener("input", () => { const next = { ...gitWatchDraft(connection), value: textarea.value, error: "" }; state.gitWatchDrafts[connection.id] = next; error.textContent = ""; all.disabled = !textarea.value && !paths.length; });
    const savePaths = async (value) => {
      const parsed = validateGitWatchPaths(value);
      if (parsed.error) { state.gitWatchDrafts[connection.id] = { ...gitWatchDraft(connection), value, error: parsed.error }; error.textContent = parsed.error; return; }
      state.gitWatchDrafts[connection.id] = { value, error: "", saving: true }; save.disabled = true; all.disabled = true; save.textContent = "保存中…";
      try {
        const updated = await api(`/git/connections/${encodeURIComponent(connection.id)}/watch-paths`, { method: "POST", body: { watchPaths: parsed.paths } });
        state.data.gitConnections = (state.data.gitConnections || []).map((item) => item.id === updated.id ? updated : item);
        delete state.gitWatchDrafts[connection.id];
        renderInspector();
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : "監視パスを保存できませんでした";
        state.gitWatchDrafts[connection.id] = { value, error: message, saving: false }; error.textContent = message; save.disabled = false; all.disabled = !value && !paths.length; save.textContent = "保存";
      }
    };
    form.addEventListener("submit", (event) => { event.preventDefault(); void savePaths(textarea.value); });
    all.addEventListener("click", () => void savePaths(""));
  }
  function button(label, classes, handler) { const item = document.createElement("button"); item.type = "button"; item.className = classes; item.textContent = label; item.onclick = handler; return item; }

  async function stageChange(payload, normal) {
    const environment = selectedEnvironment();
    if (!environment || isProtected(environment)) { const result = await api("/changes", { method: "POST", body: payload }); toast("変更をステージしました。確認してから適用できます。"); await refresh(); return result; }
    return normal();
  }
  async function openConnectModal(service, target) {
    state.connectFrom = null;
    if (!target.type && (target.kind !== "web" || !isPrivateDnsName(target.name))) { toast("Private URLは小文字のDNS名を持つWebサービスにだけ渡せます"); renderCanvas(); return; }
    const resource = Boolean(target.type); const aliases = resource ? effectiveBindings(service) : effectiveLinks(service); const serviceAlias = `${target.name.replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "").toUpperCase()}_URL`; const preferred = resource ? (target.type === "postgresql" ? "DATABASE_URL" : "REDIS_URL") : serviceAlias;
    const reciprocal = !resource && service.kind === "web" && target.kind === "web";
    modal(`<p class="kicker">OPTIONAL BINDING</p><h2>${esc(service.name)} に接続先を渡す</h2><p>${resource ? "アプリが読む環境変数名を決めます。接続URLとパスワードは画面やGitには保存されません。" : `サービスはすでに同じプライベートネットワークにいます。これは <code>http://${esc(target.name)}.knotplane.internal:${esc(target.port || 3000)}</code> を環境変数として渡す操作です。`}</p><form id="connect-form"><label>環境変数名<input name="alias" list="binding-aliases" value="${esc(Object.keys(aliases).find((alias) => aliases[alias] === (resource ? target.id : target.name)) || preferred)}" pattern="[A-Z][A-Z0-9_]{0,62}" required><datalist id="binding-aliases"><option value="${esc(preferred)}"></option>${resource ? `<option value="DATABASE_URL"></option><option value="REDIS_URL"></option>` : `<option value="${esc(serviceAlias)}"></option>`}</datalist></label>${reciprocal ? `<label class="check"><input name="reciprocal" type="checkbox"> 双方にBindingを追加 <span>両方のアプリにURLを渡します</span></label>` : ""}<button class="button primary">下書きに追加</button></form>`);
    $("#connect-form").onsubmit = (event) => { event.preventDefault(); const values = new FormData(event.currentTarget); const alias = String(values.get("alias")); const targetValue = resource ? target.id : target.name; if (aliases[alias] && aliases[alias] !== targetValue) return toast(`${alias} は別の接続に使われています`); const draft = draftFor(service); if (resource) draft.bindings[alias] = target.id; else { draft.links[alias] = target.name; if (values.get("reciprocal") === "on") { const reverse = draftFor(target); const reverseAlias = `${service.name.replace(/[^a-z0-9]+/g, "_").toUpperCase()}_URL`; if (reverse.links[reverseAlias] && reverse.links[reverseAlias] !== service.name) return toast(`${reverseAlias} は別の接続に使われています`); reverse.links[reverseAlias] = service.name; state.draft[target.id] = reverse; } } state.draft[service.id] = draft; closeModal(); state.selected = service; toast("Bindingを下書きに追加しました"); render(); };
  }
  async function planRpc(service, patch, message) {
    const change = await api(`/services/${service.id}/rpc/plan`, { method: "POST", body: patch });
    const staged = change.change || change;
    if (!staged?.id || !staged?.specHash) throw new Error("RPC変更を作成できませんでした");
    if (!isProtected(selectedEnvironment())) await api(`/changes/${staged.id}/apply`, { method: "POST", body: { specHash: staged.specHash } });
    toast(isProtected(selectedEnvironment()) ? `${message}をステージしました。変更を確認してください。` : `${message}を適用しました`);
    closeModal();
    await refresh();
  }
  function openRpcProviderModal(service, editingVersion, editingName) {
    if (!rpcCapable(service)) return toast("WebまたはBotサービスだけがRPCを公開できます");
    const versions = rpcVersions(service);
    const initialVersion = editingVersion || versions[0]?.[0] || "v1";
    const editingMethod = editingName ? service.rpc?.versions?.[initialVersion]?.[editingName] : null;
    const initialInput = editingMethod?.input?.[0];
    const inputDetail = editingMethod?.input?.some((schema) => schema && typeof schema === "object") || (editingMethod?.input?.length || 0) > 1 ? JSON.stringify(editingMethod.input) : "";
    const outputDetail = editingMethod?.output && typeof editingMethod.output === "object" ? JSON.stringify(editingMethod.output) : "";
    const suggestedPort = service.rpc?.port || (service.kind === "web" && Number(service.port) < 65_535 ? Number(service.port) + 1 : 3001);
    modal(`<p class="kicker">RPC PROVIDER</p><h2>${esc(service.name)} の公開メソッド</h2><p>同じ環境のサービスに、呼び出しを許可するメソッドを設定します。Private URL と通常の Binding は変わりません。</p><form id="rpc-provider-form"><label>待受ポート<input name="port" type="number" min="1024" max="65535" value="${esc(suggestedPort)}" required></label><label>契約バージョン<input name="version" value="${esc(initialVersion)}" required pattern="v[1-9][0-9]{0,5}"></label><fieldset><legend>メソッドの設定</legend><label>メソッド名<input name="method" value="${esc(editingName || "")}" placeholder="getGuild" pattern="[a-z][A-Za-z0-9_]{0,62}"></label><div class="limit-grid"><label>入力の型<select name="inputSchema"><option value="none" ${!editingMethod?.input?.length ? "selected" : ""}>なし</option>${Object.entries(rpcSchemaChoices).map(([value, label]) => `<option value="${esc(value)}" ${editingMethod?.input?.length && schemaChoice(initialInput) === value ? "selected" : ""}>${esc(label)}</option>`).join("")}</select></label><label>戻り値の型<select name="outputSchema">${Object.entries(rpcSchemaChoices).map(([value, label]) => `<option value="${esc(value)}" ${schemaChoice(editingMethod?.output || "string") === value ? "selected" : ""}>${esc(label)}</option>`).join("")}</select></label></div><label>入力スキーマの詳細 <span>複数引数・object・array・nullableはJSON配列で指定。既存の複雑なschemaはここに保持されます。</span><textarea name="inputSchemaDetail" rows="3" placeholder='[{"object":{"guildId":"string"}}]'>${esc(inputDetail)}</textarea></label><label>戻り値スキーマの詳細 <span>object・array・nullableをJSONで指定できます。</span><textarea name="outputSchemaDetail" rows="3" placeholder='{"nullable":{"object":{"name":"string"}}}'>${esc(outputDetail)}</textarea></label><div class="limit-grid"><label>タイムアウト (ms)<input name="timeoutMs" type="number" min="10" max="30000" value="${esc(editingMethod?.timeoutMs || 5000)}"></label><label>同時実行数<input name="maxConcurrent" type="number" min="1" max="100" value="${esc(editingMethod?.maxConcurrent || 8)}"></label></div><label class="check"><input name="mutation" type="checkbox" ${editingMethod?.mutation ? "checked" : ""}> 更新を行うメソッド <span>Idempotency key を必須にします</span></label><label class="check"><input name="idempotency" type="checkbox" ${editingMethod?.idempotency === "required" ? "checked" : ""}> Idempotency key を必須にする</label><fieldset><legend>対応する呼び出し</legend><label class="check"><input name="routing" type="checkbox" value="shard" ${editingMethod?.routing?.includes("shard") ? "checked" : ""}> shard</label><label class="check"><input name="routing" type="checkbox" value="route" ${editingMethod?.routing?.includes("route") ? "checked" : ""}> route</label><label class="check"><input name="routing" type="checkbox" value="broadcast" ${editingMethod?.routing?.includes("broadcast") ? "checked" : ""}> broadcast</label></fieldset></fieldset><button class="button primary">下書きに追加</button></form>${versions.length ? `<h3 class="rpc-modal-heading">公開中のメソッド</h3><div class="rpc-contract-list">${versions.map(([version, methods]) => Object.entries(methods).map(([name, method]) => `<div class="rpc-method-row"><div><strong>${esc(version)} · ${esc(name)}</strong><small>${esc(method.mutation ? "更新系" : "読み取り")} · timeout ${esc(method.timeoutMs || 5000)}ms</small></div><div class="rpc-method-actions"><button type="button" class="tiny" data-rpc-method-edit="${esc(version)}:${esc(name)}">編集</button><button type="button" class="tiny" data-rpc-method-remove="${esc(version)}:${esc(name)}">削除</button></div></div>`).join("")).join("")}</div>` : ""}`);
    const form = $("#rpc-provider-form");
    form.onsubmit = async (event) => { event.preventDefault(); const values = new FormData(form); const version = String(values.get("version")); const name = String(values.get("method") || "").trim(); try {
      const rpc = { ...(service.rpc || {}), port: Number(values.get("port")), versions: { ...(service.rpc?.versions || {}) } };
      const methods = { ...(rpc.versions[version] || {}) };
      if (!Object.keys(methods).length && !name) throw new Error("新しい契約にはメソッド名が必要です");
      if (name) {
        const mutation = values.get("mutation") === "on", idempotency = values.get("idempotency") === "on";
        if (mutation && !idempotency) throw new Error("更新系メソッドにはIdempotency keyを必須にしてください");
        const routing = values.getAll("routing").map(String);
        if (mutation && routing.includes("broadcast")) throw new Error("更新系メソッドではbroadcastを選べません");
        const parseSchemaDetail = (raw, label, fallback, array) => {
          if (!String(raw || "").trim()) return fallback;
          let parsed;
          try { parsed = JSON.parse(String(raw)); } catch { throw new Error(`${label}はJSON形式で入力してください`); }
          if (array && !Array.isArray(parsed)) throw new Error(`${label}はschemaの配列で入力してください`);
          return parsed;
        };
        const input = parseSchemaDetail(values.get("inputSchemaDetail"), "入力schemaの詳細", values.get("inputSchema") === "none" ? [] : [schemaFromChoice(String(values.get("inputSchema")))], true);
        const output = parseSchemaDetail(values.get("outputSchemaDetail"), "戻り値schemaの詳細", schemaFromChoice(String(values.get("outputSchema"))), false);
        methods[name] = { input, output, timeoutMs: Number(values.get("timeoutMs")), maxConcurrent: Number(values.get("maxConcurrent")), ...(mutation ? { mutation: true } : {}), ...(idempotency ? { idempotency: "required" } : {}), ...(routing.length ? { routing } : {}) };
      }
      rpc.versions[version] = methods;
      await planRpc(service, { rpc }, "RPC契約の変更");
    } catch (error) { toast(error.message); } };
    $("#modal-content").querySelectorAll("[data-rpc-method-edit]").forEach((button) => button.onclick = () => { const [version, method] = String(button.dataset.rpcMethodEdit).split(":"); openRpcProviderModal(service, version, method); });
    $("#modal-content").querySelectorAll("[data-rpc-method-remove]").forEach((button) => button.onclick = async () => { const [version, method] = String(button.dataset.rpcMethodRemove).split(":"); const rpc = { ...(service.rpc || {}), versions: { ...(service.rpc?.versions || {}) } }; const methods = { ...(rpc.versions[version] || {}) }; delete methods[method]; if (Object.keys(methods).length) rpc.versions[version] = methods; else delete rpc.versions[version]; try { await planRpc(service, { rpc: Object.keys(rpc.versions).length ? rpc : null }, "RPCメソッドの削除"); } catch (error) { toast(error.message); } });
  }
  function openRpcBindingModal(caller, requestedTarget, requestedAlias) {
    const candidates = environmentServices().filter((service) => service.id !== caller.id && rpcCapable(service) && rpcVersions(service).length);
    const existing = requestedAlias ? effectiveRpcBindings(caller)[requestedAlias] : null;
    if (!candidates.length) return toast("同じ環境でRPC契約を公開しているWebまたはBotサービスがありません");
    const target = requestedTarget && candidates.some((item) => item.id === requestedTarget.id) ? requestedTarget : candidates.find((item) => item.name === existing?.service) || candidates[0];
    const options = candidates.flatMap((service) => rpcVersions(service).map(([version]) => ({ service, version })));
    const selected = options.find((item) => item.service.name === existing?.service && item.version === existing?.version) || options.find((item) => item.service.id === target.id) || options[0];
    const choice = (item) => `${item.service.id}:${item.version}`;
    modal(`<p class="kicker">RPC CLIENT BINDING</p><h2>${esc(caller.name)} の呼び出し先</h2><p>同じ環境で公開済みのメソッドだけを追加できます。IP、URL、資格情報の入力は不要です。</p><form id="rpc-binding-form"><label>呼び出し先<select name="target">${options.map((item) => `<option value="${esc(choice(item))}" ${choice(item) === choice(selected) ? "selected" : ""}>${esc(item.service.name)} / ${esc(item.version)}</option>`).join("")}</select></label><label>Binding 名 (Alias)<input name="alias" value="${esc(requestedAlias || `${selected.service.name.replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "").toUpperCase()}_RPC`)}" required pattern="[A-Z][A-Z0-9_]{0,62}"></label><fieldset><legend>許可する公開メソッド</legend><div id="rpc-method-options"></div></fieldset><button class="button primary">下書きに追加</button></form>`);
    const form = $("#rpc-binding-form"), methodBox = $("#rpc-method-options");
    const selectedTarget = () => { const [id, version] = String(form.elements.target.value).split(":"); return { service: candidates.find((item) => item.id === id), version }; };
    const renderMethods = () => { const selection = selectedTarget(); const prior = existing?.service === selection.service?.name && existing?.version === selection.version ? new Set(existing.methods || []) : new Set(); methodBox.innerHTML = rpcMethods(selection.service, selection.version).map(([name, method]) => `<label class="check"><input type="checkbox" name="method" value="${esc(name)}" ${prior.has(name) ? "checked" : ""}> ${esc(name)} <span>${esc(method.mutation ? "更新系 · key 必須" : "読み取り")}</span></label>`).join("") || "このバージョンには利用できるメソッドがありません。"; };
    form.elements.target.onchange = renderMethods; renderMethods();
    form.onsubmit = async (event) => { event.preventDefault(); try { const selection = selectedTarget(), alias = String(form.elements.alias.value).trim(), methods = [...form.querySelectorAll('input[name="method"]:checked')].map((input) => input.value); if (!selection.service || !methods.length) throw new Error("少なくとも1つの公開メソッドを選んでください"); const next = { ...effectiveRpcBindings(caller) }; if ((effectiveBindings(caller)[alias] || effectiveLinks(caller)[alias] || (next[alias] && alias !== requestedAlias))) throw new Error(`${alias} は既存のBindingに使われています`); if (requestedAlias && requestedAlias !== alias) delete next[requestedAlias]; next[alias] = { service: selection.service.name, version: selection.version, methods }; await planRpc(caller, { rpcBindings: next }, "RPC Client Bindingの変更"); } catch (error) { toast(error.message); } };
  }
  async function removeRpcBinding(service, alias) { try { const next = { ...effectiveRpcBindings(service) }; delete next[alias]; await planRpc(service, { rpcBindings: Object.keys(next).length ? next : null }, "RPC Client Bindingの削除"); } catch (error) { toast(error.message); } }
  async function loadRpcUsage(service) { try { const result = await api(`/services/${service.id}/rpc/usage`); state.rpcUsage[service.id] = { items: result.items || [] }; } catch (error) { state.rpcUsage[service.id] = { error: error.message }; } renderInspector(); }
  function toLogicalService(service, bindings = service.bindings, links = service.links, omitVariables = true, rpcBindings = service.rpcBindings) {
    const logical = Object.fromEntries(Object.entries(bindings || {}).map(([alias, id]) => [alias, byId(state.data.resources, id)?.name]).filter(([, name]) => name)); const value = { name: service.name, kind: service.kind, ...(service.git ? { git: service.git } : { image: service.image }), ...(service.kind === "web" && service.port ? { port: service.port, domains: service.domains || [] } : {}), bindings: logical, links: links || {}, limits: service.limits || {}, ...(service.rpc ? { rpc: service.rpc } : {}), ...(rpcBindings && Object.keys(rpcBindings).length ? { rpcBindings } : {}), ...(service.preDeploy ? { preDeploy: service.preDeploy } : {}) }; if (!omitVariables) value.variables = {}; return value;
  }
  function directServiceSpec(service, bindings = service.bindings, links = service.links) { return { kind: service.kind, ...(service.git ? { git: service.git } : { image: service.image }), ...(service.kind === "web" && service.port ? { port: service.port, domains: service.domains || [] } : {}), bindings, links: links || {}, limits: service.limits || {}, ...(service.rpc ? { rpc: service.rpc } : {}), ...(service.rpcBindings && Object.keys(service.rpcBindings).length ? { rpcBindings: service.rpcBindings } : {}), ...(service.preDeploy ? { preDeploy: service.preDeploy } : {}) }; }
  async function unbind(service, alias) { const draft = draftFor(service); delete draft.bindings[alias]; state.draft[service.id] = draft; render(); }
  async function unlink(service, alias) { const draft = draftFor(service); delete draft.links[alias]; state.draft[service.id] = draft; render(); }
  async function stageDraft() { const services = environmentServices().filter((service) => state.draft[service.id]).map((service) => { const draft = draftFor(service); return toLogicalService(service, draft.bindings, draft.links, true, draft.rpcBindings); }); if (!services.length) return; try { const change = await api("/changes", { method: "POST", body: { environmentId: state.environmentId, services } }); state.draft = {}; if (!isProtected(selectedEnvironment())) { await api(`/changes/${change.id}/apply`, { method: "POST", body: { specHash: change.specHash } }); toast("Bindingの適用を開始しました"); } else toast("Bindingをステージしました。変更を確認してください。"); await refresh(); } catch (error) { toast(error.message); } }
  async function changeAction(change, action) { try { await api(`/changes/${change.id}/${action}`, { method: "POST", body: { specHash: change.specHash } }); toast(action === "apply" ? "適用を開始しました" : "変更を更新しました"); await refresh(); } catch (error) { toast(error.message); } }
  async function serviceOperation(service, action) {
    const environment = selectedEnvironment();
    try {
      if (isProtected(environment)) {
        const change = await api("/changes", { method: "POST", body: { environmentId: environment.id, actions: [{ serviceId: service.id, action }] } });
        toast("操作をステージしました。変更を確認してください。");
        await refresh();
        return change;
      }
      if (action === "rollback") await api(`/services/${service.id}/rollback`, { method: "POST", body: {} });
      else if (action === "redeploy") await api(`/services/${service.id}/deploy`, { method: "POST", body: directServiceSpec(service, effectiveBindings(service), effectiveLinks(service)) });
      else await api(`/services/${service.id}/desired`, { method: "POST", body: { desired: action === "start" ? "running" : "stopped" } });
      toast(action === "rollback" ? "ロールバックを開始しました" : action === "redeploy" ? "再デプロイを開始しました" : "操作を開始しました");
      await refresh();
    } catch (error) { toast(error.message); }
  }
  function restartService(service) {
    const environment = selectedEnvironment();
    modal(`<p class="kicker">RESTART SERVICE</p><h2>${esc(service.name)} を再起動</h2><p>短時間だけリクエストを処理できなくなります。構成やBindingは変更しません。</p><form id="restart-form"><button class="button primary">再起動する</button></form>`);
    $("#restart-form").onsubmit = async (event) => { event.preventDefault(); try { const change = await api("/changes", { method: "POST", body: { environmentId: environment.id, actions: [{ serviceId: service.id, action: "restart" }] } }); if (!isProtected(environment)) await api(`/changes/${change.id}/apply`, { method: "POST", body: { specHash: change.specHash } }); closeModal(); toast(isProtected(environment) ? "再起動をステージしました。変更を確認してください。" : "再起動を開始しました"); await refresh(); } catch (error) { toast(error.message); } };
  }
  async function closePreview(environment) { try { await api(`/previews/${environment.id}/close`, { method: "POST", body: {} }); toast("Previewの終了を予約しました"); state.environmentId = null; await refresh(); } catch (error) { toast(error.message); } }

  function modal(content) { $("#modal-content").innerHTML = content; const heading = $("#modal-content h2"); if (heading) heading.id = "modal-title"; $("#modal-backdrop").hidden = false; requestAnimationFrame(() => $("#modal").querySelector("input,select,textarea,button:not(#modal-close)")?.focus() || $("#modal-close").focus()); }
  function closeModal() { $("#modal-backdrop").hidden = true; $("#modal-content").replaceChildren(); }
  function openEnvironmentModal() { if (!project()) return toast("先にプロジェクトを作成してください"); modal(`<p class="kicker">NEW ENVIRONMENT</p><h2>環境を追加</h2><form id="environment-form"><label>環境名<input name="name" placeholder="staging" required></label><label class="check"><input name="protected" type="checkbox"> 承認してから適用する</label><button class="button primary">環境を作成</button></form>`); $("#environment-form").onsubmit = async (event) => { event.preventDefault(); const form = new FormData(event.currentTarget); try { const result = await api("/environments", { method: "POST", body: { projectId: state.projectId, name: form.get("name"), protected: form.get("protected") === "on" } }); state.environmentId = result.id; closeModal(); await refresh(); } catch (error) { toast(error.message); } }; }
  function openProjectModal() { modal(`<p class="kicker">NEW PROJECT</p><h2>プロジェクトを作成</h2><form id="project-form"><label>名前<input name="name" placeholder="my-app" required></label><label class="check"><input name="production" type="checkbox" checked> production環境も作る</label><button class="button primary">作成</button></form>`); $("#project-form").onsubmit = async (event) => { event.preventDefault(); const values = new FormData(event.currentTarget); try { const result = await api("/projects", { method: "POST", body: { name: values.get("name") } }); state.projectId = result.id; const development = await api("/environments", { method: "POST", body: { projectId: result.id, name: "development", protected: false } }); state.environmentId = development.id; if (values.get("production") === "on") await api("/environments", { method: "POST", body: { projectId: result.id, name: "production", protected: true } }); closeModal(); await refresh(); } catch (error) { toast(error.message); } }; }
  function openNetworkModal() {
    const webServices = environmentServices().filter((service) => service.kind === "web" && service.port && isPrivateDnsName(service.name));
    modal(`<p class="kicker">PRIVATE NETWORK</p><h2>この環境のサービス</h2><p>同じ環境のサービスは最初から相互に通信できます。Bindingの作成は、接続先を環境変数としてアプリへ渡すためだけに使います。</p><div class="network-list">${webServices.length ? webServices.map((service) => `<div><strong>${esc(service.name)}</strong><code>http://${esc(service.name)}.knotplane.internal:${Number(service.port)}</code><button class="tiny" data-copy-network="${esc(service.name)}" data-network-port="${Number(service.port)}">コピー</button></div>`).join("") : "<p>公開できるWebサービスはまだありません。</p>"}</div>`);
    $("#modal-content").querySelectorAll("[data-copy-network]").forEach((button) => button.onclick = () => navigator.clipboard.writeText(`http://${button.dataset.copyNetwork}.knotplane.internal:${button.dataset.networkPort}`).then(() => toast("Private URLをコピーしました")).catch(() => toast("コピーできませんでした")));
  }
  function openCreatePalette() {
    if (!project()) return openProjectModal();
    if (!selectedEnvironment()) return openEnvironmentModal();
    modal(`<p class="kicker">CREATE</p><h2>何を置きますか</h2><div class="create-menu"><button data-create="git"><span>GitHub repository</span><small>pushでデプロイ</small></button><button data-create="image"><span>Docker image</span><small>イメージから実行</small></button><button data-create="postgresql"><span>PostgreSQL</span><small>永続データベース</small></button><button data-create="valkey"><span>Redis互換（Valkey）</span><small>キャッシュとキュー</small></button></div>`);
    $("#modal-content").querySelectorAll("[data-create]").forEach((button) => button.onclick = () => { const type = button.dataset.create; closeModal(); if (type === "git") { const environment = selectedEnvironment(); const importer = window.KnotplaneGitHubApp?.openImport; if (environment && importer) importer({ environmentId: environment.id, protected: isProtected(environment), usedNames: environmentServices().map((service) => service.name) }); else { openServiceModal(); const source = $("#service-form")?.elements.source; if (source) { source.value = "git"; source.dispatchEvent(new Event("change")); } } } else if (type === "image") openServiceModal(); else openResourceModalWithType(type); });
  }
  function openMobileMenu() { const alertCount = currentAlerts().length; modal(`<p class="kicker">MENU</p><h2>${esc(project()?.name || "Knotplane")}</h2><div class="create-menu"><button data-mobile-action="alerts"><span>通知${alertCount ? `（${alertCount}件）` : ""}</span><small>${alertCount ? "確認が必要な項目" : "問題はありません"}</small></button><button data-mobile-action="network"><span>内部ネットワーク</span><small>Private URLs</small></button><button data-mobile-action="variables"><span>環境変数</span><small>次回デプロイに反映</small></button><button data-mobile-action="preview"><span>Previewを作成</span><small>一時環境</small></button><button data-mobile-action="sync"><span>環境を同期</span><small>構成だけをコピー</small></button><button data-mobile-action="github"><span>GitHub App</span><small>リポジトリと自動デプロイ</small></button><button data-mobile-action="passkeys"><span>パスキーの管理</span><small>この端末のサインイン</small></button><button data-mobile-action="logout"><span>ログアウト</span><small>Controlからサインアウト</small></button></div>`); $("#modal-content").querySelectorAll("[data-mobile-action]").forEach((button) => button.onclick = async () => { const action = button.dataset.mobileAction; closeModal(); if (action === "alerts") { state.alertsOpen = true; renderAlerts(); } else if (action === "network") openNetworkModal(); else if (action === "variables") openSharedVariables("environment"); else if (action === "preview") openPreviewModal(); else if (action === "sync") openSyncModal(); else if (action === "github") window.KnotplaneGitHubApp?.openSettings?.(); else if (action === "passkeys") { $("#passkey-panel").hidden = false; document.body.classList.add("has-passkey-panel"); window.KnotplanePasskeys?.refresh?.(); } else { await $("#logout-button").onclick(); } }); }
  function openResourceModalWithType(type) { openResourceModal(); const field = $("#resource-form")?.elements.type; if (field) field.value = type; }
  function openSyncModal() {
    const target = selectedEnvironment();
    const sources = (state.data.environments || []).filter((environment) => environment.projectId === target?.projectId && environment.id !== target.id && !environment.closedAt);
    if (!sources.length) return toast("同期元になる同じプロジェクトの環境がありません");
    const itemsFor = (environmentId) => ({ services: (state.data.services || []).filter((service) => service.environmentId === environmentId), resources: (state.data.resources || []).filter((resource) => resource.environmentId === environmentId) });
    const checkboxes = (items, kind) => items.length ? `<div class="sync-selection-list">${items.map((item) => `<label class="check"><input type="checkbox" name="${kind}" value="${esc(item.name)}"> ${esc(item.name)}<span>${kind === "services" ? (item.kind === "bot" ? "Bot / Worker" : "Web / API") : item.type}</span></label>`).join("")}</div>` : `<p class="sync-selection-empty">同期できる${kind === "services" ? "サービス" : "リソース"}はありません。</p>`;
    modal(`<p class="kicker">SYNC ENVIRONMENT</p><h2>構成を同期</h2><p>サービスとリソースの構成だけを同期します。データ、シークレット値、独自ドメインはコピーしません。</p><form id="sync-form"><label>同期元<select name="sourceEnvironmentId">${sources.map((environment) => `<option value="${esc(environment.id)}">${esc(environment.name)}</option>`).join("")}</select></label><fieldset class="sync-scope"><legend>同期する範囲</legend><label class="check"><input type="radio" name="scope" value="all" checked> すべての構成</label><label class="check"><input type="radio" name="scope" value="selected"> 選んだ構成だけ</label><p class="secret-note">選んだ構成の依存先は自動追加しません。必要なBindingや接続先がない場合は、変更を作成せず理由を表示します。</p></fieldset><div id="sync-selection" hidden><div class="sync-selection-heading"><strong>サービス</strong><button class="tiny" type="button" data-sync-clear="services">選択をクリア</button></div><div data-sync-services></div><div class="sync-selection-heading"><strong>リソース</strong><button class="tiny" type="button" data-sync-clear="resources">選択をクリア</button></div><div data-sync-resources></div></div><p id="sync-error" class="form-error" role="alert" aria-live="polite" hidden></p><button class="button primary">変更を作成</button></form>`);
    const form = $("#sync-form"), sourceInput = form.elements.sourceEnvironmentId, selection = $("#sync-selection"), error = $("#sync-error");
    const renderSelection = () => { const items = itemsFor(sourceInput.value); form.querySelector("[data-sync-services]").innerHTML = checkboxes(items.services, "services"); form.querySelector("[data-sync-resources]").innerHTML = checkboxes(items.resources, "resources"); };
    const selectedMode = () => form.elements.scope.value === "selected";
    const updateScope = () => { selection.hidden = !selectedMode(); error.hidden = true; error.textContent = ""; };
    renderSelection();
    sourceInput.onchange = () => { renderSelection(); updateScope(); };
    form.querySelectorAll('input[name="scope"]').forEach((input) => input.onchange = updateScope);
    form.addEventListener("click", (event) => { const button = event.target.closest("[data-sync-clear]"); if (!button) return; form.querySelectorAll(`input[name="${button.dataset.syncClear}"]`).forEach((input) => { input.checked = false; }); });
    form.onsubmit = async (event) => { event.preventDefault(); const values = new FormData(form), sourceEnvironmentId = String(values.get("sourceEnvironmentId")), services = values.getAll("services").map(String), resources = values.getAll("resources").map(String); try { error.hidden = true; if (selectedMode() && services.length + resources.length === 0) throw new Error("少なくとも1つのサービスまたはリソースを選択してください"); await api(selectedMode() ? "/changes/sync" : "/changes", { method: "POST", body: selectedMode() ? { environmentId: target.id, sourceEnvironmentId, selection: { services, resources } } : { environmentId: target.id, sourceEnvironmentId } }); closeModal(); toast(selectedMode() ? "選択した構成の変更をステージしました" : "同期の変更をステージしました"); await refresh(); } catch (reason) { error.textContent = reason instanceof Error ? reason.message : "同期の変更を作成できません"; error.hidden = false; } };
  }
  function openResourceModal() { const environment = selectedEnvironment(), selectedService = state.selected && byId(environmentServices(), state.selected.id); if (!environment) return toast("先に環境を作成してください"); modal(`<p class="kicker">DATA RESOURCE</p><h2>データを追加</h2><form id="resource-form"><label>名前<input name="name" placeholder="main-db" required></label><label>種類<select name="type"><option value="postgresql">PostgreSQL</option><option value="valkey">Redis互換（Valkey）</option></select></label>${selectedService ? `<label class="check"><input name="bind" type="checkbox" checked> ${esc(selectedService.name)} にBindingも追加</label>` : ""}<button class="button primary">追加</button></form>`); $("#resource-form").onsubmit = async (event) => { event.preventDefault(); const form = new FormData(event.currentTarget), name = String(form.get("name")), type = String(form.get("type")), bind = selectedService && form.get("bind") === "on"; const alias = type === "postgresql" ? "DATABASE_URL" : "REDIS_URL"; try { if (bind) { const servicePlan = toLogicalService(selectedService, effectiveBindings(selectedService), effectiveLinks(selectedService), true); servicePlan.bindings[alias] = name; const change = await api("/changes", { method: "POST", body: { environmentId: environment.id, resources: [{ name, type }], services: [servicePlan] } }); if (!isProtected(environment)) await api(`/changes/${change.id}/apply`, { method: "POST", body: { specHash: change.specHash } }); toast(isProtected(environment) ? "データとBindingをステージしました" : "データとBindingを追加しました"); } else { await stageChange({ environmentId: environment.id, resources: [{ name, type }] }, async () => { await api("/resources", { method: "POST", body: { environmentId: environment.id, name, type } }); toast("リソースを作成しました"); }); } closeModal(); await refresh(); } catch (error) { toast(error.message); } }; }
  function normalizedGitHubUrl(value) { const compact = String(value || "").trim().replace(/^git@github\.com:/, "https://github.com/"); const candidate = compact.startsWith("http") ? compact : `https://github.com/${compact.replace(/^\/+/, "")}`; const match = candidate.match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/); return match ? `https://github.com/${match[1]}/${match[2]}.git` : null; }
  function suggestedServiceName(value, currentId) { const base = String(value || "").replace(/\.git$/i, "").split("/").filter(Boolean).pop()?.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "web"; const taken = new Set(environmentServices().filter((service) => service.id !== currentId).map((service) => service.name)); let candidate = base.slice(0, 63).replace(/-+$/g, "") || "web", suffix = 2; while (taken.has(candidate)) { candidate = `${base.slice(0, Math.max(1, 62 - String(suffix).length))}-${suffix}`; suffix += 1; } return candidate; }
  function openServiceModal(service) {
    const environment = selectedEnvironment(); if (!environment) return toast("先に環境を作成してください"); const isGit = Boolean(service?.git);
    modal(`<p class="kicker">${service ? "SERVICE SETTINGS" : "DEPLOY SERVICE"}</p><h2>${service ? esc(service.name) : "サービスをデプロイ"}</h2><form id="service-form"><label>サービス名 <span>Webは小文字の英数字とハイフン</span><input name="name" value="${esc(service?.name || "web-api")}" ${service ? "readonly" : ""} placeholder="web-api" required></label><label>種類<select name="kind"><option value="web" ${service?.kind !== "bot" ? "selected" : ""}>Web / API</option><option value="bot" ${service?.kind === "bot" ? "selected" : ""}>Bot / Worker</option></select></label><label>ソース<select name="source"><option value="image" ${!isGit ? "selected" : ""}>Docker image</option><option value="git" ${isGit ? "selected" : ""}>Git repository</option></select></label><div id="image-fields"><label>Image<input name="image" value="${esc(service?.image || "knotplane-demo:local")}"></label></div><div id="git-fields" ${isGit ? "" : "hidden"}><label>GitHub repository<input name="gitUrl" value="${esc(service?.git?.url || "")}" placeholder="owner/repo または https://github.com/owner/repo"></label><p class="webhook-note">公開GitHubリポジトリとDockerfileが必要です。pushの自動デプロイは作成後にWebhookを設定します。</p><label>Branch / commit<input name="gitRef" value="${esc(service?.git?.ref || "main")}"></label><label>サブディレクトリ<input name="gitSubdirectory" value="${esc(service?.git?.subdirectory || "")}"></label></div><div id="web-fields"><label>Port<input name="port" type="number" min="1" max="65535" value="${esc(service?.port || 3000)}"></label><label>Domain <span>カンマ区切り</span><input name="domains" value="${esc((service?.domains || []).join(","))}" placeholder="app.knotplane.localhost"></label></div><details><summary>環境変数と制限</summary><p class="secret-note">値は保存後に表示されません。変更するときだけ入力します。</p><label>環境変数<textarea name="variables" rows="4" placeholder="KEY=value を1行ずつ"></textarea></label><label>Pre-deploy command <span>JSON argv</span><textarea name="preDeploy" rows="3" placeholder='["npm","run","migrate"]'>${esc(service?.preDeploy?.length ? JSON.stringify(service.preDeploy) : "")}</textarea><p class="secret-note">新しいデプロイの切替前に一度だけ実行します。秘密情報は書かず、引数をJSON配列で指定してください。新規サービスの空欄は未設定です。既存サービスでは空欄または <code>[]</code> で設定を削除します。</p></label><div class="limit-grid"><label>CPU<input name="cpu" type="number" step="0.1" value="${esc(service?.limits?.cpu || "")}"></label><label>Memory MB<input name="memoryMB" type="number" value="${esc(service?.limits?.memoryMB || "")}"></label></div></details><button class="button primary">${isProtected(environment) ? "変更を確認する" : service ? "再デプロイ" : "デプロイ"}</button></form>`);
    const form = $("#service-form"), source = form.elements.source, kind = form.elements.kind, nameInput = form.elements.name, gitInput = form.elements.gitUrl, imageInput = form.elements.image; nameInput.dataset.autoName = service ? "false" : "true"; nameInput.addEventListener("input", () => { nameInput.dataset.autoName = "false"; }); const autoName = (value) => { if (!service && nameInput.dataset.autoName === "true") nameInput.value = suggestedServiceName(value); }; const sync = () => { $("#git-fields").hidden = source.value !== "git"; $("#image-fields").hidden = source.value === "git"; $("#web-fields").hidden = kind.value === "bot"; }; source.onchange = sync; kind.onchange = sync; gitInput?.addEventListener("change", () => { const normalized = normalizedGitHubUrl(gitInput.value); if (normalized) { gitInput.value = normalized; autoName(normalized); } }); imageInput?.addEventListener("change", () => autoName(imageInput.value));
    form.onsubmit = async (event) => { event.preventDefault(); try { const values = new FormData(form), variables = parseVariables(values.get("variables")), preDeploy = parsePreDeploy(values.get("preDeploy"), Boolean(service)), isWeb = values.get("kind") === "web", name = String(values.get("name")); if (isWeb && !isPrivateDnsName(name)) throw new Error("Webサービス名は小文字の英数字とハイフンで入力してください。"); const gitUrl = values.get("source") === "git" ? normalizedGitHubUrl(values.get("gitUrl")) : null; if (values.get("source") === "git" && !gitUrl) throw new Error("GitHub repositoryは owner/repo または https://github.com/owner/repo で入力してください。"); const spec = { name, kind: values.get("kind"), ...(isWeb ? { port: Number(values.get("port")), domains: String(values.get("domains") || "").split(",").map((item) => item.trim()).filter(Boolean) } : {}), ...(gitUrl ? { git: { url: gitUrl, ref: values.get("gitRef") || undefined, subdirectory: values.get("gitSubdirectory") || undefined } } : { image: values.get("image") }), bindings: service ? effectiveBindings(service) : {}, links: service ? effectiveLinks(service) : {}, ...(service?.rpc ? { rpc: service.rpc } : {}), ...(service && Object.keys(effectiveRpcBindings(service)).length ? { rpcBindings: effectiveRpcBindings(service) } : {}), limits: compact({ cpu: numberOrUndefined(values.get("cpu")), memoryMB: numberOrUndefined(values.get("memoryMB")) }), ...(Object.keys(variables).length ? { variables } : {}), ...(preDeploy !== undefined ? { preDeploy } : {}) };
      await stageChange({ environmentId: environment.id, services: [toLogicalForSpec(spec)] }, async () => { if (service) await api(`/services/${service.id}/deploy`, { method: "POST", body: spec }); else await api("/services", { method: "POST", body: { ...spec, environmentId: environment.id } }); toast(service ? "再デプロイを開始しました" : "デプロイを開始しました"); await refresh(); }); closeModal(); } catch (error) { toast(error.message); } };
  }
  function toLogicalForSpec(spec) { return { ...spec, bindings: Object.fromEntries(Object.entries(spec.bindings || {}).map(([alias, id]) => [alias, byId(state.data.resources, id)?.name]).filter(([, name]) => name)) }; }
  function parseVariables(value) { const output = {}; for (const raw of String(value || "").split("\n")) { if (!raw.trim()) continue; const index = raw.indexOf("="); if (index < 1) throw new Error("環境変数は KEY=value の形式で入力してください"); output[raw.slice(0, index).trim()] = raw.slice(index + 1); } return output; }
  function parsePreDeploy(value, editing) {
    const raw = String(value || "").trim();
    if (!raw) return editing ? [] : undefined;
    let command;
    try { command = JSON.parse(raw); } catch { throw new Error("Pre-deploy command はJSON配列で入力してください"); }
    if (!Array.isArray(command)) throw new Error("Pre-deploy command はJSON配列で入力してください");
    if (command.length === 0) return editing ? [] : undefined;
    if (!command.length || command.length > 64) throw new Error("Pre-deploy command は1〜64個の引数を持つ配列にしてください");
    if (command.some((entry) => typeof entry !== "string" || entry.length === 0 || entry.length > 1024 || /[\0\r\n]/.test(entry)) || command[0].trim().length === 0) throw new Error("Pre-deploy command は先頭に実行コマンドを指定し、各引数を改行なしの1〜1024文字にしてください");
    if (command.reduce((total, entry) => total + entry.length, 0) > 8192) throw new Error("Pre-deploy command は合計8192文字以内にしてください");
    return command;
  }
  function numberOrUndefined(value) { return String(value || "").trim() ? Number(value) : undefined; }
  function compact(value) { return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)); }
  function sharedVariableTarget(scope) {
    if (scope === "project") { const item = project(); return item ? { scope: "projects", id: item.id, label: `プロジェクト ${item.name}` } : null; }
    const item = selectedEnvironment(); return item ? { scope: "environments", id: item.id, label: `環境 ${item.name}`, preview: Boolean(item.preview) } : null;
  }
  function openSharedVariables(initialScope = "environment") {
    let requestedScope = initialScope, active = null, metadata = null, pendingSet = {}, pendingUnset = new Set(), requestSerial = 0, message = "";
    const renderEditor = () => {
      const target = sharedVariableTarget(requestedScope);
      const previewNote = target?.preview ? `<p class="shared-variable-note">Previewはプロジェクトや元の環境の値を引き継ぎません。このPreview自身に保存した値だけが次回デプロイで使われます。</p>` : `<p class="shared-variable-note">値は保存後に表示されません。プロジェクト → 環境 → サービス個別の順で上書きされ、反映は次回のデプロイ時です。</p>`;
      modal(`<p class="kicker">SHARED VARIABLES</p><h2>共有環境変数</h2><p class="shared-variable-scope">${esc(target?.label || "スコープを選択")}</p><form id="shared-variable-form"><label>設定する場所<select name="scope" data-testid="shared-variable-scope"><option value="project" ${requestedScope === "project" ? "selected" : ""}>プロジェクトの既定値</option><option value="environment" ${requestedScope === "environment" ? "selected" : ""}>この環境の上書き</option></select></label>${previewNote}<div class="shared-variable-list" aria-live="polite">${metadata ? (metadata.names.length ? metadata.names.map((name) => `<div><code>${esc(name)}</code><button type="button" class="tiny danger" data-remove-variable="${esc(name)}">削除</button></div>`).join("") : "<p>保存されている変数名はありません。</p>") : "<p>変数名を読み込んでいます…</p>"}</div><label>変数名<input name="name" autocomplete="off" placeholder="API_TOKEN" pattern="[A-Z][A-Z0-9_]{0,62}" maxlength="63" data-testid="shared-variable-name"></label><label>新しい値<input name="value" type="password" autocomplete="off" placeholder="値は保存後に表示されません" data-testid="shared-variable-value"></label><p id="shared-variable-error" class="form-error" role="status">${esc(message)}</p><button class="button primary" type="submit" ${metadata ? "" : "disabled"}>変更を保存</button></form>`);
      const form = $("#shared-variable-form");
      form.elements.value.placeholder = "値を入力";
      form.elements.scope.onchange = () => { requestedScope = form.elements.scope.value; metadata = null; pendingSet = {}; pendingUnset = new Set(); message = ""; void loadScope(); };
      form.querySelectorAll("[data-remove-variable]").forEach((element) => element.onclick = () => {
        const name = element.dataset.removeVariable;
        if (!name || !confirm(`${name} を削除します。次回デプロイからこのスコープの値は使われません。`)) return;
        delete pendingSet[name]; pendingUnset.add(name); metadata = { ...metadata, names: metadata.names.filter((item) => item !== name) }; renderEditor();
      });
      form.onsubmit = async (event) => {
        event.preventDefault();
        const current = sharedVariableTarget(requestedScope), values = new FormData(form), name = String(values.get("name") || "").trim(), value = String(values.get("value") || "");
        const error = $("#shared-variable-error");
        if (!active || !metadata || !current || active.scope !== current.scope || active.id !== current.id) { error.textContent = "スコープが変わりました。変数名を読み直してください。"; return; }
        if (name && !/^[A-Z][A-Z0-9_]{0,62}$/.test(name)) { error.textContent = "変数名は英大文字、数字、アンダースコアで入力してください。"; return; }
        if (name) { pendingSet[name] = value; pendingUnset.delete(name); }
        if (!Object.keys(pendingSet).length && !pendingUnset.size) { error.textContent = "保存する変更がありません。"; return; }
        const submit = form.querySelector("button[type=submit]"); if (submit) submit.disabled = true;
        const mutation = { ...active }, serial = requestSerial;
        try {
          const result = await api(`/${mutation.scope}/${encodeURIComponent(mutation.id)}/variables`, { method: "POST", body: { version: metadata.version, set: pendingSet, unset: [...pendingUnset] } });
          if (serial !== requestSerial || active?.id !== mutation.id || active?.scope !== mutation.scope || $("#shared-variable-form") !== form) return;
          metadata = result; pendingSet = {}; pendingUnset = new Set(); message = ""; renderEditor(); toast("共有変数の名前を保存しました。値は表示されません。");
        } catch (failure) {
          if (serial !== requestSerial || active?.id !== mutation.id || active?.scope !== mutation.scope || $("#shared-variable-form") !== form) return;
          if (/stale|version|conflict|shared variables have changed/i.test(String(failure.message))) { pendingSet = {}; pendingUnset = new Set(); metadata = null; message = "ほかの変更がありました。変数名を読み直します。値はもう一度入力してください。"; void loadScope(); }
          else error.textContent = failure.message || "共有変数を保存できませんでした。";
        } finally { if ($("#shared-variable-form") === form && submit) submit.disabled = false; }
      };
    };
    const loadScope = async () => {
      const target = sharedVariableTarget(requestedScope), serial = ++requestSerial;
      if (!target) { renderEditor(); return; }
      active = target; renderEditor(); const form = $("#shared-variable-form");
      try { const result = await api(`/${target.scope}/${encodeURIComponent(target.id)}/variables`); if (serial !== requestSerial || active?.id !== target.id || active?.scope !== target.scope || $("#shared-variable-form") !== form) return; metadata = { names: [...result.names].sort(), version: result.version }; renderEditor(); }
      catch (failure) { if (serial !== requestSerial || active?.id !== target.id || active?.scope !== target.scope || $("#shared-variable-form") !== form) return; const error = $("#shared-variable-error"); if (error) error.textContent = failure.message || "共有変数を読み込めませんでした。"; }
    };
    void loadScope();
  }
  function openPreviewModal() { const environment = selectedEnvironment(); if (!environment) return toast("先に環境を選択してください"); modal(`<p class="kicker">PREVIEW ENVIRONMENT</p><h2>Previewを作成</h2><p>${esc(environment.name)} の構成を分離した一時環境に複製します。データとシークレットの値はコピーしません。</p><form id="preview-form"><label>名前<input name="name" value="preview-${Date.now().toString().slice(-5)}" required></label><label>有効時間<select name="ttlHours"><option value="24">24時間</option><option value="72">3日間</option><option value="168">7日間</option></select></label><button class="button primary">Previewを作成</button></form>`); $("#preview-form").onsubmit = async (event) => { event.preventDefault(); const values = new FormData(event.currentTarget); try { const result = await api("/previews", { method: "POST", body: { sourceEnvironmentId: environment.id, name: values.get("name"), ttlHours: Number(values.get("ttlHours")) } }); state.environmentId = result.environment.id; closeModal(); toast("Previewを作成しました"); await refresh(); } catch (error) { toast(error.message); } }; }
  async function showLogs(service) { modal(`<p class="kicker">SERVICE LOGS</p><h2>${esc(service.name)}</h2><pre id="logs">読み込み中…</pre>`); try { const result = await api(`/services/${service.id}/logs?tail=100`); $("#logs").textContent = result.logs || "ログはありません。"; } catch (error) { $("#logs").textContent = error.message; } }
  function randomSecret() { const bytes = crypto.getRandomValues(new Uint8Array(32)); return Array.from(bytes, (item) => item.toString(16).padStart(2, "0")).join(""); }
  function ownerRepo(url) { const match = String(url || "").match(/^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/); return match ? { owner: match[1], repo: match[2].replace(/\.git$/, "") } : null; }
  function openGitModal() {
    const service = state.selected && byId(environmentServices(), state.selected.id); if (!service?.git) return toast("Gitサービスを選択してください"); const existing = (state.data.gitConnections || []).find((item) => item.serviceId === service.id); const source = ownerRepo(service.git.url);
    modal(`<p class="kicker">GITHUB AUTOMATION</p><h2>${esc(service.name)} を連携</h2><p>mainへのpushを固定されたcommitでデプロイします。PRごとにPreview環境も作れます。</p><button type="button" id="github-app-connect" class="button soft">GitHub Appから選ぶ</button><p class="webhook-note">GitHub Appを使うと、許可したリポジトリだけを一覧から選べます。従来の手動連携もそのまま使えます。</p><form id="git-form"><label>GitHub repository ID <span>数値</span><div class="inline-input"><input name="repositoryId" value="${esc(existing?.repositoryId || "")}" inputmode="numeric" required><button type="button" id="lookup-repo" class="tiny">GitHubから取得</button></div></label><label>Branch<input name="branch" value="${esc(existing?.branch || "main")}" required></label><label>Webhook secret<div class="inline-input"><input name="secret" value="${randomSecret()}" readonly><button type="button" id="copy-secret" class="tiny">コピー</button></div></label><p class="webhook-note">Webhook URLは保存後に表示します。ローカルURLはGitHubから到達できないため、公開URLまたはトンネルが必要です。</p><label class="check"><input name="autoDeploy" type="checkbox" ${existing?.autoDeploy !== false ? "checked" : ""}> mainへのpushで自動デプロイ</label><label class="check"><input name="previews" type="checkbox" ${existing?.previews !== false ? "checked" : ""}> PRごとにPreviewを作成</label><button class="button primary">連携を保存</button></form>`);
    $("#github-app-connect").onclick = () => { closeModal(); window.KnotplaneGitHubApp?.openConnection?.(service); };
    $("#copy-secret").onclick = () => navigator.clipboard.writeText($("#git-form").elements.secret.value).then(() => toast("Webhook secretをコピーしました")).catch(() => toast("コピーできませんでした"));
    $("#lookup-repo").onclick = async () => { if (!source) return toast("公開GitHub URLだけ取得できます"); try { const response = await fetch(`https://api.github.com/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}`, { headers: { Accept: "application/vnd.github+json" } }); if (!response.ok) throw new Error("GitHubでリポジトリを取得できません"); $("#git-form").elements.repositoryId.value = String((await response.json()).id); toast("repository IDを取得しました"); } catch (error) { toast(error.message); } };
    $("#git-form").onsubmit = async (event) => { event.preventDefault(); const values = new FormData(event.currentTarget); try { const result = await api("/git/connections", { method: "POST", body: { serviceId: service.id, repositoryId: Number(values.get("repositoryId")), branch: values.get("branch"), secret: values.get("secret"), autoDeploy: values.get("autoDeploy") === "on", previews: values.get("previews") === "on" } }); closeModal(); toast(`連携を保存しました。Webhook URL ${result.webhookPath}`); await refresh(); } catch (error) { toast(error.message); } };
  }

  $("#setup-form").onsubmit = async (event) => { event.preventDefault(); const form = new FormData(event.currentTarget); try { await api("/setup", { method: "POST", body: { token: form.get("token"), password: form.get("password") } }); await refreshSession(); window.KnotplaneGitHubApp?.openOnboarding?.(); } catch (error) { setOutput("#setup-message", error.message); } };
  $("#login-form").onsubmit = async (event) => { event.preventDefault(); try { await api("/login", { method: "POST", body: { password: new FormData(event.currentTarget).get("password") } }); await refreshSession(); } catch (error) { setOutput("#login-message", error.message); } };
  $("#logout-button").onclick = async () => { await api("/logout", { method: "POST" }).catch(() => {}); clearInterval(state.poll); state.poll = null; $("#logout-button").hidden = true; await refreshSession(); };
  $("#project-select").onchange = (event) => { state.projectId = event.target.value; state.environmentId = null; state.selected = null; state.connectFrom = null; state.draft = {}; selectDefaults(); render(); };
  $("#new-project-button").onclick = openProjectModal; $("#new-service-button").onclick = openCreatePalette; $("#empty-deploy").onclick = openCreatePalette; $("#new-preview-button").onclick = openPreviewModal; $("#mobile-menu").onclick = openMobileMenu; [$("#alerts-button"), $("#mobile-alerts-button")].filter(Boolean).forEach((button) => { button.setAttribute("aria-label", "通知"); button.onclick = () => { state.alertsTrigger = button; state.alertsOpen = !state.alertsOpen; renderAlerts(); }; }); $("#dashboard-notice-open").onclick = () => { state.alertsTrigger = $("#dashboard-notice-open"); openAlertsFromNotice(); }; $("#dashboard-notice-dismiss").onclick = () => { const notice = currentNotice(); if (notice) state.noticeDismissedKey = notice.key; renderNotice(); }; $("#close-inspector").onclick = () => { state.selected = null; renderCanvas(); };
  $("#rail-canvas").onclick = () => { state.selected = null; renderCanvas(); };
  $("#rail-network").onclick = openNetworkModal;
  $("#rail-operations").onclick = () => $("[data-p-open]")?.click();
  $("#rail-activity").onclick = () => { state.activityOpen = !state.activityOpen; renderActivity(); };
  $("#activity-close").onclick = () => { state.activityOpen = false; renderActivity(); };
  $("#activity-reopen").onclick = () => { state.activityOpen = true; renderActivity(); };
  $("#passkey-open").onclick = () => { $("#passkey-panel").hidden = false; document.body.classList.add("has-passkey-panel"); window.KnotplanePasskeys?.refresh?.(); };
  $("#github-app-open").onclick = () => window.KnotplaneGitHubApp?.openSettings?.();
  $("#passkey-close").onclick = () => { $("#passkey-panel").hidden = true; document.body.classList.remove("has-passkey-panel"); };
  $("#activity-kind").onchange = (event) => { state.activityKind = event.target.value; state.activitySelected = null; renderActivity(); };
  $("#activity-service").onchange = (event) => { state.activityService = event.target.value; state.activitySelected = null; renderActivity(); };
  const compactActivityQuery = window.matchMedia?.("(max-width: 900px)"); compactActivityQuery?.addEventListener("change", (event) => { if (event.matches && state.activityOpen) { state.activityOpen = false; renderActivity(); } });
  $("#modal-close").onclick = closeModal; $("#modal-backdrop").onclick = (event) => { if (event.target === event.currentTarget) closeModal(); }; document.addEventListener("pointerdown", (event) => { if (state.alertsOpen && !event.target.closest("#alerts-popover, #alerts-button, #mobile-alerts-button, #dashboard-notice-open")) closeAlerts(); if (state.selected && event.target.closest("#graph-canvas") && !event.target.closest(".kp-node")) { state.selected = null; renderCanvas(); } }); document.addEventListener("keydown", (event) => { if (event.key === "Escape") { if (state.alertsOpen) { closeAlerts(true); return; } if (state.connectFrom) { state.connectFrom = null; state.selected = null; renderCanvas(); toast("Bindingの選択を取り消しました"); } closeModal(); } if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); openCreatePalette(); } });
  refreshSession();
})();
