(() => {
  const state = {
    session: null,
    data: null,
    poll: null,
    activeModal: null,
    activeProjectId: null,
  };
  const $ = (selector) => document.querySelector(selector);
  const setHidden = (selector, hidden) => $(selector).hidden = hidden;
  const escapeText = (value) => String(value ?? "");

  async function api(path, options = {}) {
    const init = {
      credentials: "same-origin",
      ...options,
      headers: { ...(options.headers || {}) },
    };
    if (init.body && typeof init.body !== "string") {
      init.body = JSON.stringify(init.body);
      init.headers["Content-Type"] = "application/json";
    }
    if (["POST", "PUT", "PATCH", "DELETE"].includes(init.method)) {
      init.headers["Idempotency-Key"] ||= crypto.randomUUID();
    }
    const response = await fetch(`/api/v1${path}`, init);
    const contentType = response.headers.get("content-type") || "";
    const payload = contentType.includes("application/json")
      ? await response.json()
      : null;
    if (!response.ok) {
      throw new Error(payload?.error || `Request failed (${response.status})`);
    }
    return payload;
  }

  function setConnection(online, label) {
    const chip = $("#connection-status");
    chip.classList.toggle("online", online);
    chip.classList.toggle("offline", !online);
    chip.innerHTML = `<span class="status-dot"></span>${label}`;
  }
  function message(selector, value = "") {
    $(selector).textContent = value;
  }
  function showToast(value) {
    const toast = $("#toast");
    toast.textContent = value;
    toast.hidden = false;
    window.clearTimeout(showToast.timer);
    showToast.timer = window.setTimeout(() => {
      toast.hidden = true;
    }, 3200);
  }
  function showView(name) {
    ["setup-view", "login-view", "dashboard-view"].forEach((id) =>
      setHidden(`#${id}`, id !== name)
    );
  }
  function resetForm(form) {
    form.reset();
    form.querySelectorAll(".form-message").forEach((item) =>
      item.textContent = ""
    );
  }

  async function refreshSession() {
    try {
      state.session = await api("/session");
      if (!state.session.initialized) {
        showView("setup-view");
        setConnection(true, "初回セットアップ");
        return;
      }
      if (!state.session.authenticated) {
        showView("login-view");
        setConnection(true, "ログインが必要");
        return;
      }
      showView("dashboard-view");
      $("#logout-button").hidden = false;
      await refreshState();
      startPolling();
    } catch (error) {
      setConnection(false, "Control planeに接続できません");
      showView("login-view");
      message("#login-message", error.message);
    }
  }

  async function refreshState() {
    try {
      state.data = await api("/state");
      renderDashboard();
      setConnection(
        state.data.agentOnline,
        state.data.agentOnline ? "Agent online" : "Agent offline",
      );
      $("#last-sync").textContent = `最終同期 ${
        new Intl.DateTimeFormat("ja-JP", {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        }).format(new Date())
      }`;
    } catch (error) {
      setConnection(false, "同期に失敗");
      message("#login-message", error.message);
    }
  }
  function startPolling() {
    if (!state.poll) state.poll = window.setInterval(refreshState, 3500);
  }

  function renderDashboard() {
    const data = state.data ||
      { projects: [], environments: [], resources: [], services: [] };
    const resources = data.resources || [];
    $("#project-count").textContent = data.projects.length;
    $("#environment-count").textContent = data.environments.length;
    $("#resource-count").textContent = resources.length;
    $("#service-count").textContent = data.services.length;
    const projectList = $("#project-list");
    projectList.replaceChildren();
    if (!data.projects.length) {
      projectList.innerHTML =
        '<div class="empty-state">プロジェクトはまだありません。最初のプロジェクトを作成してください。</div>';
    }
    data.projects.forEach((project) => {
      const environments = data.environments.filter((environment) =>
        environment.projectId === project.id
      );
      const card = document.createElement("article");
      card.className = "project-card";
      const titleRow = document.createElement("div");
      titleRow.className = "section-toolbar";
      const title = document.createElement("h3");
      title.textContent = project.name;
      titleRow.append(title);
      const addEnvironment = document.createElement("button");
      addEnvironment.className = "secondary-button";
      addEnvironment.type = "button";
      addEnvironment.textContent = "＋ 環境";
      addEnvironment.addEventListener(
        "click",
        () => openModal("environment", project.id),
      );
      titleRow.append(addEnvironment);
      card.append(titleRow);
      const meta = document.createElement("div");
      meta.className = "project-card-meta";
      meta.innerHTML = `<span>${environments.length} environments</span><span>${
        escapeText(project.id).slice(0, 8)
      }</span>`;
      card.append(meta);
      projectList.append(card);
    });
    const resourceList = $("#resource-list");
    resourceList.replaceChildren();
    if (!resources.length) {
      resourceList.innerHTML =
        '<div class="empty-state">PostgreSQLやValkeyを作成すると、ここに状態が表示されます。</div>';
    }
    resources.forEach((resource) =>
      resourceList.append(
        createResourceCard(resource, data.environments, data.projects),
      )
    );
    const serviceList = $("#service-list");
    serviceList.replaceChildren();
    if (!data.services.length) {
      serviceList.innerHTML =
        '<div class="empty-state">サービスが作成されると、ここに状態と操作が表示されます。</div>';
    }
    data.services.forEach((service) =>
      serviceList.append(
        createServiceCard(service, data.environments, data.projects),
      )
    );
    fillEnvironmentSelect(data.environments);
    fillResourceEnvironmentSelect(data.environments);
  }
  function createResourceCard(resource, environments, projects) {
    const card = document.createElement("article");
    card.className = "resource-card";
    const env = environments.find((item) => item.id === resource.environmentId);
    const project = projects.find((item) => item.id === env?.projectId);
    const name = document.createElement("h3");
    name.textContent = resource.name;
    const meta = document.createElement("div");
    meta.className = "resource-meta";
    meta.textContent = `${(resource.type || "resource").toUpperCase()}  /  ${`${
      project?.name || "unknown project"
    } / ${env?.name || "unknown environment"}`}`;
    const stateLabel = document.createElement("span");
    stateLabel.className = `resource-status ${resource.state}`;
    stateLabel.textContent = resource.state || "pending";
    card.append(name, meta, stateLabel);
    if (resource.lastError) {
      const error = document.createElement("p");
      error.className = "service-error";
      error.textContent = resource.lastError;
      card.append(error);
    }
    return card;
  }
  function createServiceCard(service, environments, projects) {
    const card = document.createElement("article");
    card.className = "service-card";
    const env = environments.find((item) => item.id === service.environmentId);
    const project = projects.find((item) => item.id === env?.projectId);
    const top = document.createElement("div");
    top.className = "service-top";
    const dot = document.createElement("span");
    dot.className = `service-state ${service.state}`;
    dot.setAttribute("aria-label", service.state);
    const info = document.createElement("div");
    const title = document.createElement("h3");
    title.textContent = service.name;
    const source = service.git?.url || service.image || "source pending";
    const port = service.port ? ` :${service.port}` : "";
    const titleMeta = `${project?.name || "unknown project"} / ${
      env?.name || "unknown environment"
    }  /  ${service.kind || "web"}${port}  /  ${source}  /  ${service.state}`;
    const meta = document.createElement("div");
    meta.className = "service-meta";
    meta.textContent = titleMeta;
    info.append(title, meta);
    const config = document.createElement("div");
    config.className = "service-config";
    if (service.domains?.length) {
      const domainLabel = document.createElement("span");
      domainLabel.textContent = "domain ";
      config.append(domainLabel);
      service.domains.forEach((domain, index) => {
        if (index) config.append(document.createTextNode(", "));
        const host = String(domain);
        if (/^[a-z0-9.-]+$/i.test(host)) {
          const link = document.createElement("a");
          link.className = "service-domain-link";
          link.href = `https://${host}${
            host.endsWith(".localhost") ? ":8443" : ""
          }`;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = host;
          config.append(link);
        } else {
          config.append(document.createTextNode(host));
        }
      });
    }
    const configParts = [];
    if (service.variableNames?.length) {
      configParts.push(`${service.variableNames.length} vars`);
    }
    if (service.bindings && Object.keys(service.bindings).length) {
      configParts.push(`${Object.keys(service.bindings).length} bindings`);
    }
    if (service.limits && Object.keys(service.limits).length) {
      configParts.push("limits");
    }
    if (configParts.length) {
      if (config.childNodes.length) {
        config.append(document.createTextNode("  /  "));
      }
      config.append(document.createTextNode(configParts.join("  /  ")));
    }
    info.append(config);
    top.append(dot, info);
    card.append(top);
    const actions = document.createElement("div");
    actions.className = "service-actions";
    const target = service.desired === "running" ? "stopped" : "running";
    const action = document.createElement("button");
    action.type = "button";
    action.textContent = target === "running" ? "起動" : "停止";
    action.addEventListener("click", () => changeDesired(service, target));
    actions.append(action);
    const logs = document.createElement("button");
    logs.type = "button";
    logs.textContent = "ログ";
    logs.addEventListener("click", () => showLogs(service));
    actions.append(logs);
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "再デプロイ";
    edit.addEventListener("click", () => openServiceModal(service));
    actions.append(edit);
    const rollback = document.createElement("button");
    rollback.type = "button";
    rollback.textContent = "ロールバック";
    rollback.addEventListener("click", () => rollbackService(service));
    actions.append(rollback);
    if (service.state === "failed") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "再試行";
      retry.addEventListener(
        "click",
        () => changeDesired(service, service.desired),
      );
      actions.append(retry);
    }
    card.append(actions);
    if (service.lastError) {
      const error = document.createElement("p");
      error.className = "service-error";
      error.textContent = service.lastError;
      card.append(error);
    }
    return card;
  }
  function fillEnvironmentSelect(environments) {
    const select = $("#service-environment");
    const current = select.value;
    select.replaceChildren();
    if (!environments.length) {
      const option = document.createElement("option");
      option.textContent = "先に環境を作成してください";
      option.disabled = true;
      option.selected = true;
      select.append(option);
      return;
    }
    environments.forEach((environment) => {
      const option = document.createElement("option");
      option.value = environment.id;
      option.textContent = environmentLabel(environment);
      select.append(option);
    });
    if (current) select.value = current;
  }
  function fillResourceEnvironmentSelect(environments) {
    const select = $("#resource-environment");
    const current = select.value;
    select.replaceChildren();
    if (!environments.length) {
      const option = document.createElement("option");
      option.textContent = "先に環境を作成してください";
      option.disabled = true;
      option.selected = true;
      select.append(option);
      return;
    }
    environments.forEach((environment) => {
      const option = document.createElement("option");
      option.value = environment.id;
      option.textContent = environmentLabel(environment);
      select.append(option);
    });
    if (current) select.value = current;
  }
  function environmentLabel(environment) {
    const project = (state.data?.projects || []).find((item) =>
      item.id === environment.projectId
    );
    return project ? `${project.name} / ${environment.name}` : environment.name;
  }

  async function changeDesired(service, desired) {
    try {
      await api(`/services/${service.id}/desired`, {
        method: "POST",
        body: { desired },
      });
      showToast(
        desired === "running"
          ? "起動処理をキューに追加しました"
          : "停止処理をキューに追加しました",
      );
      await refreshState();
    } catch (error) {
      showToast(error.message);
    }
  }
  const serviceVariableNamePattern = /^[A-Z][A-Z0-9_]{0,62}$/;
  const reservedBindingName = "KNOTPLANE_BINDINGS";
  function linesToRecord(value, label) {
    const result = {};
    const seen = new Set();
    const lines = String(value || "").split("\n").map((line) => line.trim())
      .filter(Boolean);
    lines.forEach((line, index) => {
      const separator = line.indexOf("=");
      const key = separator > 0 ? line.slice(0, separator).trim() : "";
      const valuePart = separator > 0 ? line.slice(separator + 1) : "";
      if (!key || !serviceVariableNamePattern.test(key)) {
        throw new Error(`${label}の${index + 1}行目の名前が不正です。`);
      }
      if (key === reservedBindingName) {
        throw new Error(`${label}に予約済みの名前は使えません: ${key}`);
      }
      if (seen.has(key)) {
        throw new Error(`${label}に重複した名前があります: ${key}`);
      }
      if (valuePart.length > 8192 || valuePart.includes("\0")) {
        throw new Error(`${label}の${index + 1}行目の値が長すぎるか不正です。`);
      }
      seen.add(key);
      result[key] = valuePart;
    });
    return result;
  }
  function recordToLines(value) {
    return Object.entries(value || {}).map(([key, item]) => `${key}=${item}`)
      .join("\n");
  }
  function collectBindings(form, variables) {
    const aliases = form.getAll("bindingAlias");
    const resources = form.getAll("bindingResourceId");
    const environmentId = $("#service-environment").value;
    const allowedResources = new Set(
      (state.data?.resources || [])
        .filter((item) => item.environmentId === environmentId)
        .map((item) => item.id),
    );
    const result = {};
    const seen = new Set();
    aliases.forEach((value, index) => {
      const alias = String(value).trim();
      const resourceId = String(resources[index] || "").trim();
      if (!serviceVariableNamePattern.test(alias)) {
        throw new Error("Binding名は大文字で始まる英数字にしてください。");
      }
      if (alias === reservedBindingName) {
        throw new Error(`Binding名には予約済みの名前を使えません: ${alias}`);
      }
      if (Object.hasOwn(variables, alias)) {
        throw new Error(`Binding名は環境変数と重複できません: ${alias}`);
      }
      if (!resourceId) {
        throw new Error(`Binding ${alias} のリソースを選択してください。`);
      }
      if (!allowedResources.has(resourceId)) {
        throw new Error(`Binding ${alias} のリソースが環境と一致しません。`);
      }
      if (seen.has(alias)) {
        throw new Error(`Binding名が重複しています: ${alias}`);
      }
      seen.add(alias);
      result[alias] = resourceId;
    });
    return result;
  }
  function renderBindingInputs(environmentId, selected = {}) {
    const list = $("#binding-list");
    list.replaceChildren();
    const resources = (state.data?.resources || []).filter((item) =>
      item.environmentId === environmentId
    );
    const entries = Object.entries(selected);
    const addRow = (alias = "", resourceId = "") => {
      const row = document.createElement("div");
      row.className = "binding-row";
      const aliasInput = document.createElement("input");
      aliasInput.name = "bindingAlias";
      aliasInput.placeholder =
        resources.some((item) => item.type === "postgresql") ? "DB" : "CACHE";
      aliasInput.value = alias;
      aliasInput.setAttribute("aria-label", "Binding alias");
      const select = document.createElement("select");
      select.name = "bindingResourceId";
      select.setAttribute("aria-label", "Binding resource");
      if (!resourceId) {
        const placeholder = document.createElement("option");
        placeholder.value = "";
        placeholder.textContent = "リソースを選択";
        placeholder.disabled = true;
        placeholder.selected = true;
        select.append(placeholder);
      }
      resources.forEach((resource) => {
        const option = document.createElement("option");
        option.value = resource.id;
        option.textContent = `${resource.name} (${resource.type})`;
        select.append(option);
      });
      if (resourceId) select.value = resourceId;
      const remove = document.createElement("button");
      remove.className = "minor-button";
      remove.type = "button";
      remove.textContent = "削除";
      remove.addEventListener("click", () => row.remove());
      row.append(aliasInput, select, remove);
      list.append(row);
    };
    entries.forEach(([alias, resourceId]) => addRow(alias, resourceId));
  }
  function buildServiceSpec(form, includeIdentity = true) {
    const sourceType = form.get("sourceType");
    const kind = form.get("kind") || "web";
    const isWeb = kind === "web";
    const variables = linesToRecord(form.get("variables"), "環境変数");
    const spec = {
      kind,
      port: isWeb && form.get("port") ? Number(form.get("port")) : undefined,
      domains: isWeb
        ? String(form.get("domains") || "").split(",").map((item) =>
          item.trim()
        ).filter(Boolean)
        : [],
      variables,
      bindings: collectBindings(form, variables),
      limits: Object.fromEntries(
        [["cpu", form.get("cpu") ? Number(form.get("cpu")) : undefined], [
          "memoryMB",
          form.get("memoryMB") ? Number(form.get("memoryMB")) : undefined,
        ], ["pids", form.get("pids") ? Number(form.get("pids")) : undefined]]
          .filter(([, item]) => item !== undefined),
      ),
    };
    if (!isWeb) {
      delete spec.port;
      delete spec.domains;
    }
    if (sourceType === "git" && form.get("gitUrl")) {
      spec.git = {
        url: form.get("gitUrl"),
        ref: form.get("gitRef") || undefined,
        subdirectory: form.get("gitSubdirectory") || undefined,
      };
    } else spec.image = form.get("image");
    if (includeIdentity) {
      spec.environmentId = form.get("environmentId");
      spec.name = form.get("name");
    }
    return Object.fromEntries(
      Object.entries(spec).filter(([, value]) => value !== undefined),
    );
  }
  function syncServiceKindFields() {
    const isWeb = $("#service-kind").value === "web";
    $("#service-port").required = isWeb;
    $("#service-domains").disabled = !isWeb;
    if (!isWeb) {
      $("#service-port").value = "";
      $("#service-domains").value = "";
    } else if (!$("#service-port").value) {
      $("#service-port").value = "3000";
    }
  }
  function openModal(name, projectId = null) {
    state.activeModal = name;
    state.activeProjectId = projectId;
    $("#modal-backdrop").hidden = false;
    $("#project-modal").hidden = name !== "project";
    $("#environment-modal").hidden = name !== "environment";
    $("#service-modal").hidden = name !== "service";
    $("#resource-modal").hidden = name !== "resource";
    $("#logs-modal").hidden = name !== "logs";
    if (name === "environment") {
      $("#environment-project-id").value = projectId || "";
      const project = state.data?.projects.find((item) =>
        item.id === projectId
      );
      $("#environment-project-label").textContent = project
        ? `PROJECT / ${project.name}`
        : "";
    }
    const first = name === "project"
      ? $("#project-name")
      : name === "environment"
      ? $("#environment-name")
      : name === "resource"
      ? $("#resource-environment")
      : name === "service"
      ? $("#service-environment")
      : $("#service-logs");
    window.setTimeout(() => first.focus(), 0);
  }
  function openServiceModal(service = null) {
    openModal("service");
    const form = $("#service-form");
    form.reset();
    $("#service-id").value = service?.id || "";
    $("#service-modal-title").textContent = service
      ? "サービスを再デプロイ"
      : "サービスを追加";
    $("#service-submit").innerHTML = service
      ? '再デプロイする <span aria-hidden="true">↗</span>'
      : 'サービスを起動 <span aria-hidden="true">↗</span>';
    $("#git-source").hidden = true;
    $("#image-source").hidden = false;
    $("#service-image").required = true;
    $("#service-git-url").required = false;
    $("#service-environment").disabled = Boolean(service);
    $("#service-name").disabled = Boolean(service);
    $("#service-variables-note").hidden = !service;
    $("#service-port").value = "3000";
    $("#service-port").required = true;
    $("#service-domains").disabled = false;
    $("#service-advanced-details").open = false;
    if (!service) {
      $("#service-image").value = "knotplane-demo:local";
      $("#service-kind").value = "web";
      syncServiceKindFields();
      renderBindingInputs($("#service-environment").value);
      return;
    }
    $("#service-environment").value = service.environmentId;
    $("#service-name").value = service.name;
    $("#service-kind").value = service.kind || "web";
    $("#service-port").value = service.port || "";
    $("#service-domains").value = (service.domains || []).join(", ");
    $("#service-variables").value = "";
    $("#service-cpu").value = service.limits?.cpu || "";
    $("#service-memory").value = service.limits?.memoryMB || "";
    $("#service-pids").value = service.limits?.pids || "";
    $("#service-variables-note").hidden = false;
    renderBindingInputs(service.environmentId, service.bindings);
    syncServiceKindFields();
    if (service.git?.url) {
      document.querySelector('input[name="sourceType"][value="git"]').checked =
        true;
      $("#git-source").hidden = false;
      $("#image-source").hidden = true;
      $("#service-image").required = false;
      $("#service-git-url").required = true;
      $("#service-git-url").value = service.git.url;
      $("#service-git-ref").value = service.git.ref || "";
      $("#service-git-subdirectory").value = service.git.subdirectory || "";
    } else $("#service-image").value = service.image || "";
  }
  function closeModal() {
    state.activeModal = null;
    state.activeProjectId = null;
    $("#modal-backdrop").hidden = true;
    $("#project-modal").hidden = true;
    $("#environment-modal").hidden = true;
    $("#service-modal").hidden = true;
    $("#resource-modal").hidden = true;
    $("#logs-modal").hidden = true;
    resetForm($("#project-form"));
    resetForm($("#environment-form"));
    resetForm($("#service-form"));
    resetForm($("#resource-form"));
  }
  async function showLogs(service) {
    openModal("logs");
    $("#logs-modal-title").textContent = `${service.name} / ログ`;
    $("#service-logs").textContent = "ログを読み込んでいます…";
    try {
      const result = await api(`/services/${service.id}/logs?tail=100`);
      $("#service-logs").textContent = result.logs || "ログはありません。";
    } catch (error) {
      $("#service-logs").textContent = error.message;
    }
  }
  async function rollbackService(service) {
    try {
      await api(`/services/${service.id}/rollback`, {
        method: "POST",
        body: {},
      });
      showToast("ロールバックをキューに追加しました");
      await refreshState();
    } catch (error) {
      showToast(error.message);
    }
  }

  $("#setup-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    message("#setup-message");
    try {
      await api("/setup", {
        method: "POST",
        body: { token: form.get("token"), password: form.get("password") },
      });
      showToast("初期化しました");
      await refreshSession();
    } catch (error) {
      message("#setup-message", error.message);
    }
  });
  $("#login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    message("#login-message");
    try {
      await api("/login", {
        method: "POST",
        body: { password: form.get("password") },
      });
      await refreshSession();
    } catch (error) {
      message("#login-message", error.message);
    }
  });
  $("#logout-button").addEventListener("click", async () => {
    await api("/logout", { method: "POST" }).catch(() => {});
    $("#logout-button").hidden = true;
    if (state.poll) {
      clearInterval(state.poll);
      state.poll = null;
    }
    await refreshSession();
  });
  $("#new-project-button").addEventListener(
    "click",
    () => openModal("project"),
  );
  $("#new-resource-button").addEventListener("click", () => {
    openModal("resource");
    $("#resource-name").value = $("#resource-type").value === "postgresql"
      ? "main-db"
      : "cache";
  });
  $("#new-service-button").addEventListener("click", () => openServiceModal());
  document.querySelectorAll("[data-close-modal]").forEach((button) =>
    button.addEventListener("click", closeModal)
  );
  $("#modal-backdrop").addEventListener("click", (event) => {
    if (event.target === event.currentTarget) closeModal();
  });
  $("#project-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    message("#project-message");
    try {
      await api("/projects", {
        method: "POST",
        body: { name: form.get("name") },
      });
      closeModal();
      showToast("プロジェクトを作成しました");
      await refreshState();
    } catch (error) {
      message("#project-message", error.message);
    }
  });
  $("#environment-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    message("#environment-message");
    try {
      await api("/environments", {
        method: "POST",
        body: { projectId: form.get("projectId"), name: form.get("name") },
      });
      closeModal();
      showToast("環境を作成しました");
      await refreshState();
    } catch (error) {
      message("#environment-message", error.message);
    }
  });
  $("#resource-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    message("#resource-message");
    try {
      await api("/resources", {
        method: "POST",
        body: {
          environmentId: form.get("environmentId"),
          name: form.get("name"),
          type: form.get("type"),
        },
      });
      closeModal();
      showToast("リソースの作成をキューに追加しました");
      await refreshState();
    } catch (error) {
      message("#resource-message", error.message);
    }
  });
  $("#service-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    message("#service-message");
    const serviceId = form.get("serviceId");
    try {
      const spec = buildServiceSpec(form, !serviceId);
      if (serviceId && !form.get("variables")) delete spec.variables;
      await api(serviceId ? `/services/${serviceId}/deploy` : "/services", {
        method: "POST",
        body: spec,
      });
      closeModal();
      showToast(
        serviceId
          ? "再デプロイをキューに追加しました"
          : "サービスの起動をキューに追加しました",
      );
      await refreshState();
    } catch (error) {
      message("#service-message", error.message);
    }
  });
  $("#service-environment").addEventListener(
    "change",
    () => renderBindingInputs($("#service-environment").value),
  );
  $("#service-kind").addEventListener("change", syncServiceKindFields);
  $("#service-form").addEventListener("invalid", (event) => {
    if (event.target === $("#service-port")) {
      $("#service-advanced-details").open = true;
    }
  }, true);
  $("#add-binding-button").addEventListener("click", () => {
    const resources = (state.data?.resources || []).filter((item) =>
      item.environmentId === $("#service-environment").value
    );
    if (resources.length) {
      const list = $("#binding-list");
      const row = document.createElement("div");
      row.className = "binding-row";
      const alias = document.createElement("input");
      alias.name = "bindingAlias";
      alias.placeholder = "DB";
      alias.setAttribute("aria-label", "Binding alias");
      const select = document.createElement("select");
      select.name = "bindingResourceId";
      select.setAttribute("aria-label", "Binding resource");
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "リソースを選択";
      placeholder.disabled = true;
      placeholder.selected = true;
      select.append(placeholder);
      resources.forEach((resource) => {
        const option = document.createElement("option");
        option.value = resource.id;
        option.textContent = `${resource.name} (${resource.type})`;
        select.append(option);
      });
      const remove = document.createElement("button");
      remove.className = "minor-button";
      remove.type = "button";
      remove.textContent = "削除";
      remove.addEventListener("click", () => row.remove());
      row.append(alias, select, remove);
      list.append(row);
    } else showToast("先に同じ環境のリソースを作成してください");
  });
  $("#resource-type").addEventListener("change", () => {
    const name = $("#resource-name");
    if (!name.value || name.value === "main-db" || name.value === "cache") {
      name.value = $("#resource-type").value === "postgresql"
        ? "main-db"
        : "cache";
    }
  });
  document.querySelectorAll('input[name="sourceType"]').forEach((radio) =>
    radio.addEventListener("change", () => {
      const git =
        document.querySelector('input[name="sourceType"]:checked')?.value ===
          "git";
      $("#git-source").hidden = !git;
      $("#image-source").hidden = git;
      $("#service-image").required = !git;
      $("#service-git-url").required = git;
    })
  );
  document.querySelectorAll("[data-copy]").forEach((button) =>
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(button.dataset.copy);
        button.textContent = "コピー済み";
        window.setTimeout(() => {
          button.textContent = "コピー";
        }, 1500);
      } catch {
        showToast("コピーできませんでした");
      }
    })
  );
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.activeModal) closeModal();
  });
  refreshSession();
})();
