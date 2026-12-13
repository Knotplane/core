(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const A = (v) => (Array.isArray(v) ? v : []);
  const esc = (v) =>
    String(v ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  const code = (v) =>
    btoa(unescape(encodeURIComponent(String(v))))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  const st = {
    scope: null,
    data: null,
    groups: [],
    groupId: null,
    tab: "overview",
    epoch: 0,
    cache: {},
    leases: new Map(),
    pending: null,
  };
  const tabs = [
    ["overview", "運用"],
    ["data", "データ"],
    ["automation", "自動化"],
    ["runtime", "実行"],
    ["recovery", "復旧"],
    ["scale", "公開"],
  ];
  const time = (v) =>
    v
      ? new Date(Number(v)).toLocaleString("ja-JP", {
          dateStyle: "short",
          timeStyle: "short",
        })
      : "期限なし";
  const message = (v, bad = false) => {
    const n = $("#toast");
    n.textContent = v;
    n.hidden = false;
    n.classList.toggle("is-error", bad);
    setTimeout(() => (n.hidden = true), 4200);
  };
  const form = (name, fields, label = "作成") =>
    `<form class="platform-form" data-pf="${name}">${fields}<button class="button primary">${label}</button><output aria-live="polite"></output></form>`;
  const card = (title, text, content = "") =>
    `<section class="platform-card"><h3>${esc(title)}</h3><p>${esc(text)}</p>${content}</section>`;
  const blank = (v) => `<p class="platform-empty">${esc(v)}</p>`;
  const parse = (v, label) => {
    try {
      return JSON.parse(v || "{}");
    } catch {
      throw Error(`${label} はJSON形式で入力してください`);
    }
  };
  const env = () => {
    if (!st.scope) return null;
    return (
      A(st.data?.environments).find(
        (x) =>
          x.id === st.scope.environmentId && x.projectId === st.scope.projectId,
      ) || null
    );
  };
  const base = () => {
    const e = env();
    if (!e) throw Error("Canvasで環境を選択してください");
    return {
      environmentId: e.id,
      ...(st.groupId && st.groupId !== e.id ? { groupId: st.groupId } : {}),
    };
  };
  const hasGroup = () => Boolean(env() && st.groupId && st.groupId !== env().id);
  const groupRequired = (feature) =>
    `<section class="platform-requires-group"><h3>${esc(feature)}にはResource Groupが必要です</h3><p>環境内のサービス通信は共有のまま、データ・実行・権限の寿命だけをGroupで管理します。</p><button class="button primary" data-p-action="group">Groupを作成</button></section>`;
  async function request(url, method = "GET", body) {
    const r = await fetch(`/api/v1${url}`, {
      method,
      credentials: "same-origin",
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const raw = await r.text();
    let data = {};
    try {
      data = raw ? JSON.parse(raw) : {};
    } catch {
      data = { message: raw };
    }
    if (!r.ok && r.status !== 202)
      throw Error(data.error || data.message || `HTTP ${r.status}`);
    return { status: r.status, data };
  }
  async function call(domain, action = "list", input = {}, grouped = true) {
    const body = {
      ...(grouped ? base() : { environmentId: env()?.id }),
      ...input,
    };
    const r = await request(`/platform/${domain}/${action}`, "POST", body);
    if (r.status === 202 && r.data.approvalRequired) {
      st.pending = { domain, action, body, approval: r.data.approval };
      approval();
      return null;
    }
    st.cache = {};
    return r.data;
  }
  async function refresh() {
    const epoch = st.epoch,
      scope = st.scope;
    if (!scope) throw Error("Canvasで環境を選択してください");
    const result = await request("/state");
    if (epoch !== st.epoch || scope !== st.scope) return;
    st.data = result.data;
    const e = env();
    if (!e) throw Error("選択した環境が見つかりません");
    const resultGroups = await request("/platform/groups/list", "POST", {
      environmentId: e.id,
    });
    if (epoch !== st.epoch || scope !== st.scope) return;
    st.groups = [
      { id: e.id, name: "環境共通", pinned: true },
      ...A(resultGroups.data.groups),
    ];
    if (!st.groups.some((x) => x.id === st.groupId)) st.groupId = e.id;
  }
  async function list(domain, action = "list", input = {}) {
    const k = `${st.epoch}:${st.tab}:${st.groupId}:${domain}:${action}:${JSON.stringify(input)}`;
    if (st.cache[k]) return st.cache[k];
    st.cache[k] = call(domain, action, input).catch((e) => ({
      __error: e.message,
    }));
    return st.cache[k];
  }
  const opt = (items, selected) =>
    A(items)
      .map(
        (x) =>
          `<option value="${esc(x.id)}" ${x.id === selected ? "selected" : ""}>${esc(x.name || x.id)}</option>`,
      )
      .join("");
  function groupBar() {
    const e = env(),
      g = st.groups.find((x) => x.id === st.groupId);
    return `<section class="platform-group"><div><span>共有プライベートネットワーク</span><strong>${esc(e?.name)}</strong><small>${hasGroup() ? "同じ環境のサービスは、どこからでも名前で参照できます。Groupは寿命と権限の管理単位です。" : "環境共通の設定を表示しています。データや実行を作るにはResource Groupを選択します。"}</small></div><label>Group<select data-p-group>${opt(st.groups, st.groupId)}</select></label><button class="quiet" data-p-action="group">＋ Group</button>${g ? `<small>${g.pinned ? "環境共通" : time(g.expiresAt)}</small>` : ""}</section>`;
  }
  const rows = (items, kind) =>
    A(items).length
      ? `<ul class="platform-list">${A(items)
          .map((x) => {
            const url =
              kind === "sites" && st.data?.sitesUrl && x.urlPath
                ? new URL(x.urlPath, st.data.sitesUrl).toString()
                : null;
            const action =
              kind === "snapshots"
                ? `<button class="quiet" data-p-snapshot="${esc(x.id)}">別Groupへ復元</button>`
                : [
                      "databases",
                      "documents",
                      "buckets",
                      "sites",
                      "queues",
                    ].includes(kind)
                  ? `<button class="quiet" data-p-resource="${esc(kind)}" data-p-id="${esc(x.id)}" data-p-name="${esc(x.name)}" data-p-revision="${esc(x.revision || 1)}">${kind === "queues" ? "選択" : "追加"}</button>`
                  : "";
            return `<li><div><strong>${esc(x.name || x.id)}</strong><small>${esc(x.status || x.id)}</small></div><div>${url ? `<a target="_blank" rel="noreferrer" href="${esc(url)}">公開URL</a>` : ""}${action}</div></li>`;
          })
          .join("")}</ul>`
      : blank("まだありません。");
  async function overview() {
    if (!hasGroup())
      return `${groupBar()}${groupRequired("Snapshot、Capability、Plugin")}`;
    const [snap, grants, plugins] = await Promise.all([
      list("snapshots"),
      list("grants"),
      list("plugins"),
    ]);
    const caps = A(grants.capabilities);
    return `${groupBar()}<div class="platform-shortcuts">${tabs
      .slice(1)
      .map(
        ([id, label]) =>
          `<button data-p-tab="${id}"><strong>${label}</strong><span>${{ data: "DB・Document・Bucket・静的サイト", automation: "Queue・Cron・Mail・Actor", runtime: "Worker・Session・Binding", recovery: "バックアップ・PITR・Snapshot", scale: "公開Webの複製と復帰" }[id]}</span></button>`,
      )
      .join(
        "",
      )}</div>${card("Snapshot", "Groupの状態を保存し、別の新しいGroupに復元できます。", `${rows(snap, "snapshots")}${form("snapshot", `<label>保持<select name="ttl"><option value="86400000">1日</option><option value="604800000">7日</option></select></label>`, "Snapshotを作成")}`)}${card("Capability", "発行したトークンは画面に保存・再表示しません。", `${caps.length ? `<ul class="platform-list">${caps.map((x) => `<li><div><strong>${esc(x.audience)}</strong><small>${esc(A(x.operations).join(", "))} / ${time(x.expiresAt)}</small></div><button class="quiet" data-p-revoke-grant="${esc(x.id)}">無効化</button></li>`).join("")}</ul>` : blank("追加のCapabilityはありません。")}${form("grant", `<label>利用者<input name="audience" placeholder="deploy-bot" required pattern="[a-z][a-z0-9-]{0,62}"></label><label>許可<select name="operation"><option>queues.send</option><option>documents.get</option><option>buckets.get</option></select></label><label>有効時間<select name="hours"><option value="1">1時間</option><option value="24">24時間</option></select></label>`, "発行")}`)}${card("Plugin / MCP", "環境で利用できる拡張を確認します。", plugins.__error ? blank(plugins.__error) : rows(plugins, "plugins"))}`;
  }
  async function data() {
    if (!hasGroup()) return `${groupBar()}${groupRequired("Database、Document、Bucket、Static Site")}`;
    const [db, docs, buckets, sites] = await Promise.all([
      list("databases"),
      list("documents"),
      list("buckets"),
      list("sites"),
    ]);
    const resource = (domain, label, hint) =>
      card(
        label,
        hint,
        `${rows(domain === "databases" ? db : domain === "documents" ? docs : domain === "buckets" ? buckets : sites, domain)}${form("resource", `<input type="hidden" name="domain" value="${domain}"><label>名前<input name="name" placeholder="${domain === "sites" ? "landing" : "app-data"}" required pattern="[a-z][a-z0-9-]{0,62}"></label>`)}`,
      );
    return `${groupBar()}<div class="platform-grid">${resource("databases", "Database", "SQLは型付きの行操作だけで管理します。")}${resource("documents", "Document", "key / JSONの安全な読み書き。")}${resource("buckets", "Bucket", "値をkey単位で扱います。")}${resource("sites", "Static Site", "HTMLを公開して専用URLを開けます。")}</div>`;
  }
  const leases = () =>
    st.leases.size
      ? `<ul class="platform-list">${[...st.leases.values()].map((x) => `<li><div><strong>${esc(x.id.slice(0, 8))}</strong><small>${esc(JSON.stringify(x.body))}</small></div><div><button class="quiet" data-p-msg="ack" data-p-id="${esc(x.id)}">確認</button><button class="quiet" data-p-msg="nack" data-p-id="${esc(x.id)}">戻す</button></div></li>`).join("")}</ul>`
      : "";
  async function automation() {
    const [queues, cron, mail, actors, flows, templates] = await Promise.all([
      list("queues"),
      list("cron"),
      list("mail"),
      list("actors"),
      list("workflows"),
      list("templates"),
    ]);
    const planner = card("AI構成の下書き", "要求からChangeの下書きを作ります。適用や承認は別操作です。", form("ai-proposal", `<label>やりたいこと<textarea name="request" placeholder="QueueとWorkerを使う検証環境を作りたい" required></textarea></label>`, "下書きを作成"));
    return `${groupBar()}<div class="platform-grid">${card("Queue", "送信、受信、確認まで試せます。", `${rows(queues, "queues")}${form("queue", `<label>名前<input name="name" placeholder="jobs" required pattern="[a-z][a-z0-9-]{0,62}"></label>`)}${st.queueId ? `${form("send", `<input type="hidden" name="queueId" value="${esc(st.queueId)}"><label>本文<textarea name="body">{"type":"example"}</textarea></label>`, "送信")}${form("receive", `<input type="hidden" name="queueId" value="${esc(st.queueId)}">`, "1件受信")}${leases()}` : blank("Queueを選択すると送受信できます。")}`)}${card("Cron", "曜日・月・タイムゾーンを含む5項目の式でQueueに送信します。", `${rows(cron, "cron")}${form("cron", `<label>名前<input name="name" placeholder="cleanup" required></label><label>Queue<select name="queueId">${opt(queues, st.queueId)}</select></label><label>cron式<input name="expression" value="*/5 * * * *" required></label><label>タイムゾーン<select name="timezone"><option value="UTC">UTC</option><option value="Asia/Tokyo">Asia/Tokyo</option><option value="America/Los_Angeles">America/Los_Angeles</option></select></label><label>本文<textarea name="body">{}</textarea></label>`)}`)}${card("Mail", "Mailboxの送信状態を確認します。", `${rows(mail, "mail")}${form("mailbox", `<label>名前<input name="name" placeholder="notifications" required></label><label>送信元<input name="allowedFrom" placeholder="noreply@example.com" required type="email"></label><label>受信トークン<input name="inboundToken" required type="password" autocomplete="off"></label>`, "Mailboxを作成")}`)}${card("Actor / Workflow", "状態を持つ処理、開始・待機・再開可能な処理です。", `${rows(actors, "actors")}${form("actor", `<label>名前<input name="name" placeholder="counter" required></label><label>Key<input name="key" value="default" required></label><label>State<textarea name="state">{"count":1}</textarea></label>`, "Actorを呼ぶ")}${rows(flows, "workflows")}${form("workflow", `<label>名前<input name="name" placeholder="sync" required></label><label>Input<textarea name="input">{}</textarea></label><label>最初の処理<select name="stepKind"><option value="complete">完了</option><option value="sleep">待機</option></select></label>`, "Workflowを開始")}`)}${card("Template", "構成の雛形を保存します。", `${rows(templates, "templates")}${form("template", `<label>名前<input name="name" placeholder="web-with-queue" required></label><label>構成(JSON)<textarea name="payload">{"services":[]}</textarea></label>`, "保存")}`)}${planner}</div>`;
  }
  async function runtime() {
    if (!hasGroup()) return `${groupBar()}${groupRequired("Worker、Session、Custom Binding")}`;
    const [workers, sessions, usage, bindings, databases, documents, buckets, tools] =
      await Promise.all([
        list("workers"),
        list("sessions"),
        list("usage"),
        list("bindings"),
        list("databases"),
        list("documents"),
        list("buckets"),
        list("app-tools"),
      ]);
    const resources = A(documents);
    const workerRows = A(workers).length
      ? `<ul class="platform-list">${A(workers)
          .map(
            (x) =>
              `<li><div><strong>${esc(x.name)}</strong><small>${esc(x.status)} / ${time(x.expiresAt)}</small></div><div><button class="quiet" data-p-worker-run="${esc(x.id)}">実行</button><button class="quiet" data-p-worker-stop="${esc(x.id)}">停止</button></div></li>`,
          )
          .join("")}</ul>`
      : blank("Workerはまだありません。");
    const sessionRows = A(sessions).length
      ? `<ul class="platform-list">${A(sessions)
          .map(
            (x) =>
              `<li><div><strong>${esc(x.name)}</strong><small>${esc(x.status)} / ${time(x.expiresAt)}</small></div><div>${x.status === "ready" ? `<button class="quiet" data-p-session-action="start" data-p-id="${esc(x.id)}">開始</button>` : ""}${x.status === "running" ? `<button class="quiet" data-p-session-action="pause" data-p-id="${esc(x.id)}">一時停止</button>` : ""}${x.status === "paused" ? `<button class="quiet" data-p-session-action="resume" data-p-id="${esc(x.id)}">再開</button>` : ""}<button class="quiet" data-p-session-preview="${esc(x.id)}">静的Preview</button>${x.workerId ? `<button class="quiet" data-p-session-dynamic="${esc(x.id)}">動的サイト</button>` : ""}<button class="quiet" data-p-session-sandbox="${esc(x.id)}">Sandbox</button><button class="quiet" data-p-session-file="${esc(x.id)}">ファイル</button><button class="quiet" data-p-session-action="close" data-p-id="${esc(x.id)}">閉じる</button></div></li>`,
          )
          .join("")}</ul>`
      : blank("Sessionはまだありません。");
    const bindingRows = A(bindings).length
      ? `<ul class="platform-list">${A(bindings)
          .map(
            (x) =>
              `<li><div><strong>${esc(x.name)}</strong><small>${esc(x.targetDomain)}.${esc(x.targetAction)} / ${esc(x.status)}</small></div><button class="quiet" data-p-binding-revoke="${esc(x.id)}">無効化</button></li>`,
          )
          .join("")}</ul>`
      : blank("Bindingはまだありません。");
    const toolRows = A(tools).length ? `<ul class="platform-list">${A(tools).map((x) => `<li><div><strong>${esc(x.name)}</strong><small>${esc(x.targetDomain)}.${esc(x.targetAction)} / ${time(x.expiresAt)}</small></div><button class="quiet" data-p-tool-revoke="${esc(x.id)}">無効化</button></li>`).join("")}</ul>` : blank("Application Toolはまだありません。");
    const toolCard = card("Application Tool", "このWorkerだけが呼べる、読み取り専用の名前付き操作です。", resources.length && A(workers).length ? `${toolRows}${form("app-tool", `<label>名前<input name="name" placeholder="guild-read" required pattern="[a-z][a-z0-9-]{0,62}"></label><label>Worker<select name="workerId">${opt(workers)}</select></label><label>対象Document<select name="targetResourceId">${opt(resources)}</select></label><label>有効時間<select name="expires"><option value="3600">1時間</option><option value="86400">24時間</option></select></label>`, "読むToolを登録")}` : `${toolRows}${blank("先にWorkerとDocumentを作成してください。")}`);
    return `${groupBar()}<div class="platform-grid">${card("Worker", "信頼したコードだけを、期限付きで隔離実行します。関数全体を入力してください。", `${workerRows}${form("worker", `<label>名前<input name="name" placeholder="hello-worker" required></label><label>コード<textarea name="code">async (input) => ({ message: "hello", input })</textarea></label><label>有効時間<select name="expires"><option value="3600">1時間</option><option value="86400">24時間</option></select></label>`, "登録")}`)}${card("Session", "テスト用の実行状態、ファイル、Sandbox、Previewを管理します。", `${sessionRows}${form("session", `<label>名前<input name="name" placeholder="test-run" required></label><label>Worker<select name="workerId"><option value="">なし</option>${opt(workers)}</select></label>`, "Sessionを作成")}`)}${card("Binding", "WorkerからDocumentの決めた操作だけを実行します。URLや資格情報は指定できません。", resources.length && A(workers).length ? `${bindingRows}${form("binding", `<label>名前<input name="name" placeholder="profiles-read" required></label><label>Worker<select name="workerId">${opt(workers)}</select></label><label>対象Document<select name="targetResourceId">${opt(resources)}</select></label><label>許可<select name="target"><option value="documents.get">読む</option><option value="documents.put">書く</option></select></label>`, "Bindingを作成")}` : `${bindingRows}${blank("先にWorkerとDocumentを作成してください。")}`)}${toolCard}${card("使用量", "このGroupの実行結果です。", usage.__error ? blank(usage.__error) : `<dl class="platform-metrics"><div><dt>実行</dt><dd>${esc(usage.runs || 0)}</dd></div><div><dt>成功</dt><dd>${esc(usage.succeeded || 0)}</dd></div><div><dt>時間</dt><dd>${esc(usage.durationMs || 0)}ms</dd></div></dl>`)}</div>`;
  }
  async function recovery() {
    const [policies, pitr, snap] = await Promise.all([
      list("policies"),
      list("pitr"),
      hasGroup() ? list("snapshots") : Promise.resolve([]),
    ]);
    const pg = A(st.data?.resources).filter(
      (x) => x.environmentId === env()?.id && x.type === "postgresql",
    );
    const baselines = A(pitr?.baselines);
    const restores = A(pitr?.restores);
    const pitrContent = pitr.__error
      ? blank("この環境ではPITRを利用できません。")
      : `${baselines.length ? `<ul class="platform-list">${baselines.map((item) => `<li><div><strong>${esc(pg.find((resource) => resource.id === item.resourceId)?.name || item.resourceId)}</strong><small>${esc(item.status)} / ${time(item.createdAt)}</small></div></li>`).join("")}</ul>` : blank("PITR baselineはまだありません。")}${pg.length ? form("pitr-baseline", `<label>PostgreSQL<select name="resourceId">${opt(pg)}</select></label>`, "Baselineを作成") : ""}${baselines.some((item) => item.status === "succeeded") ? form("pitr-restore", `<label>Baseline<select name="baselineId">${opt(baselines.filter((item) => item.status === "succeeded"))}</select></label><label>復元時刻<input name="targetTime" type="datetime-local" required></label><label>新しい環境名<input name="environmentName" placeholder="restore-2026-12-12" required></label>`, "別環境へ復元") : ""}${restores.length ? `<ul class="platform-list">${restores.map((item) => `<li><div><strong>${esc(item.targetEnvironmentName)}</strong><small>${esc(item.status)} / ${esc(item.targetTime)}</small></div></li>`).join("")}</ul>` : ""}`;
    const snapshotContent = hasGroup()
      ? card("Snapshot", "別の新しいGroupだけに復元できます。", rows(snap, "snapshots"))
      : groupRequired("Snapshot");
    return `${groupBar()}<div class="platform-grid">${card("バックアップ", "PostgreSQLのスケジュール、世代数、オフサイトコピーを設定します。", `${rows(policies, "policies")}${pg.length ? form("policy", `<label>PostgreSQL<select name="resourceId">${opt(pg)}</select></label><label>間隔<select name="interval"><option value="60">1時間</option><option value="360">6時間</option><option value="1440">毎日</option></select></label><label>保持<input type="number" name="retain" value="7" min="1"></label><label><input type="checkbox" name="offsite"> オフサイトコピー</label>`, "保存") : blank("PostgreSQLを作成すると保護できます。")}`)}${card("PITR", "指定時点の復元は別の環境にだけ作成されます。", pitrContent)}${snapshotContent}</div>`;
  }
  async function scale() {
    const [policies] = await Promise.all([list("scale")]);
    const web = A(st.data?.services).filter(
      (x) => x.environmentId === env()?.id && x.kind === "web",
    );
    return `${groupBar()}<div class="platform-grid">${card("Public Web", "公開Webだけを複製・アイドル復帰の対象にします。", web.length ? `<ul class="platform-list">${web.map((x) => `<li><div><strong>${esc(x.name)}</strong><small>${esc(x.status || x.desired || "")}</small></div><button class="quiet" data-p-scale="${esc(x.id)}">設定</button></li>`).join("")}</ul>` : blank("公開Webサービスがありません。"))}${card("現在の設定", "0 replicaにする場合はアイドル復帰時間が必要です。", rows(policies, "scale"))}</div>`;
  }
  const pages = { overview, data, automation, runtime, recovery, scale };
  function shell() {
    return `<aside id="platform-drawer" class="platform-drawer" aria-label="環境の運用" hidden><header><div><small>APPLICATION OPERATIONS</small><h2>環境を運用</h2></div><button class="quiet" data-p-close aria-label="閉じる">×</button></header><nav>${tabs.map(([id, label]) => `<button class="${id === st.tab ? "active" : ""}" data-p-tab="${id}">${label}</button>`).join("")}</nav><div class="platform-body">${blank("読み込み中…")}</div></aside><div id="platform-shade" class="platform-shade" hidden></div><div id="platform-modal" class="platform-modal-backdrop" hidden></div>`;
  }
  async function render() {
    const drawer = $("#platform-drawer");
    if (!drawer || drawer.hidden) return;
    const epoch = st.epoch;
    $("nav", drawer).innerHTML = tabs
      .map(
        ([id, label]) =>
          `<button class="${id === st.tab ? "active" : ""}" data-p-tab="${id}">${label}</button>`,
      )
      .join("");
    const target = $(".platform-body", drawer);
    target.innerHTML = blank("読み込み中…");
    try {
      const html = await pages[st.tab]();
      if (epoch === st.epoch) target.innerHTML = html;
    } catch (e) {
      if (epoch === st.epoch)
        target.innerHTML = `<div class="platform-error"><strong>読み込めませんでした</strong><p>${esc(e.message)}</p><button class="button" data-p-reload>再試行</button></div>`;
    }
  }
  let returnFocus = null;
  const close = () => {
    $("#platform-drawer").hidden = true;
    $("#platform-shade").hidden = true;
    returnFocus?.focus?.();
    returnFocus = null;
  };
  async function open() {
    returnFocus = document.activeElement;
    $("#platform-drawer").hidden = false;
    $("#platform-shade").hidden = false;
    await refresh();
    await render();
    $("[data-p-close]", $("#platform-drawer"))?.focus();
  }
  function dialog(html) {
    const n = $("#platform-modal");
    n.innerHTML = `<section class="platform-modal" role="dialog" aria-modal="true">${html}</section>`;
    n.hidden = false;
    $("input,select,textarea,button", n)?.focus();
  }
  function closeDialog() {
    $("#platform-modal").hidden = true;
    st.pending = null;
  }
  function approval() {
    const x = st.pending;
    dialog(
      `<h2>変更を確認</h2><p>この操作を${time(x.approval.expiresAt)}までに承認します。内容は承認後に変更できません。</p><div class="platform-actions"><button class="quiet" data-p-dialog-close>戻る</button><button class="button primary" data-p-approve>承認して実行</button></div>`,
    );
  }
  function resource(button) {
    const kind = button.dataset.pResource,
      id = button.dataset.pId,
      name = button.dataset.pName,
      revision = button.dataset.pRevision;
    const hidden = `<input type="hidden" name="domain" value="${esc(kind)}"><input type="hidden" name="resourceId" value="${esc(id)}">`;
    if (kind === "sites")
      return dialog(
        `<h2>${esc(name)} を公開</h2>${form("publish", `${hidden}<input type="hidden" name="revision" value="${esc(revision)}"><label>HTML<textarea name="html" rows="10"><!doctype html><title>${esc(name)}</title><main><h1>Hello from Knotplane</h1></main></textarea></label>`, "公開")}<button class="quiet" data-p-dialog-close>閉じる</button>`,
      );
    if (kind === "databases")
      return dialog(
        `<h2>${esc(name)} に行を追加</h2>${form("db-insert", `${hidden}<label>ID<input name="id" value="note-1" required></label><label>Kind<input name="kind" value="note"></label><label>値(JSON)<textarea name="value">{"text":"hello"}</textarea></label><input type="hidden" name="expectedRevision" value="0">`, "追加")}<button class="quiet" data-p-dialog-close>閉じる</button>`,
      );
    if (kind === "buckets")
      return dialog(
        `<h2>${esc(name)} に追加</h2>${form("bucket-put", `${hidden}<label>Key<input name="key" value="example.txt"></label><label>本文<textarea name="content">hello</textarea></label><label>Content-Type<input name="contentType" value="text/plain; charset=utf-8"></label><input type="hidden" name="expectedRevision" value="0">`, "保存")}<button class="quiet" data-p-dialog-close>閉じる</button>`,
      );
    dialog(
      `<h2>${esc(name)} に追加</h2>${form("put", `${hidden}<label>Key<input name="key" value="example"></label><label>値(JSON)<textarea name="value">{"message":"hello"}</textarea></label><input type="hidden" name="expectedRevision" value="0">`, "保存")}<button class="quiet" data-p-dialog-close>閉じる</button>`,
    );
  }
  function newGroup() {
    dialog(
      `<h2>Groupを作成</h2><p>通信を分けるのではなく、寿命と権限を管理するためのまとまりです。</p>${form("group", `<label>名前<input name="name" placeholder="experiment" required></label><label>有効期間<select name="ttl"><option value="86400000">1日</option><option value="604800000">7日</option><option value="never">期限なし</option></select></label>`, "作成")}<button class="quiet" data-p-dialog-close>閉じる</button>`,
    );
  }
  function scaling(id) {
    dialog(
      `<h2>公開Webのスケール</h2>${form("scale", `<input type="hidden" name="serviceId" value="${esc(id)}"><label>開始レプリカ<input name="replicas" type="number" min="0" value="1"></label><label>最小レプリカ<input name="minReplicas" type="number" min="0" value="0"></label><label>最大レプリカ<input name="maxReplicas" type="number" min="0" value="1"></label><label>アイドル復帰まで(秒)<input name="idle" type="number" min="30" value="300"></label><label>起動待機(秒)<input name="wakeTimeout" type="number" min="1" max="120" value="30"></label><label>同時復帰上限<input name="wakeConcurrency" type="number" min="1" max="64" value="16"></label>`, "保存")}<button class="quiet" data-p-dialog-close>閉じる</button>`,
    );
  }
  function restoreSnapshot(id) {
    const targets = st.groups.filter(
      (group) => group.id !== st.groupId && group.id !== env()?.id,
    );
    dialog(
      `<h2>Snapshotを復元</h2><p>現在のGroupへは戻せません。新しい空のGroupを選びます。</p>${targets.length ? form("snapshot-restore", `<input type="hidden" name="snapshotId" value="${esc(id)}"><label>復元先 Group<select name="targetGroupId">${opt(targets)}</select></label>`, "承認へ進む") : blank("先に復元先の新しいGroupを作成してください。")}<button class="quiet" data-p-dialog-close>閉じる</button>`,
    );
  }
  function previewSession(id) {
    dialog(
      `<h2>Session Preview</h2><p>このHTMLだけを一時的な公開サイトとして開きます。Sessionを閉じるとPreviewも閉じます。</p>${form("session-preview", `<input type="hidden" name="sessionId" value="${esc(id)}"><label>HTML<textarea name="html" rows="10"><!doctype html><title>Session preview</title><main><h1>Hello from Knotplane</h1></main></textarea></label>`, "Previewを公開")}<button class="quiet" data-p-dialog-close>閉じる</button>`,
    );
  }
  function publishDynamicSession(id) {
    dialog(
      `<h2>動的サイトを公開</h2><p>このSessionの信頼済みWorkerを、期限付きの公開URLで実行します。URLのパスだけが入力として渡され、Cookie、認証情報、Binding、ネットワークは渡りません。</p>${form("session-dynamic", `<input type="hidden" name="sessionId" value="${esc(id)}"><label>実行上限<select name="timeoutMs"><option value="1000">1秒</option><option value="3000" selected>3秒</option><option value="5000">5秒</option></select></label><label>同時実行<select name="maxConcurrent"><option value="1">1件</option><option value="2">2件</option><option value="4">4件</option></select></label>`, "公開URLを作成")}<button class="quiet" data-p-dialog-close>閉じる</button>`,
    );
  }
  function editSessionFile(id) {
    dialog(
      `<h2>Session ファイル</h2>${form("session-file", `<input type="hidden" name="sessionId" value="${esc(id)}"><label>Path<input name="path" value="index.html" required></label><label>内容<textarea name="content" rows="10"><!doctype html><main><h1>Hello from session</h1></main></textarea></label>`, "保存")}<button class="quiet" data-p-dialog-close>閉じる</button>`,
    );
  }
  function sandboxSession(id) {
    dialog(
      `<h2>Sandboxで検証</h2><p>Session内のファイルをネットワークなしの一時コンテナで実行します。成果物がなければ空欄のままテストだけ実行できます。</p>${form("session-sandbox", `<input type="hidden" name="sessionId" value="${esc(id)}"><label>実行<select name="command"><option value="test">npm run test</option><option value="build">npm run build</option><option value="node-test">node --test test.mjs</option></select></label><label>成果物のパス <span>任意</span><input name="artifact" value="index.html" pattern="[A-Za-z0-9][A-Za-z0-9._/-]{0,159}"></label><label>制限時間<select name="timeoutMs"><option value="10000">10秒</option><option value="30000" selected>30秒</option><option value="60000">60秒</option></select></label>`, "Sandboxを実行")}<button class="quiet" data-p-dialog-close>閉じる</button>`,
    );
  }
  async function submit(f) {
    const o = Object.fromEntries(new FormData(f));
    const out = $("output", f);
    try {
      if (out) out.textContent = "処理中…";
      let r;
      if (f.dataset.pf === "group")
        r = await call(
          "groups",
          "create",
          {
            name: o.name,
            expiresAt: o.ttl === "never" ? null : Date.now() + Number(o.ttl),
          },
          false,
        );
      if (f.dataset.pf === "group" && r?.id) st.groupId = r.id;
      if (f.dataset.pf === "resource")
        r = await call(o.domain, "create", { name: o.name });
      if (f.dataset.pf === "put")
        r = await call(o.domain, "put", {
          resourceId: o.resourceId,
          key: o.key,
          value: parse(o.value, "値"),
          expectedRevision: Number(o.expectedRevision),
        });
      if (f.dataset.pf === "bucket-put")
        r = await call("buckets", "put", {
          resourceId: o.resourceId,
          key: o.key,
          base64: code(o.content),
          contentType: o.contentType,
          expectedRevision: Number(o.expectedRevision),
        });
      if (f.dataset.pf === "db-insert")
        r = await call("databases", "insert", {
          resourceId: o.resourceId,
          id: o.id,
          kind: o.kind,
          value: parse(o.value, "値"),
          expectedRevision: Number(o.expectedRevision),
        });
      if (f.dataset.pf === "publish")
        r = await call("sites", "publish", {
          resourceId: o.resourceId,
          expectedRevision: Number(o.revision),
          files: { "index.html": code(o.html) },
        });
      if (f.dataset.pf === "queue")
        r = await call("queues", "create", { name: o.name });
      if (f.dataset.pf === "send")
        r = await call("queues", "send", {
          queueId: o.queueId,
          body: parse(o.body, "本文"),
          idempotencyKey: crypto.randomUUID(),
        });
      if (f.dataset.pf === "receive") {
        const got = await call("queues", "receive", {
          queueId: o.queueId,
          limit: 1,
        });
        A(got).forEach((x) =>
          st.leases.set(x.id, { ...x, queueId: o.queueId }),
        );
        r = {};
      }
      if (f.dataset.pf === "cron")
        r = await call("cron", "create", {
          name: o.name,
          queueId: o.queueId,
          expression: o.expression,
          timezone: o.timezone,
          body: parse(o.body, "本文"),
        });
      if (f.dataset.pf === "mailbox")
        r = await call("mail", "create", {
          name: o.name,
          allowedFrom: [o.allowedFrom],
          inboundToken: o.inboundToken,
        });
      if (f.dataset.pf === "actor")
        r = await call("actors", "call", {
          name: o.name,
          key: o.key,
          state: parse(o.state, "State"),
        });
      if (f.dataset.pf === "workflow")
        r = await call("workflows", "start", {
          name: o.name,
          input: parse(o.input, "Input"),
          steps: [{ kind: o.stepKind }],
        });
      if (f.dataset.pf === "template")
        r = await call("templates", "create", {
          name: o.name,
          payload: parse(o.payload, "構成"),
        });
      if (f.dataset.pf === "worker")
        r = await call("workers", "create", {
          name: o.name,
          trusted: true,
          code: code(o.code),
          expiresInSeconds: Number(o.expires),
        });
      if (f.dataset.pf === "session")
        r = await call("sessions", "create", {
          name: o.name,
          ...(o.workerId ? { workerId: o.workerId } : {}),
        });
      if (f.dataset.pf === "binding") {
        const [targetDomain, targetAction] = o.target.split(".");
        r = await call("bindings", "create", {
          name: o.name,
          workerId: o.workerId,
          targetDomain,
          targetAction,
          targetResourceId: o.targetResourceId,
        });
      }
      if (f.dataset.pf === "app-tool")
        r = await call("app-tools", "create", {
          name: o.name,
          workerId: o.workerId,
          targetDomain: "documents",
          targetAction: "get",
          targetResourceId: o.targetResourceId,
          expiresAt: Date.now() + Number(o.expires) * 1000,
        });
      if (f.dataset.pf === "policy")
        r = await call("policies", "upsert", {
          resourceId: o.resourceId,
          intervalMinutes: Number(o.interval),
          retainCount: Number(o.retain),
          offsiteCopy: o.offsite === "on",
        });
      if (f.dataset.pf === "snapshot")
        r = await call("snapshots", "create", { ttlMs: Number(o.ttl) });
      if (f.dataset.pf === "snapshot-restore")
        r = await call("snapshots", "restore", {
          snapshotId: o.snapshotId,
          targetGroupId: o.targetGroupId,
        });
      if (f.dataset.pf === "grant") {
        r = await call("grants", "issue", {
          audience: o.audience,
          operations: [o.operation],
          expiresAt: Date.now() + Number(o.hours) * 3600000,
        });
        if (r?.token) {
          const token = r.token;
          delete r.token;
          dialog(
            `<h2>Capabilityを発行しました</h2><p>このトークンは今回だけ表示します。安全な場所にコピーしてください。</p><textarea class="platform-token" readonly>${esc(token)}</textarea><div class="platform-actions"><button class="button primary" data-p-dialog-close>コピー済み</button></div>`,
          );
          return;
        }
      }
      if (f.dataset.pf === "scale")
        r = await call("scale", "configure", {
          serviceId: o.serviceId,
          replicas: Number(o.replicas),
          minReplicas: Number(o.minReplicas),
          maxReplicas: Number(o.maxReplicas),
          idleMs: Number(o.idle) * 1000,
          wakeTimeoutMs: Number(o.wakeTimeout) * 1000,
          wakeConcurrency: Number(o.wakeConcurrency),
        });
      if (f.dataset.pf === "ai-proposal")
        r = await call("mcp", "ai_propose", { request: o.request });
      if (f.dataset.pf === "session-preview") {
        r = await call("sessions", "preview", {
          sessionId: o.sessionId,
          html: o.html,
        });
        const url =
          st.data?.sitesUrl && r?.urlPath
            ? new URL(r.urlPath, st.data.sitesUrl).toString()
            : null;
        if (!url)
          throw Error(
            "Preview URLを構成できません。Sites originを確認してください。",
          );
        window.open(url, "_blank", "noopener,noreferrer");
      }
      if (f.dataset.pf === "session-dynamic") {
        r = await call("sessions", "publishDynamic", {
          sessionId: o.sessionId,
          timeoutMs: Number(o.timeoutMs),
          maxConcurrent: Number(o.maxConcurrent),
        });
        const url =
          st.data?.sitesUrl && r?.urlPath
            ? new URL(r.urlPath, st.data.sitesUrl).toString()
            : null;
        if (!url) throw Error("動的サイトURLを構成できません。Sites originを確認してください。");
        window.open(url, "_blank", "noopener,noreferrer");
      }
      if (f.dataset.pf === "session-file")
        r = await call("sessions", "files", {
          sessionId: o.sessionId,
          fileAction: "write",
          path: o.path,
          content: o.content,
          expectedRevision: 0,
        });
      if (f.dataset.pf === "session-sandbox") {
        const commands = { test: ["npm", "run", "test"], build: ["npm", "run", "build"], "node-test": ["node", "--test", "test.mjs"] };
        r = await call("sessions", "sandbox", {
          sessionId: o.sessionId,
          command: commands[o.command],
          artifacts: o.artifact.trim() ? [o.artifact.trim()] : [],
          timeoutMs: Number(o.timeoutMs),
        });
        const artifacts = A(r?.output?.artifacts).filter((path) => typeof path === "string");
        const preview = artifacts.includes("index.html") ? `<button class="button primary" data-p-sandbox-preview="${esc(o.sessionId)}" data-p-preview-paths="${esc(artifacts.join(","))}">成果物をPreview</button>` : "";
        const summary = `<p>${esc(r?.status || "unknown")} / ${esc(r?.durationMs || 0)}ms${r?.error ? ` / ${esc(r.error)}` : ""}</p>`;
        dialog(`<h2>Sandboxの実行結果</h2>${summary}<pre class="platform-result">${esc(JSON.stringify(r?.output || r, null, 2))}</pre>${preview}<button class="quiet" data-p-sandbox-refresh>使用量を更新</button><button class="quiet" data-p-dialog-close>閉じる</button>`);
        return;
      }
      if (f.dataset.pf === "pitr-baseline")
        r = await call("pitr", "create-baseline", { resourceId: o.resourceId });
      if (f.dataset.pf === "pitr-restore")
        r = await call("pitr", "restore", {
          baselineId: o.baselineId,
          targetTime: new Date(o.targetTime).toISOString(),
          environmentName: o.environmentName,
        });
      if (r === null) return;
      message("保存しました");
      closeDialog();
      await refresh();
      render();
    } catch (e) {
      if (out) out.textContent = e.message;
      else message(e.message, true);
    }
  }
  async function click(e) {
    const b = e.target.closest("button,a");
    if (!b) return;
    if (b.matches("[data-p-open]")) {
      e.preventDefault();
      return open();
    }
    if (b.matches("[data-p-close],#platform-shade")) return close();
    if (b.id === "platform-modal") return closeDialog();
    if (b.matches("[data-p-dialog-close]")) return closeDialog();
    if (b.dataset.pTab) {
      st.tab = b.dataset.pTab;
      return render();
    }
    if (b.matches("[data-p-reload]")) {
      st.cache = {};
      return render();
    }
    if (b.dataset.pResource === "queues") {
      st.queueId = b.dataset.pId;
      return render();
    }
    if (b.dataset.pResource) return resource(b);
    if (b.dataset.pScale) return scaling(b.dataset.pScale);
    if (b.dataset.pSnapshot) return restoreSnapshot(b.dataset.pSnapshot);
    if (b.dataset.pSessionPreview)
      return previewSession(b.dataset.pSessionPreview);
    if (b.dataset.pSessionDynamic)
      return publishDynamicSession(b.dataset.pSessionDynamic);
    if (b.dataset.pSessionFile) return editSessionFile(b.dataset.pSessionFile);
    if (b.dataset.pSessionSandbox) return sandboxSession(b.dataset.pSessionSandbox);
    if (b.dataset.pSandboxPreview) {
      try {
        const paths = String(b.dataset.pPreviewPaths || "").split(",").filter((path) => /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/.test(path));
        if (!paths.includes("index.html")) throw Error("index.htmlの成果物が必要です");
        const result = await call("sessions", "preview", { sessionId: b.dataset.pSandboxPreview, paths });
        const url = st.data?.sitesUrl && result?.urlPath ? new URL(result.urlPath, st.data.sitesUrl).toString() : null;
        if (!url) throw Error("Preview URLを構成できません。Sites originを確認してください。");
        window.open(url, "_blank", "noopener,noreferrer");
      } catch (err) { message(err.message, true); }
      return;
    }
    if (b.dataset.pSandboxRefresh) {
      closeDialog();
      await refresh();
      return render();
    }
    if (b.dataset.pAction === "group") return newGroup();
    try {
      if (b.dataset.pApprove) {
        const x = st.pending;
        await request(`/platform/${x.domain}/${x.action}`, "POST", {
          ...x.body,
          approval: { id: x.approval.id, specHash: x.approval.specHash },
        });
        message("変更を適用しました");
        closeDialog();
        await refresh();
        return render();
      }
      if (b.dataset.pMsg) {
        const x = st.leases.get(b.dataset.pId);
        if (!x) throw Error("受信期限が切れました");
        await call("queues", b.dataset.pMsg, {
          queueId: x.queueId,
          messageId: x.id,
          leaseToken: x.leaseToken,
        });
        st.leases.delete(x.id);
        message(
          b.dataset.pMsg === "ack" ? "確認しました" : "Queueへ戻しました",
        );
        return render();
      }
      if (b.dataset.pRevokeGrant) {
        await call("grants", "revoke", { id: b.dataset.pRevokeGrant });
        message("Capabilityを無効化しました");
        return render();
      }
      if (b.dataset.pWorkerRun) {
        const result = await call("workers", "run", {
          workerId: b.dataset.pWorkerRun,
          input: {},
          idempotencyKey: crypto.randomUUID(),
        });
        dialog(
          `<h2>Workerの実行結果</h2><pre class="platform-result">${esc(JSON.stringify(result, null, 2))}</pre><button class="button primary" data-p-dialog-close>閉じる</button>`,
        );
        return render();
      }
      if (b.dataset.pWorkerStop) {
        await call("workers", "stop", { workerId: b.dataset.pWorkerStop });
        message("Workerを停止しました");
        return render();
      }
      if (b.dataset.pBindingRevoke) {
        await call("bindings", "revoke", {
          bindingId: b.dataset.pBindingRevoke,
        });
        message("Bindingを無効化しました");
        return render();
      }
      if (b.dataset.pToolRevoke) {
        await call("app-tools", "revoke", { toolId: b.dataset.pToolRevoke });
        message("Application Toolを無効化しました");
        return render();
      }
      if (b.dataset.pSessionAction) {
        await call("sessions", b.dataset.pSessionAction, {
          sessionId: b.dataset.pId,
        });
        message("Sessionを更新しました");
        return render();
      }
    } catch (err) {
      message(err.message, true);
    }
  }
  function setup() {
    document.body.insertAdjacentHTML("beforeend", shell());
    const mountOpenButton = () => {
      const actions = $("#environment-actions");
      if (!actions || actions.querySelector("[data-p-open]")) return;
      actions.insertAdjacentHTML(
        "afterbegin",
        '<button class="quiet platform-open" type="button" data-p-open aria-haspopup="dialog">運用</button>',
      );
    };
    mountOpenButton();
    window.addEventListener("knotplane:scope", (e) => {
      const d = e.detail;
      const next =
        d?.projectId && d?.environmentId
          ? { projectId: d.projectId, environmentId: d.environmentId }
          : null;
      mountOpenButton();
      if (
        next?.projectId === st.scope?.projectId &&
        next?.environmentId === st.scope?.environmentId
      )
        return;
      st.scope = next;
      st.epoch++;
      st.data = null;
      st.groups = [];
      st.groupId = null;
      st.cache = {};
      st.leases.clear();
      st.pending = null;
      if (!$("#platform-modal").hidden) closeDialog();
      if (!$("#platform-drawer").hidden && next) void open();
    });
    document.addEventListener("click", click);
    document.addEventListener("change", (e) => {
      if (e.target.matches("[data-p-group]")) {
        st.groupId = e.target.value;
        st.cache = {};
        render();
      }
    });
    document.addEventListener("submit", (e) => {
      const f = e.target.closest("form[data-pf]");
      if (f) {
        e.preventDefault();
        submit(f);
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (!$("#platform-modal").hidden) closeDialog();
        else close();
      }
    });
  }
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", setup);
  else setup();
})();
