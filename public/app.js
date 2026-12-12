(() => {
  const state = { data: null, session: null, projectId: null, environmentId: null, selected: null, connectFrom: null, draft: {}, poll: null };
  const $ = (value) => document.querySelector(value);
  const byId = (items, id) => (items || []).find((item) => item.id === id);
  const esc = (value) => String(value ?? "").replace(/[&<>\"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const isProtected = (environment) => Boolean(environment?.protected || environment?.name === "production" || environment?.name === "prod");
  const selectedEnvironment = () => byId(state.data?.environments, state.environmentId);
  const project = () => byId(state.data?.projects, state.projectId);
  const environmentServices = () => (state.data?.services || []).filter((item) => item.environmentId === state.environmentId);
  const environmentResources = () => (state.data?.resources || []).filter((item) => item.environmentId === state.environmentId);
  const draftFor = (service) => state.draft[service.id] || { bindings: { ...(service.bindings || {}) }, links: { ...(service.links || {}) } };
  const effectiveBindings = (service) => draftFor(service).bindings;
  const effectiveLinks = (service) => draftFor(service).links;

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
  function connection(online, label) { const item = $("#connection-status"); item.textContent = label; item.classList.toggle("offline", !online); $("#agent-dot").classList.toggle("offline", !online); }
  function view(id) { ["setup-view", "login-view", "dashboard-view"].forEach((item) => $("#" + item).hidden = item !== id); }
  function setOutput(id, value = "") { $(id).textContent = value; }

  async function refreshSession() {
    try {
      state.session = await api("/session");
      if (!state.session.initialized) { view("setup-view"); connection(true, "セットアップが必要"); return; }
      if (!state.session.authenticated) { view("login-view"); connection(true, "ログインが必要"); return; }
      view("dashboard-view"); $("#logout-button").hidden = false; await refresh();
      if (!state.poll) state.poll = setInterval(refresh, 4000);
    } catch (error) { view("login-view"); connection(false, "接続できません"); setOutput("#login-message", error.message); }
  }
  async function refresh() {
    try { state.data = await api("/state"); selectDefaults(); render(); connection(state.data.agentOnline, state.data.agentOnline ? "Agent online" : "Agent offline"); }
    catch (error) { connection(false, "同期に失敗"); }
  }
  function selectDefaults() {
    const projects = state.data.projects || [];
    if (!projects.some((item) => item.id === state.projectId)) state.projectId = projects[0]?.id || null;
    const environments = (state.data.environments || []).filter((item) => item.projectId === state.projectId && !item.closedAt);
    if (!environments.some((item) => item.id === state.environmentId)) state.environmentId = environments.find((item) => item.name === "production")?.id || environments[0]?.id || null;
  }
  function render() { renderProjectPicker(); renderEnvironmentTabs(); renderCanvas(); renderChanges(); renderGit(); }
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
    $("#environment-note").textContent = environment ? [isProtected(environment) ? "承認が必要" : "開発環境", environment.preview ? "一時環境" : ""].filter(Boolean).join(" · ") : "";
    const actions = $("#environment-actions"); actions.replaceChildren();
    if (environment?.preview) { const close = button("Previewを閉じる", "quiet", () => closePreview(environment)); actions.append(close); }
    if (environment) { const sync = button("Sync", "quiet", openSyncModal); const addResource = button("＋ データ", "quiet", () => openResourceModal()); actions.append(sync, addResource); }
  }
  function renderCanvas() {
    const empty = $("#canvas-empty"), graph = $("#graph-canvas"), nodes = $("#graph-nodes"), lines = $("#graph-lines"); nodes.replaceChildren(); lines.replaceChildren();
    const services = environmentServices(), resources = environmentResources(); empty.hidden = Boolean(services.length || resources.length); graph.hidden = !(services.length || resources.length);
    if (!graph.hidden) {
      const serviceLevels = graphLevels(services);
      const columnCount = Math.max(2, serviceLevels.length + (resources.length ? 1 : 0));
      nodes.style.gridTemplateColumns = `repeat(${columnCount}, minmax(180px, 1fr))`;
      serviceLevels.forEach((items, level) => { const column = document.createElement("div"); column.className = "node-column services"; column.dataset.level = String(level); items.forEach((item) => column.append(node(item, "service"))); nodes.append(column); });
      if (resources.length) { const resourceColumn = document.createElement("div"); resourceColumn.className = "node-column resources"; resourceColumn.dataset.level = String(serviceLevels.length); resources.forEach((item) => resourceColumn.append(node(item, "resource"))); nodes.append(resourceColumn); }
      requestAnimationFrame(drawLines);
    }
    renderInspector();
  }
  function graphLevels(services) {
    const names = new Map(services.map((service) => [service.name, service]));
    const levelFor = (service, seen = new Set()) => {
      if (seen.has(service.name)) return 0;
      const parents = services.filter((candidate) => Object.values(effectiveLinks(candidate)).includes(service.name));
      if (!parents.length) return 0;
      return Math.min(3, 1 + Math.max(...parents.map((parent) => levelFor(parent, new Set([...seen, service.name])))));
    };
    const levels = [];
    services.forEach((service) => { const level = levelFor(service); (levels[level] ||= []).push(service); });
    return levels.length ? levels : [[]];
  }
  function node(item, type) {
    const itemNode = document.createElement("button"); itemNode.type = "button"; itemNode.className = `node ${type} ${state.selected?.id === item.id ? "selected" : ""} ${state.connectFrom && type === "resource" ? "connection-target" : ""}`; itemNode.dataset.id = item.id;
    const icon = nodeSymbol(type, item.type, item.kind);
    const resourceName = item.type === "postgresql" ? "PostgreSQL" : item.type === "valkey" ? "Valkey" : item.type;
    itemNode.innerHTML = `<span class="node-icon">${icon}</span><span class="node-copy"><strong>${esc(item.name)}</strong><small>${esc(type === "service" ? `${item.kind} · ${item.state}` : `${resourceName} · ${item.state}`)}</small></span><span class="node-state ${esc(item.state)}"></span>`;
    itemNode.onclick = () => {
      if (state.connectFrom && type === "resource") { openConnectModal(state.connectFrom, item); return; }
      if (type === "service" && state.connectFrom?.id === item.id) state.connectFrom = null;
      else if (state.connectFrom && type === "service" && state.connectFrom.id !== item.id) { openConnectModal(state.connectFrom, item); return; }
      state.selected = item; renderCanvas();
    };
    return itemNode;
  }
  function nodeSymbol(type, resourceType, kind) {
    if (type === "service") return kind === "bot" ? `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="5"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>` : `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 12h8M12 8v8"/></svg>`;
    if (resourceType === "postgresql") return `<svg viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="12" cy="5.5" rx="6.5" ry="2.5"/><path d="M5.5 5.5v6c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5v-6M5.5 11.5v6c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5v-6"/></svg>`;
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 20 8v8l-8 5-8-5V8l8-5Z"/><path d="m8 12 2.5 2.5L16 9"/></svg>`;
  }
  function drawLines() {
    const graph = $("#graph-canvas"), svg = $("#graph-lines"); if (graph.hidden) return;
    const scrollLeft = graph.scrollLeft, scrollTop = graph.scrollTop;
    svg.replaceChildren(); svg.removeAttribute("width"); svg.removeAttribute("height"); svg.style.removeProperty("width"); svg.style.removeProperty("height");
    const box = graph.getBoundingClientRect(); const width = Math.max(graph.clientWidth, graph.scrollWidth); const height = Math.max(graph.clientHeight, graph.scrollHeight);
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`); svg.setAttribute("width", width); svg.setAttribute("height", height); svg.style.width = `${width}px`; svg.style.height = `${height}px`; graph.scrollLeft = scrollLeft; graph.scrollTop = scrollTop;
    const defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
    [["arrow-resource", "#159c76"], ["arrow-service", "#6d62e8"]].forEach(([id, color]) => { const marker = document.createElementNS("http://www.w3.org/2000/svg", "marker"); marker.setAttribute("id", id); marker.setAttribute("markerWidth", "8"); marker.setAttribute("markerHeight", "8"); marker.setAttribute("refX", "6"); marker.setAttribute("refY", "3"); marker.setAttribute("orient", "auto"); const arrow = document.createElementNS("http://www.w3.org/2000/svg", "path"); arrow.setAttribute("d", "M0,0 L0,6 L7,3 z"); arrow.setAttribute("fill", color); marker.append(arrow); defs.append(marker); }); svg.append(defs);
    for (const service of environmentServices()) for (const resourceId of Object.values(effectiveBindings(service))) {
      const resource = byId(state.data.resources, resourceId); const from = graph.querySelector(`[data-id="${service.id}"]`), to = graph.querySelector(`[data-id="${resource?.id}"]`); if (!from || !to) continue;
      const a = from.getBoundingClientRect(), b = to.getBoundingClientRect(); const x1 = a.right - box.left + graph.scrollLeft, y1 = a.top + a.height / 2 - box.top + graph.scrollTop, x2 = b.left - box.left + graph.scrollLeft, y2 = b.top + b.height / 2 - box.top + graph.scrollTop, bend = Math.max(45, (x2 - x1) / 2);
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path"); path.setAttribute("d", `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`); path.setAttribute("class", "connection-line"); path.setAttribute("marker-end", "url(#arrow-resource)"); svg.append(path);
    }
    for (const service of environmentServices()) for (const targetName of Object.values(effectiveLinks(service))) {
      const target = environmentServices().find((candidate) => candidate.name === targetName); const from = graph.querySelector(`[data-id="${service.id}"]`), to = graph.querySelector(`[data-id="${target?.id}"]`); if (!from || !to) continue;
      const a = from.getBoundingClientRect(), b = to.getBoundingClientRect(); const x1 = a.right - box.left + graph.scrollLeft, y1 = a.top + a.height / 2 - box.top + graph.scrollTop, x2 = b.left - box.left + graph.scrollLeft, y2 = b.top + b.height / 2 - box.top + graph.scrollTop, bend = Math.max(38, (x2 - x1) / 2);
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path"); path.setAttribute("d", `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`); path.setAttribute("class", "connection-line service-link"); path.setAttribute("marker-end", "url(#arrow-service)"); svg.append(path);
    }
  }
  function renderInspector() {
    const area = $("#inspector-content"), item = state.selected; if (!item) { area.className = "inspector-empty"; area.innerHTML = "<span>⌘</span><h2>ノードを選択</h2><p>サービスとデータのつながりをここで設定できます。</p>"; return; }
    const service = byId(environmentServices(), item.id); area.className = "inspector-body";
    if (!service) {
      const users = environmentServices().filter((candidate) => Object.values(candidate.bindings || {}).includes(item.id));
      area.innerHTML = `<p class="kicker">RESOURCE</p><h2>${esc(item.name)}</h2><p class="type-pill">${esc(item.type)} · ${esc(item.state)}</p><p>接続中のサービス</p><div class="binding-summary">${users.length ? users.map((candidate) => esc(candidate.name)).join("<br>") : "まだ接続されていません"}</div><button id="inspect-resource-add" class="button soft">サービスをつなぐ</button>`;
      $("#inspect-resource-add").onclick = () => { const candidate = environmentServices()[0]; if (candidate) openConnectModal(candidate, item); else openServiceModal(); }; return;
    }
    const bound = Object.entries(effectiveBindings(service)).map(([alias, id]) => [alias, byId(state.data.resources, id)]).filter(([, resource]) => resource);
    const links = Object.entries(effectiveLinks(service)).map(([alias, name]) => [alias, environmentServices().find((candidate) => candidate.name === name)]).filter(([, target]) => target);
    const domains = (service.domains || []).map((domain) => `<a href="https://${esc(domain)}${String(domain).endsWith(".localhost") ? `:${Number(state.data?.localHttpsPort || 8443)}` : ""}" target="_blank" rel="noreferrer">${esc(domain)}</a>`).join("<br>");
    const protectedEnvironment = isProtected(selectedEnvironment());
    const restartButton = protectedEnvironment ? "" : `<button id="service-redeploy" class="tiny">再デプロイ</button>`;
    area.innerHTML = `<p class="kicker">${service.git ? "GIT SERVICE" : "SERVICE"}</p><h2>${esc(service.name)}</h2><p class="type-pill"><span class="node-state ${esc(service.state)}"></span>${esc(service.kind)} · ${esc(service.state)}</p><dl><dt>ソース</dt><dd>${esc(service.git?.url || service.image || "未設定")}</dd><dt>環境変数</dt><dd>${(service.variableNames || []).length ? service.variableNames.map(esc).join(" · ") : "なし"}</dd>${domains ? `<dt>公開URL</dt><dd>${domains}</dd>` : ""}</dl><div class="inspector-actions"><button id="connect-mode" class="button soft">${state.connectFrom?.id === service.id ? "接続をやめる" : "接続を追加"}</button><button id="edit-service" class="quiet">設定</button><button id="logs-service" class="quiet">ログ</button></div><div class="service-operations"><button id="service-toggle" class="tiny">${service.desired === "running" ? "停止" : "起動"}</button>${restartButton}<button id="service-rollback" class="tiny">ロールバック</button></div><h3>接続 / Bindings</h3><div class="binding-summary">${[...bound.map(([alias, resource]) => `<button data-unbind="${esc(alias)}">${esc(alias)} <span>→ ${esc(resource.name)}</span> ×</button>`), ...links.map(([alias, target]) => `<button data-unlink="${esc(alias)}">${esc(alias)} <span>→ ${esc(target.name)}</span> ×</button>`)].join("") || "データまたは別サービスへ接続していません"}</div>`;
    $("#connect-mode").onclick = () => { state.connectFrom = state.connectFrom?.id === service.id ? null : service; renderCanvas(); };
    $("#edit-service").onclick = () => openServiceModal(service); $("#logs-service").onclick = () => showLogs(service);
    $("#service-toggle").onclick = () => serviceOperation(service, service.desired === "running" ? "stop" : "start");
    if ($("#service-redeploy")) $("#service-redeploy").onclick = () => serviceOperation(service, "redeploy");
    $("#service-rollback").onclick = () => serviceOperation(service, "rollback");
    area.querySelectorAll("[data-unbind]").forEach((element) => element.onclick = () => unbind(service, element.dataset.unbind)); area.querySelectorAll("[data-unlink]").forEach((element) => element.onclick = () => unlink(service, element.dataset.unlink));
  }
  function renderChanges() {
    const list = $("#changes-list"); list.replaceChildren(); const changes = (state.data.changes || []).filter((item) => item.environmentId === state.environmentId && !["applied", "discarded", "rejected"].includes(item.status)); $("#change-count").textContent = changes.length;
    const drafts = environmentServices().filter((service) => state.draft[service.id]);
    if (drafts.length) { const row = document.createElement("article"); row.className = "change-row draft-row"; row.innerHTML = `<div><strong>${drafts.length}件の接続変更</strong><small>未保存の下書き</small></div><div class="change-actions"></div>`; row.querySelector(".change-actions").append(button("確認して保存", "tiny primary", stageDraft)); row.querySelector(".change-actions").append(button("破棄", "tiny quiet", () => { state.draft = {}; render(); })); list.append(row); }
    if (!changes.length && !drafts.length) { list.innerHTML = "<p class=\"empty-small\">未適用の変更はありません。接続を追加すると、ここでまとめて確認できます。</p>"; return; }
    changes.slice(0, 4).forEach((change) => { const row = document.createElement("article"); row.className = "change-row"; const parts = (change.items || []).map((item) => `${item.action} ${item.name}`).join(" · ") || "構成を変更"; const detail = (change.items || []).map((item) => [item.fields?.join("・"), item.error].filter(Boolean).join(" · ")).filter(Boolean).join(" / "); row.innerHTML = `<div><strong>${esc(parts)}</strong><small>${esc(change.status)}${detail ? ` · ${esc(detail)}` : ""}</small></div><div class="change-actions"></div>`; const actions = row.querySelector(".change-actions"); if (change.status === "awaiting_approval" || change.status === "validated") actions.append(button("承認", "tiny primary", () => changeAction(change, "approve"))); if (change.status === "awaiting_approval") actions.append(button("却下", "tiny", () => changeAction(change, "reject"))); if (["approved", "validated"].includes(change.status)) actions.append(button("適用", "tiny", () => changeAction(change, "apply"))); if (change.status === "partially_failed") actions.append(button("再試行", "tiny", () => changeAction(change, "retry"))); if (["awaiting_approval", "validated", "approved", "partially_failed"].includes(change.status)) actions.append(button("破棄", "tiny quiet", () => changeAction(change, "discard"))); list.append(row); });
  }
  function renderGit() {
    const target = $("#git-summary"), service = state.selected && byId(environmentServices(), state.selected.id); const connections = state.data.gitConnections || []; const connectionItem = service && connections.find((item) => item.serviceId === service.id);
    if (!service?.git) { target.textContent = "Gitリポジトリのサービスを選ぶと、pushで自動デプロイできます。"; return; }
    target.innerHTML = connectionItem ? `<strong>${esc(connectionItem.repository)}</strong><span>${connectionItem.branch} へのpush ${connectionItem.autoDeploy ? "で本番へ自動反映" : "は承認待ち"}</span><small>${esc(connectionItem.lastStatus || "Webhook待機中")}</small>` : "このサービスはGitHub連携されていません。";
  }
  function button(label, classes, handler) { const item = document.createElement("button"); item.type = "button"; item.className = classes; item.textContent = label; item.onclick = handler; return item; }

  async function stageChange(payload, normal) {
    const environment = selectedEnvironment();
    if (!environment || isProtected(environment)) { const result = await api("/changes", { method: "POST", body: payload }); toast("変更をステージしました。確認してから適用できます。"); await refresh(); return result; }
    return normal();
  }
  async function openConnectModal(service, target) {
    state.connectFrom = null;
    const resource = Boolean(target.type); const aliases = resource ? effectiveBindings(service) : effectiveLinks(service); const preferred = resource ? (target.type === "postgresql" ? "DATABASE_URL" : "REDIS_URL") : "API_URL";
    modal(`<p class="kicker">CONNECT NODES</p><h2>${esc(service.name)} と ${esc(target.name)} を接続</h2><p>${resource ? "アプリが読む環境変数名を決めます。接続URLとパスワードは画面やGitには保存されません。" : `内部URL <code>http://${esc(target.name)}.knotplane.internal:${esc(target.port || 3000)}</code> を自動で渡します。IPやDNSの設定は不要です。`}</p><form id="connect-form"><label>環境変数名<input name="alias" value="${esc(Object.keys(aliases).find((alias) => aliases[alias] === (resource ? target.id : target.name)) || preferred)}" pattern="[A-Z][A-Z0-9_]{0,62}" required></label><button class="button primary">下書きに追加</button></form>`);
    $("#connect-form").onsubmit = (event) => { event.preventDefault(); const alias = new FormData(event.currentTarget).get("alias"); const draft = draftFor(service); if (resource) draft.bindings[alias] = target.id; else draft.links[alias] = target.name; state.draft[service.id] = draft; closeModal(); state.selected = service; toast("接続を下書きに追加しました"); render(); };
  }
  function toLogicalService(service, bindings = service.bindings, links = service.links, omitVariables = true) {
    const logical = Object.fromEntries(Object.entries(bindings || {}).map(([alias, id]) => [alias, byId(state.data.resources, id)?.name]).filter(([, name]) => name)); const value = { name: service.name, kind: service.kind, ...(service.git ? { git: service.git } : { image: service.image }), ...(service.kind === "web" && service.port ? { port: service.port, domains: service.domains || [] } : {}), bindings: logical, links: links || {}, limits: service.limits || {} }; if (!omitVariables) value.variables = {}; return value;
  }
  function directServiceSpec(service, bindings = service.bindings, links = service.links) { return { kind: service.kind, ...(service.git ? { git: service.git } : { image: service.image }), ...(service.kind === "web" && service.port ? { port: service.port, domains: service.domains || [] } : {}), bindings, links: links || {}, limits: service.limits || {} }; }
  async function unbind(service, alias) { const draft = draftFor(service); delete draft.bindings[alias]; state.draft[service.id] = draft; render(); }
  async function unlink(service, alias) { const draft = draftFor(service); delete draft.links[alias]; state.draft[service.id] = draft; render(); }
  async function stageDraft() { const services = environmentServices().filter((service) => state.draft[service.id]).map((service) => { const draft = draftFor(service); return toLogicalService(service, draft.bindings, draft.links, true); }); if (!services.length) return; try { await stageChange({ environmentId: state.environmentId, services }, async () => { for (const service of environmentServices().filter((item) => state.draft[item.id])) { const draft = draftFor(service); await api(`/services/${service.id}/deploy`, { method: "POST", body: directServiceSpec(service, draft.bindings, draft.links) }); } state.draft = {}; toast("接続を適用しました"); await refresh(); }); state.draft = {}; render(); } catch (error) { toast(error.message); } }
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
  async function closePreview(environment) { try { await api(`/previews/${environment.id}/close`, { method: "POST", body: {} }); toast("Previewの終了を予約しました"); state.environmentId = null; await refresh(); } catch (error) { toast(error.message); } }

  function modal(content) { $("#modal-content").innerHTML = content; $("#modal-backdrop").hidden = false; requestAnimationFrame(() => $("#modal").querySelector("input,select,button")?.focus()); }
  function closeModal() { $("#modal-backdrop").hidden = true; $("#modal-content").replaceChildren(); }
  function openEnvironmentModal() { if (!project()) return toast("先にプロジェクトを作成してください"); modal(`<p class="kicker">NEW ENVIRONMENT</p><h2>環境を追加</h2><form id="environment-form"><label>環境名<input name="name" placeholder="staging" required></label><label class="check"><input name="protected" type="checkbox"> 承認してから適用する</label><button class="button primary">環境を作成</button></form>`); $("#environment-form").onsubmit = async (event) => { event.preventDefault(); const form = new FormData(event.currentTarget); try { const result = await api("/environments", { method: "POST", body: { projectId: state.projectId, name: form.get("name"), protected: form.get("protected") === "on" } }); state.environmentId = result.id; closeModal(); await refresh(); } catch (error) { toast(error.message); } }; }
  function openProjectModal() { modal(`<p class="kicker">NEW PROJECT</p><h2>プロジェクトを作成</h2><form id="project-form"><label>名前<input name="name" placeholder="my-app" required></label><button class="button primary">作成</button></form>`); $("#project-form").onsubmit = async (event) => { event.preventDefault(); try { const result = await api("/projects", { method: "POST", body: { name: new FormData(event.currentTarget).get("name") } }); state.projectId = result.id; closeModal(); await refresh(); } catch (error) { toast(error.message); } }; }
  function openSyncModal() {
    const target = selectedEnvironment();
    const sources = (state.data.environments || []).filter((environment) => environment.projectId === target?.projectId && environment.id !== target.id && !environment.closedAt);
    if (!sources.length) return toast("同期元になる同じプロジェクトの環境がありません");
    modal(`<p class="kicker">SYNC ENVIRONMENT</p><h2>構成を同期</h2><p>サービスとリソースの構成だけを同期します。データ、シークレット値、独自ドメインはコピーしません。</p><form id="sync-form"><label>同期元<select name="sourceEnvironmentId">${sources.map((environment) => `<option value="${esc(environment.id)}">${esc(environment.name)}</option>`).join("")}</select></label><button class="button primary">変更を作成</button></form>`);
    $("#sync-form").onsubmit = async (event) => { event.preventDefault(); try { await api("/changes", { method: "POST", body: { environmentId: target.id, sourceEnvironmentId: new FormData(event.currentTarget).get("sourceEnvironmentId") } }); closeModal(); toast("同期の変更をステージしました"); await refresh(); } catch (error) { toast(error.message); } };
  }
  function openResourceModal() { const environment = selectedEnvironment(); if (!environment) return toast("先に環境を作成してください"); modal(`<p class="kicker">DATA RESOURCE</p><h2>データを追加</h2><form id="resource-form"><label>名前<input name="name" placeholder="main-db" required></label><label>種類<select name="type"><option value="postgresql">PostgreSQL</option><option value="valkey">Valkey</option></select></label><button class="button primary">追加</button></form>`); $("#resource-form").onsubmit = async (event) => { event.preventDefault(); const form = new FormData(event.currentTarget), body = { environmentId: environment.id, resources: [{ name: form.get("name"), type: form.get("type") }] }; try { await stageChange(body, async () => { await api("/resources", { method: "POST", body: { environmentId: environment.id, name: form.get("name"), type: form.get("type") } }); toast("リソースを作成しました"); await refresh(); }); closeModal(); } catch (error) { toast(error.message); } }; }
  function openServiceModal(service) {
    const environment = selectedEnvironment(); if (!environment) return toast("先に環境を作成してください"); const isGit = Boolean(service?.git);
    const newWebNameRules = service ? "" : "pattern=\"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\" title=\"小文字の英数字とハイフンで入力してください\"";
    modal(`<p class="kicker">${service ? "SERVICE SETTINGS" : "DEPLOY SERVICE"}</p><h2>${service ? esc(service.name) : "サービスをデプロイ"}</h2><form id="service-form"><label>サービス名 <span>小文字の英数字とハイフン</span><input name="name" value="${esc(service?.name || "web-api")}" ${service ? "readonly" : newWebNameRules} placeholder="web-api" required></label><label>種類<select name="kind"><option value="web" ${service?.kind !== "bot" ? "selected" : ""}>Web / API</option><option value="bot" ${service?.kind === "bot" ? "selected" : ""}>Bot / Worker</option></select></label><label>ソース<select name="source"><option value="image" ${!isGit ? "selected" : ""}>Docker image</option><option value="git" ${isGit ? "selected" : ""}>Git repository</option></select></label><div id="image-fields"><label>Image<input name="image" value="${esc(service?.image || "knotplane-demo:local")}"></label></div><div id="git-fields" ${isGit ? "" : "hidden"}><label>Git URL<input name="gitUrl" value="${esc(service?.git?.url || "")}" placeholder="https://github.com/owner/repo.git"></label><label>Branch / commit<input name="gitRef" value="${esc(service?.git?.ref || "main")}"></label><label>サブディレクトリ<input name="gitSubdirectory" value="${esc(service?.git?.subdirectory || "")}"></label></div><div id="web-fields"><label>Port<input name="port" type="number" min="1" max="65535" value="${esc(service?.port || 3000)}"></label><label>Domain <span>カンマ区切り</span><input name="domains" value="${esc((service?.domains || []).join(","))}" placeholder="app.knotplane.localhost"></label></div><details><summary>環境変数と制限</summary><p class="secret-note">値は保存後に表示されません。変更するときだけ入力します。</p><label>環境変数<input name="variables" placeholder="KEY=value を1行ずつ"></label><div class="limit-grid"><label>CPU<input name="cpu" type="number" step="0.1" value="${esc(service?.limits?.cpu || "")}"></label><label>Memory MB<input name="memoryMB" type="number" value="${esc(service?.limits?.memoryMB || "")}"></label></div></details><button class="button primary">${isProtected(environment) ? "変更を確認する" : service ? "再デプロイ" : "デプロイ"}</button></form>`);
    const form = $("#service-form"), source = form.elements.source, kind = form.elements.kind, nameInput = form.elements.name; const sync = () => { $("#git-fields").hidden = source.value !== "git"; $("#image-fields").hidden = source.value === "git"; $("#web-fields").hidden = kind.value === "bot"; if (!service) nameInput.pattern = kind.value === "web" ? "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?" : ""; }; source.onchange = sync; kind.onchange = sync;
    form.onsubmit = async (event) => { event.preventDefault(); try { const values = new FormData(form), variables = parseVariables(values.get("variables")); if (!service && values.get("kind") === "web" && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(String(values.get("name")))) throw new Error("Webサービス名は小文字の英数字とハイフンで入力してください。"); const spec = { name: String(values.get("name")), kind: values.get("kind"), ...(values.get("kind") === "web" ? { port: Number(values.get("port")), domains: String(values.get("domains") || "").split(",").map((item) => item.trim()).filter(Boolean) } : {}), ...(values.get("source") === "git" ? { git: { url: values.get("gitUrl"), ref: values.get("gitRef") || undefined, subdirectory: values.get("gitSubdirectory") || undefined } } : { image: values.get("image") }), bindings: service?.bindings || {}, limits: compact({ cpu: numberOrUndefined(values.get("cpu")), memoryMB: numberOrUndefined(values.get("memoryMB")) }), ...(Object.keys(variables).length ? { variables } : {}) };
      if (service) spec.links = service.links || {}; await stageChange({ environmentId: environment.id, services: [toLogicalForSpec(spec)] }, async () => { if (service) await api(`/services/${service.id}/deploy`, { method: "POST", body: spec }); else await api("/services", { method: "POST", body: { ...spec, environmentId: environment.id } }); toast(service ? "再デプロイを開始しました" : "デプロイを開始しました"); await refresh(); }); closeModal(); } catch (error) { toast(error.message); } };
  }
  function toLogicalForSpec(spec) { return { ...spec, bindings: Object.fromEntries(Object.entries(spec.bindings || {}).map(([alias, id]) => [alias, byId(state.data.resources, id)?.name]).filter(([, name]) => name)) }; }
  function parseVariables(value) { const output = {}; for (const raw of String(value || "").split("\n")) { if (!raw.trim()) continue; const index = raw.indexOf("="); if (index < 1) throw new Error("環境変数は KEY=value の形式で入力してください"); output[raw.slice(0, index).trim()] = raw.slice(index + 1); } return output; }
  function numberOrUndefined(value) { return String(value || "").trim() ? Number(value) : undefined; }
  function compact(value) { return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)); }
  function openPreviewModal() { const environment = selectedEnvironment(); if (!environment) return toast("先に環境を選択してください"); modal(`<p class="kicker">PREVIEW ENVIRONMENT</p><h2>Previewを作成</h2><p>${esc(environment.name)} の構成を分離した一時環境に複製します。データとシークレットの値はコピーしません。</p><form id="preview-form"><label>名前<input name="name" value="preview-${Date.now().toString().slice(-5)}" required></label><label>有効時間<select name="ttlHours"><option value="24">24時間</option><option value="72">3日間</option><option value="168">7日間</option></select></label><button class="button primary">Previewを作成</button></form>`); $("#preview-form").onsubmit = async (event) => { event.preventDefault(); const values = new FormData(event.currentTarget); try { const result = await api("/previews", { method: "POST", body: { sourceEnvironmentId: environment.id, name: values.get("name"), ttlHours: Number(values.get("ttlHours")) } }); state.environmentId = result.environment.id; closeModal(); toast("Previewを作成しました"); await refresh(); } catch (error) { toast(error.message); } }; }
  async function showLogs(service) { modal(`<p class="kicker">SERVICE LOGS</p><h2>${esc(service.name)}</h2><pre id="logs">読み込み中…</pre>`); try { const result = await api(`/services/${service.id}/logs?tail=100`); $("#logs").textContent = result.logs || "ログはありません。"; } catch (error) { $("#logs").textContent = error.message; } }
  function randomSecret() { const bytes = crypto.getRandomValues(new Uint8Array(32)); return Array.from(bytes, (item) => item.toString(16).padStart(2, "0")).join(""); }
  function ownerRepo(url) { const match = String(url || "").match(/^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/); return match ? { owner: match[1], repo: match[2].replace(/\.git$/, "") } : null; }
  function openGitModal() {
    const service = state.selected && byId(environmentServices(), state.selected.id); if (!service?.git) return toast("Gitサービスを選択してください"); const existing = (state.data.gitConnections || []).find((item) => item.serviceId === service.id); const source = ownerRepo(service.git.url);
    modal(`<p class="kicker">GITHUB AUTOMATION</p><h2>${esc(service.name)} を連携</h2><p>mainへのpushを固定されたcommitでデプロイします。PRごとにPreview環境も作れます。</p><form id="git-form"><label>GitHub repository ID <span>数値</span><div class="inline-input"><input name="repositoryId" value="${esc(existing?.repositoryId || "")}" inputmode="numeric" required><button type="button" id="lookup-repo" class="tiny">GitHubから取得</button></div></label><label>Branch<input name="branch" value="${esc(existing?.branch || "main")}" required></label><label>Webhook secret<div class="inline-input"><input name="secret" value="${randomSecret()}" readonly><button type="button" id="copy-secret" class="tiny">コピー</button></div></label><p class="webhook-note">Webhook URLは保存後に表示します。ローカルURLはGitHubから到達できないため、公開URLまたはトンネルが必要です。</p><label class="check"><input name="autoDeploy" type="checkbox" ${existing?.autoDeploy !== false ? "checked" : ""}> mainへのpushで自動デプロイ</label><label class="check"><input name="previews" type="checkbox" ${existing?.previews !== false ? "checked" : ""}> PRごとにPreviewを作成</label><button class="button primary">連携を保存</button></form>`);
    $("#copy-secret").onclick = () => navigator.clipboard.writeText($("#git-form").elements.secret.value).then(() => toast("Webhook secretをコピーしました")).catch(() => toast("コピーできませんでした"));
    $("#lookup-repo").onclick = async () => { if (!source) return toast("公開GitHub URLだけ取得できます"); try { const response = await fetch(`https://api.github.com/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}`, { headers: { Accept: "application/vnd.github+json" } }); if (!response.ok) throw new Error("GitHubでリポジトリを取得できません"); $("#git-form").elements.repositoryId.value = String((await response.json()).id); toast("repository IDを取得しました"); } catch (error) { toast(error.message); } };
    $("#git-form").onsubmit = async (event) => { event.preventDefault(); const values = new FormData(event.currentTarget); try { const result = await api("/git/connections", { method: "POST", body: { serviceId: service.id, repositoryId: Number(values.get("repositoryId")), branch: values.get("branch"), secret: values.get("secret"), autoDeploy: values.get("autoDeploy") === "on", previews: values.get("previews") === "on" } }); closeModal(); toast(`連携を保存しました。Webhook URL ${result.webhookPath}`); await refresh(); } catch (error) { toast(error.message); } };
  }

  $("#setup-form").onsubmit = async (event) => { event.preventDefault(); const form = new FormData(event.currentTarget); try { await api("/setup", { method: "POST", body: { token: form.get("token"), password: form.get("password") } }); await refreshSession(); } catch (error) { setOutput("#setup-message", error.message); } };
  $("#login-form").onsubmit = async (event) => { event.preventDefault(); try { await api("/login", { method: "POST", body: { password: new FormData(event.currentTarget).get("password") } }); await refreshSession(); } catch (error) { setOutput("#login-message", error.message); } };
  $("#logout-button").onclick = async () => { await api("/logout", { method: "POST" }).catch(() => {}); clearInterval(state.poll); state.poll = null; $("#logout-button").hidden = true; await refreshSession(); };
  $("#project-select").onchange = (event) => { state.projectId = event.target.value; state.environmentId = null; state.selected = null; state.connectFrom = null; state.draft = {}; selectDefaults(); render(); };
  $("#new-project-button").onclick = openProjectModal; $("#new-service-button").onclick = () => openServiceModal(); $("#empty-deploy").onclick = () => openServiceModal(); $("#new-preview-button").onclick = openPreviewModal; $("#open-git").onclick = openGitModal;
  $("#modal-close").onclick = closeModal; $("#modal-backdrop").onclick = (event) => { if (event.target === event.currentTarget) closeModal(); }; window.addEventListener("resize", drawLines); document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeModal(); });
  refreshSession();
})();
