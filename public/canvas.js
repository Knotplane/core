/* Interactive service canvas.  Kept framework-free so Control can use it on a
 * local machine as well as inside the packaged desktop control plane. */
(() => {
  const SVG = "http://www.w3.org/2000/svg";
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const safeKey = (value) => String(value || "").replace(/[^a-z0-9_-]/gi, "_");
  const byId = (items, id) => (items || []).find((item) => item.id === id);
  const svg = (name, attrs = {}) => {
    const node = document.createElementNS(SVG, name);
    Object.entries(attrs).forEach(([key, value]) => node.setAttribute(key, String(value)));
    return node;
  };
  const icon = (item, isResource) => {
    const type = isResource ? item.type : item.kind;
    if (type === "postgresql") return '<svg viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="12" cy="5.2" rx="6.6" ry="2.7"/><path d="M5.4 5.2v6.7c0 1.5 3 2.7 6.6 2.7s6.6-1.2 6.6-2.7V5.2M5.4 11.9v6.7c0 1.5 3 2.7 6.6 2.7s6.6-1.2 6.6-2.7v-6.7"/></svg>';
    if (type === "valkey" || type === "redis") return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.2 6.1h13.6v3.2H5.2zM4 10.4h16v3.2H4zM5.2 14.7h13.6v3.2H5.2z"/><path d="M8 7.7h.1M8 12h.1M8 16.3h.1M11 7.7h5M11 12h5M11 16.3h5"/></svg>';
    if (type === "bucket" || type === "storage") return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 7.5h15l-1.1 11H5.6l-1.1-11ZM8 7.5l.9-2h6.2l.9 2M9.2 11.5h5.6"/></svg>';
    if (type === "microdb" || type === "document") return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3.8h8.2L18 7.6v12.6H6zM14 3.8v4h4M9 12h6M9 15.5h4"/></svg>';
    if (type === "bot") return '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="7" width="14" height="11" rx="3"/><path d="M12 3.5V7M8.5 12h.01M15.5 12h.01M9 15h6"/></svg>';
    if (item.domains?.length) return '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7.5"/><path d="M4.5 12h15M12 4.5c2.2 2.1 3.2 4.6 3.2 7.5S14.2 17.4 12 19.5c-2.2-2.1-3.2-4.6-3.2-7.5S9.8 6.6 12 4.5Z"/></svg>';
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5-5 7 5 7M15 5l5 7-5 7M13.5 4 10.5 20"/></svg>';
  };
  const githubIcon = () => '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.5 19.4c-4 .8-4-2-5.6-2.5M14 21v-3.1c0-.9.1-1.4-.4-2 2.8-.3 5.7-1.4 5.7-6.3a4.9 4.9 0 0 0-1.3-3.4c.1-.3.6-1.6-.1-3.4 0 0-1.1-.4-3.5 1.3a12 12 0 0 0-6.4 0C5.6 2.4 4.5 2.8 4.5 2.8c-.7 1.8-.2 3.1-.1 3.4A4.9 4.9 0 0 0 3.1 9.6c0 4.9 2.9 6 5.7 6.3-.5.5-.5 1.1-.4 2V21"/></svg>';
  const groupIcon = (kind) => kind === "public"
    ? '<svg class="kp-group-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.4"/><path d="M2.6 8h10.8M8 2.6c1.6 1.5 2.3 3.3 2.3 5.4S9.6 11.9 8 13.4C6.4 11.9 5.7 10.1 5.7 8S6.4 4.1 8 2.6Z"/></svg>'
    : '<svg class="kp-group-icon" viewBox="0 0 16 16" aria-hidden="true"><ellipse cx="8" cy="4.1" rx="4.7" ry="1.8"/><path d="M3.3 4.1v4.2c0 1 2.1 1.8 4.7 1.8s4.7-.8 4.7-1.8V4.1M3.3 8.3v3.6c0 1 2.1 1.8 4.7 1.8s4.7-.8 4.7-1.8V8.3"/></svg>';
  const stateIcon = (item) => {
    const state = String(item.state || "").toLowerCase();
    if (["running", "ready", "active"].includes(state)) return '<svg class="kp-node-state-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.8"/><path d="m5.1 8.1 1.8 1.8 4-4"/></svg>';
    if (state === "failed") return '<svg class="kp-node-state-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="m8 2.1 6 10.4a1 1 0 0 1-.9 1.4H2.9a1 1 0 0 1-.9-1.4L8 2.1Z"/><path d="M8 5.5v3.6M8 11.4h.01"/></svg>';
    if (["stopped", "paused"].includes(state)) return '<svg class="kp-node-state-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.8"/><path d="M6.3 5.5v5M9.7 5.5v5"/></svg>';
    return '<svg class="kp-node-state-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.8"/><path d="M8 4.8V8l2.2 1.4"/></svg>';
  };
  const resourceLabel = (item) => item.type === "postgresql" ? "PostgreSQL" : item.type === "valkey" ? "Redis互換（Valkey）" : item.type || "Resource";
  const serviceLabel = (item) => item.kind === "bot" ? "Worker" : item.kind === "web" ? "Web service" : item.kind || "Service";
  const stateLabel = (item) => ({ running: "Running", ready: "Ready", active: "Active", pending: "Deploying", failed: "Failed", stopped: "Stopped" })[item.state] || item.state || "Ready";

  function create(root, callbacks = {}) {
    const graph = {
      environmentId: null, ignoreClickUntil: 0,
      services: [], resources: [], selectedId: null, connectFromId: null, draftedIds: [], sourceEnvironmentId: null,
      scale: 1, x: 0, y: 0, positions: new Map(), dragging: null, panning: null, connecting: null, history: [], future: [], raf: 0, painted: false, topology: "", layoutMode: null, autoFit: true, viewport: { width: 0, height: 0 },
    };
    root.classList.add("knotplane-canvas");
    root.replaceChildren();
    const scene = document.createElement("div"); scene.className = "kp-canvas-scene";
    const groups = document.createElement("div"); groups.className = "kp-canvas-groups";
    const lines = svg("svg", { id: "graph-lines", role: "group", "aria-label": "サービス間の接続" });
    const nodes = document.createElement("div"); nodes.id = "graph-nodes"; nodes.className = "kp-canvas-nodes";
    const empty = document.createElement("div"); empty.className = "kp-canvas-empty";
    const emptyTitle = document.createElement("strong"); emptyTitle.textContent = "最初のサービスを置く";
    const emptyCopy = document.createElement("span"); emptyCopy.textContent = "サービス、データベース、キャッシュを同じネットワークに追加できます。";
    const emptyButton = document.createElement("button"); emptyButton.type = "button"; emptyButton.className = "kp-empty-button"; emptyButton.textContent = "＋ 作成";
    emptyButton.addEventListener("click", () => callbacks.onCreate?.(canvasPoint(root.clientWidth / 2, root.clientHeight / 2)));
    empty.append(emptyTitle, emptyCopy, emptyButton);
    scene.append(groups, lines, nodes); root.append(scene, empty);
    const controls = document.createElement("div"); controls.className = "kp-canvas-controls";
    const control = (label, action, title, iconMarkup) => { const button = document.createElement("button"); button.type = "button"; button.innerHTML = iconMarkup || label; button.title = title; button.setAttribute("aria-label", title); button.addEventListener("click", action); controls.append(button); return button; };
    control("−", () => zoomBy(.84), "縮小");
    const zoomText = document.createElement("output"); zoomText.className = "kp-canvas-zoom"; controls.append(zoomText);
    control("＋", () => zoomBy(1.19), "拡大");
    control("", fit, "全体を表示", '<svg viewBox="0 0 18 18" aria-hidden="true"><path d="M2.5 6V2.5H6M12 2.5h3.5V6M15.5 12v3.5H12M6 15.5H2.5V12"/></svg>');
    control("", () => applyHistory(graph.history, graph.future), "元に戻す", '<svg viewBox="0 0 18 18" aria-hidden="true"><path d="M7 5 3.5 8.5 7 12M4 8.5h6.1a4.1 4.1 0 1 1 0 8.2"/></svg>');
    control("", () => applyHistory(graph.future, graph.history), "やり直す", '<svg viewBox="0 0 18 18" aria-hidden="true"><path d="m11 5 3.5 3.5-3.5 3.5M14 8.5H7.9a4.1 4.1 0 1 0 0 8.2"/></svg>');
    root.append(controls);

    // v4 is intentionally a fresh saved layout. v2/v3 used wide horizontal cards
    // and would force the compact Canvas to fit at unreadable zoom levels.
    const layoutMode = () => root.clientWidth <= 680 ? "mobile" : "desktop";
    const storageKey = () => `knotplane.canvas.v4.${safeKey(graph.environmentId)}.${graph.layoutMode || layoutMode()}`;
    const all = () => [...graph.services, ...graph.resources];
    const itemFor = (id) => all().find((item) => item.id === id);
    const isResource = (item) => graph.resources.some((candidate) => candidate.id === item.id);
    const persist = () => {
      if (!graph.environmentId) return;
      const positions = {};
      graph.positions.forEach((position, id) => { positions[id] = [Math.round(position.x), Math.round(position.y)]; });
      try { localStorage.setItem(storageKey(), JSON.stringify({ positions, x: Math.round(graph.x), y: Math.round(graph.y), scale: graph.scale })); } catch (_) { /* Storage can be unavailable in private contexts. */ }
    };
    const restore = () => {
      graph.positions.clear(); graph.scale = 1; graph.x = 0; graph.y = 0;
      try {
        const saved = JSON.parse(localStorage.getItem(storageKey()) || "null");
        if (!saved) return false;
        Object.entries(saved.positions || {}).forEach(([id, [x, y]]) => graph.positions.set(id, { x, y }));
        graph.scale = clamp(Number(saved.scale) || 1, .45, 1); graph.x = Number(saved.x) || 0; graph.y = Number(saved.y) || 0;
        return graph.positions.size > 0;
      } catch (_) { return false; /* A corrupt layout should never prevent the project loading. */ }
    };
    const schedule = () => { cancelAnimationFrame(graph.raf); graph.raf = requestAnimationFrame(() => { graph.raf = 0; paint(); }); };
    // Browser automation and backgrounded desktop windows may defer animation
    // frames for seconds. Initial data must not wait for a visual optimization.
    const paintNow = () => { cancelAnimationFrame(graph.raf); graph.raf = 0; paint(); };
    const transform = () => { scene.style.transform = `translate(${graph.x}px, ${graph.y}px) scale(${graph.scale})`; zoomText.value = `${Math.round(graph.scale * 100)}%`; zoomText.textContent = `${Math.round(graph.scale * 100)}%`; };
    const canvasPoint = (x, y) => ({ x: (x - graph.x) / graph.scale, y: (y - graph.y) / graph.scale });
    const bounds = (id) => {
      const position = graph.positions.get(id); const node = nodes.querySelector(`[data-id="${CSS.escape(id)}"]`);
      if (!position || !node) return null;
      return { x: position.x, y: position.y, width: node.offsetWidth, height: node.offsetHeight };
    };
    const seedLayout = () => {
      const services = graph.services; const resources = graph.resources;
      if (!services.length && !resources.length) return;
      if (!graph.positions.size) {
        const publicServices = services.filter((service) => (service.domains || []).length);
        const privateServices = services.filter((service) => !publicServices.includes(service));
        const mobile = root.clientWidth <= 680;
        const columns = mobile ? 2 : 3, rowGap = mobile ? 108 : 122;
        const place = (items, y) => { items.forEach((item, index) => graph.positions.set(item.id, { x: mobile ? 18 + (index % columns) * 190 : 92 + (index % columns) * 258, y: y + Math.floor(index / columns) * rowGap })); return Math.max(1, Math.ceil(items.length / columns)); };
        let nextY = 78;
        if (publicServices.length) nextY += place(publicServices, nextY) * rowGap + 22;
        if (privateServices.length) nextY += place(privateServices, nextY) * rowGap + 22;
        place(resources, nextY);
        return;
      }
      const byName = new Map(services.map((service) => [service.name, service]));
      const outgoing = new Map(services.map((service) => [service.id, Object.values(service.links || {}).map((name) => byName.get(name)?.id).filter(Boolean)]));
      // Tarjan's components keep a mutual reference together without creating
      // a bogus direction. Components are then placed topologically.
      let index = 0; const indexes = new Map(), lows = new Map(), stack = [], onStack = new Set(), components = [];
      const visit = (id) => { indexes.set(id, index); lows.set(id, index); index += 1; stack.push(id); onStack.add(id);
        (outgoing.get(id) || []).forEach((next) => { if (!indexes.has(next)) { visit(next); lows.set(id, Math.min(lows.get(id), lows.get(next))); } else if (onStack.has(next)) lows.set(id, Math.min(lows.get(id), indexes.get(next))); });
        if (lows.get(id) === indexes.get(id)) { const group = []; let next; do { next = stack.pop(); onStack.delete(next); group.push(next); } while (next !== id); components.push(group); }
      };
      services.forEach((service) => { if (!indexes.has(service.id)) visit(service.id); });
      const componentFor = new Map(); components.forEach((group, groupIndex) => group.forEach((id) => componentFor.set(id, groupIndex)));
      const predecessors = components.map(() => new Set());
      services.forEach((service) => (outgoing.get(service.id) || []).forEach((target) => { const sourceGroup = componentFor.get(service.id), targetGroup = componentFor.get(target); if (sourceGroup !== targetGroup) predecessors[targetGroup].add(sourceGroup); }));
      const levels = new Map(); const levelFor = (group) => { if (levels.has(group)) return levels.get(group); const parents = [...predecessors[group]]; const level = parents.length ? Math.max(...parents.map(levelFor)) + 1 : 0; levels.set(group, level); return level; };
      components.forEach((_, groupIndex) => levelFor(groupIndex));
      const columns = new Map(); components.forEach((group, groupIndex) => { const level = levels.get(groupIndex); (columns.get(level) || columns.set(level, []).get(level)).push(...group.map((id) => byId(services, id))); });
      const mobile = root.clientWidth <= 680;
      const columnWidth = mobile ? 244 : 262, cardHeight = mobile ? 82 : 94, verticalGap = mobile ? 18 : 26, centerY = mobile ? 58 : 250;
      if (mobile) {
        let y = centerY;
        [...columns.entries()].sort(([a], [b]) => a - b).forEach(([, items]) => items.forEach((item) => { if (!graph.positions.has(item.id)) graph.positions.set(item.id, { x: 52, y: y += cardHeight + verticalGap }); }));
        resources.forEach((item) => { if (!graph.positions.has(item.id)) graph.positions.set(item.id, { x: 52, y: y += cardHeight + verticalGap }); });
        return;
      }
      [...columns.entries()].forEach(([level, items]) => {
        const total = items.length * cardHeight + Math.max(0, items.length - 1) * verticalGap;
        items.forEach((item, itemIndex) => { if (!graph.positions.has(item.id)) graph.positions.set(item.id, { x: 92 + level * columnWidth, y: centerY - total / 2 + itemIndex * (cardHeight + verticalGap) }); });
      });
      const resourceX = 92 + (Math.max(-1, ...columns.keys()) + 1) * columnWidth;
      const resourceTotal = resources.length * cardHeight + Math.max(0, resources.length - 1) * verticalGap;
      resources.forEach((item, itemIndex) => { if (!graph.positions.has(item.id)) graph.positions.set(item.id, { x: resourceX, y: centerY - resourceTotal / 2 + itemIndex * (cardHeight + verticalGap) }); });
    };
    const snapshotPositions = () => [...graph.positions.entries()].map(([id, value]) => [id, { ...value }]);
    const pushHistory = (snapshot = snapshotPositions()) => { graph.history.push(snapshot); if (graph.history.length > 30) graph.history.shift(); graph.future = []; };
    const applyHistory = (source, destination) => { const snapshot = source.pop(); if (!snapshot) return; destination.push([...graph.positions.entries()].map(([id, value]) => [id, { ...value }])); graph.positions = new Map(snapshot.map(([id, value]) => [id, { ...value }])); persist(); schedule(); };
    const connectionEdges = () => {
      const edges = []; const seen = new Set();
      graph.services.forEach((service) => {
        Object.entries(service.bindings || {}).forEach(([alias, value]) => {
          const resource = byId(graph.resources, value) || graph.resources.find((item) => item.name === value);
          if (!resource) return;
          const key = [service.id, resource.id].sort().join(":");
          if (!seen.has(key)) { seen.add(key); edges.push({ source: service.id, target: resource.id, alias, type: "binding" }); }
        });
        Object.entries(service.links || {}).forEach(([alias, targetName]) => {
          const target = graph.services.find((item) => item.name === targetName);
          if (!target) return;
          const key = [service.id, target.id].sort().join(":");
          if (!seen.has(key)) { seen.add(key); edges.push({ source: service.id, target: target.id, alias, type: "link" }); }
        });
        Object.entries(service.rpcBindings || {}).forEach(([alias, binding]) => {
          const target = graph.services.find((item) => item.name === binding?.service);
          if (!target) return;
          const key = [service.id, target.id].sort().join(":");
          if (!seen.has(key)) { seen.add(key); edges.push({ source: service.id, target: target.id, alias, type: "rpc" }); }
        });
      });
      return edges;
    };
    const topologyKey = () => JSON.stringify({
      services: graph.services.map((service) => ({ id: service.id, name: service.name, kind: service.kind, state: service.state, bindings: service.bindings || {}, links: service.links || {}, rpcBindings: service.rpcBindings || {} })).sort((a, b) => String(a.id).localeCompare(String(b.id))),
      resources: graph.resources.map((resource) => ({ id: resource.id, name: resource.name, type: resource.type, state: resource.state })).sort((a, b) => String(a.id).localeCompare(String(b.id))),
    });
    const addEdge = (edge) => {
      const a = bounds(edge.source), b = bounds(edge.target); if (!a || !b) return;
      const aRight = a.x + a.width, bRight = b.x + b.width;
      const verticalStack = Math.abs(a.x - b.x) < 24;
      const sourceIsLeft = a.x <= b.x;
      const x1 = verticalStack ? a.x + a.width / 2 : (sourceIsLeft ? aRight : a.x), y1 = verticalStack ? (a.y <= b.y ? a.y + a.height : a.y) : a.y + a.height / 2;
      const x2 = verticalStack ? b.x + b.width / 2 : (sourceIsLeft ? b.x : bRight), y2 = verticalStack ? (a.y <= b.y ? b.y : b.y + b.height) : b.y + b.height / 2;
      const laneOffset = 18 + (connectionEdges().findIndex((candidate) => candidate.source === edge.source && candidate.target === edge.target && candidate.alias === edge.alias) % 3) * 7;
      // Route side-to-side edges in the gap immediately before their target.
      // This preserves a clear vertical lane even when two bindings share a row.
      const midX = verticalStack ? x1 + laneOffset : (sourceIsLeft ? b.x - laneOffset : bRight + laneOffset);
      const midY = verticalStack ? (y1 + y2) / 2 : y1 + (y2 >= y1 ? laneOffset : -laneOffset);
      const d = verticalStack ? `M ${x1} ${y1} V ${midY} H ${x2} V ${y2}` : `M ${x1} ${y1} H ${midX} V ${y2} H ${x2}`;
      const path = svg("path", { d, class: `kp-connection kp-${edge.type}${verticalStack ? " kp-vertical-connection" : ""}`, "aria-hidden": "true" });
      const hit = svg("path", { d: path.getAttribute("d"), class: "kp-connection-hit", tabindex: "0", role: "button", "aria-label": `${edge.alias || "サービス"} の接続を編集` });
      hit.addEventListener("click", (event) => { event.stopPropagation(); callbacks.onEdge?.(edge.source, edge.target, edge); });
      hit.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); callbacks.onEdge?.(edge.source, edge.target, edge); } });
      const socket = (x, y) => svg("circle", { cx: x, cy: y, r: 4.5, class: `kp-connection-socket kp-${edge.type}-socket`, "aria-hidden": "true" });
      lines.append(path, socket(x1, y1), socket(x2, y2), hit);
      if (edge.alias) {
        const labelX = verticalStack ? midX : (x1 + x2) / 2, labelY = (y1 + y2) / 2 - (Math.abs(y2 - y1) < 18 ? 11 : 0);
        const hidden = verticalStack || String(edge.alias).length > 10 ? " kp-label-long" : "";
        const label = svg("text", { x: labelX, y: labelY, class: `kp-connection-label kp-${edge.type}-label${hidden}`, "text-anchor": "middle", "aria-hidden": "true" });
        const title = svg("title"); title.textContent = edge.alias; label.append(title, document.createTextNode(edge.alias));
        lines.append(label);
      }
    };
    const paintLines = () => {
      lines.replaceChildren();
      connectionEdges().forEach(addEdge);
      if (!graph.connecting?.pointer) return;
      const source = bounds(graph.connecting.sourceId); if (!source) return;
      const sourceX = source.x + source.width, sourceY = source.y + source.height / 2;
      const pointer = graph.connecting.pointer;
      const preview = svg("path", { d: `M ${sourceX} ${sourceY} C ${sourceX + 72} ${sourceY}, ${pointer.x - 72} ${pointer.y}, ${pointer.x} ${pointer.y}`, class: "kp-connection-preview", "aria-hidden": "true" });
      lines.append(preview, svg("circle", { cx: sourceX, cy: sourceY, r: 4.5, class: "kp-connection-preview-socket", "aria-hidden": "true" }));
    };
    const paintGroups = () => {
      groups.replaceChildren();
      const addGroup = (items, label, modifier, kind, minimum = 1) => {
        const visible = items.filter((item) => graph.positions.has(item.id)); if (visible.length < minimum) return;
        const cards = visible.map((item) => ({ ...graph.positions.get(item.id), width: root.clientWidth <= 680 ? 150 : 190, height: root.clientWidth <= 680 ? 82 : 94 }));
        const left = Math.min(...cards.map((card) => card.x)) - 13, top = Math.min(...cards.map((card) => card.y)) - 35;
        const right = Math.max(...cards.map((card) => card.x + card.width)) + 13, bottom = Math.max(...cards.map((card) => card.y + card.height)) + 13;
        const group = document.createElement("section"); group.className = `kp-service-group ${modifier}`; group.style.left = `${left}px`; group.style.top = `${top}px`; group.style.width = `${right - left}px`; group.style.height = `${bottom - top}px`;
        const title = document.createElement("span"); title.innerHTML = groupIcon(kind); title.append(document.createTextNode(label)); group.append(title); groups.append(group);
      };
      addGroup(graph.services.filter((service) => (service.domains || []).length), "Public", "kp-public-group", "public", 2);
      addGroup(graph.resources, "Data", "kp-data-group", "data");
    };
    const paint = () => {
      transform();
      empty.hidden = all().length > 0;
      nodes.replaceChildren(); lines.replaceChildren();
      all().forEach((item) => {
        const resource = isResource(item); const card = document.createElement("button"); card.type = "button";
        card.className = `node kp-node ${resource ? "resource" : "service"} ${resource ? `type-${safeKey(item.type)}` : `kind-${safeKey(item.kind)}`}${!resource && item.git ? " source-github" : ""} state-${String(item.state || "unknown").toLowerCase()}${graph.selectedId === item.id ? " selected" : ""}${graph.connectFromId && graph.connectFromId !== item.id ? " connection-target" : ""}`;
        card.dataset.id = item.id; card.style.left = `${graph.positions.get(item.id)?.x || 0}px`; card.style.top = `${graph.positions.get(item.id)?.y || 0}px`;
        card.setAttribute("aria-label", `${item.name} ${resource ? resourceLabel(item) : serviceLabel(item)}`);
        const handleIn = document.createElement("span"); handleIn.className = "kp-handle kp-handle-in"; handleIn.dataset.handle = "in"; handleIn.title = "接続";
        const handleOut = document.createElement("span"); handleOut.className = "kp-handle kp-handle-out"; handleOut.dataset.handle = "out"; handleOut.title = "接続";
        const iconBox = document.createElement("span"); iconBox.className = "kp-node-icon"; iconBox.innerHTML = icon(item, resource);
        const body = document.createElement("span"); body.className = "kp-node-body";
        const copy = document.createElement("span"); copy.className = "kp-node-copy";
        const name = document.createElement("strong"); name.textContent = item.name;
        const detail = document.createElement("small"); const fullDetail = resource ? resourceLabel(item) : (item.domains || [])[0] || serviceLabel(item); detail.textContent = resource && item.type === "valkey" && root.clientWidth <= 680 ? "Valkey · Redis互換" : fullDetail; detail.title = fullDetail;
        copy.append(name, detail);
        body.append(iconBox, copy);
        if (!resource && item.git) { const source = document.createElement("span"); source.className = "kp-node-source"; source.title = "GitHub repository"; source.setAttribute("aria-label", "GitHub repository"); source.innerHTML = githubIcon(); body.append(source); }
        const footer = document.createElement("span"); footer.className = "kp-node-footer";
        const state = document.createElement("em"); state.innerHTML = stateIcon(item); state.append(document.createTextNode(stateLabel(item)));
        footer.append(state);
        if (resource) { const volume = document.createElement("small"); const volumeIcon = svg("svg", { viewBox: "0 0 16 16", "aria-hidden": "true" }); volumeIcon.append(svg("path", { d: "M3 4.5h10v7H3zM3 6.5h10M5.2 9.5h.1M7.5 9.5h3" })); volume.append(volumeIcon, document.createTextNode(item.volumeName || `${item.name}-volume`)); footer.append(volume); }
        card.append(handleIn, body, footer, handleOut);
        card.addEventListener("click", (event) => { if (graph.dragging || graph.panning || performance.now() < graph.ignoreClickUntil) return; event.stopPropagation(); if (graph.connecting || graph.connectFromId) finishConnect(item.id); else callbacks.onSelect?.(graph.selectedId === item.id ? null : item.id); });
        card.addEventListener("pointerdown", beginNodePointer);
        [handleIn, handleOut].forEach((handle) => handle.addEventListener("pointerdown", (event) => beginConnect(event, item.id)));
        nodes.append(card);
      });
      paintGroups(); paintLines();
      nodes.style.width = "1280px"; nodes.style.height = `${Math.max(540, ...[...graph.positions.values()].map((position) => position.y + 130))}px`;
      graph.painted = true;
    };
    function finishConnect(targetId) {
      const sourceId = graph.connecting?.sourceId || graph.connectFromId; graph.connecting = null;
      if (!sourceId || sourceId === targetId) return;
      const source = itemFor(sourceId), target = itemFor(targetId); if (!source || !target) return;
      // A Binding belongs to an app.  Dragging from a data node is deliberately
      // equivalent to dragging from the app so people do not have to remember a
      // direction for what is really a two-way local network.
      callbacks.onConnect?.(isResource(source) && !isResource(target) ? targetId : sourceId, isResource(source) && !isResource(target) ? sourceId : targetId);
    }
    function beginConnect(event, sourceId) {
      event.preventDefault(); event.stopPropagation(); const rect = root.getBoundingClientRect(); graph.connecting = { sourceId, pointer: canvasPoint(event.clientX - rect.left, event.clientY - rect.top) }; root.classList.add("is-connecting"); paintLines();
      const move = (moveEvent) => { const box = root.getBoundingClientRect(); if (!graph.connecting) return; graph.connecting.pointer = canvasPoint(moveEvent.clientX - box.left, moveEvent.clientY - box.top); paintLines(); };
      const end = (upEvent) => { root.releasePointerCapture?.(event.pointerId); root.classList.remove("is-connecting"); const target = document.elementFromPoint(upEvent.clientX, upEvent.clientY)?.closest?.(".kp-node"); if (target) finishConnect(target.dataset.id); else { graph.connecting = null; paintLines(); } window.removeEventListener("pointermove", move, true); window.removeEventListener("pointerup", end, true); };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", end, true);
    }
    function beginNodePointer(event) {
      if (event.button !== 0 || event.target.closest(".kp-handle")) return;
      const card = event.currentTarget, id = card.dataset.id, point = canvasPoint(event.clientX - root.getBoundingClientRect().left, event.clientY - root.getBoundingClientRect().top), origin = graph.positions.get(id), before = snapshotPositions();
      let moved = false; graph.dragging = id; card.setPointerCapture(event.pointerId);
      const move = (moveEvent) => { const next = canvasPoint(moveEvent.clientX - root.getBoundingClientRect().left, moveEvent.clientY - root.getBoundingClientRect().top); if (Math.abs(next.x - point.x) + Math.abs(next.y - point.y) > 3) moved = true; if (moved) { const position = { x: origin.x + next.x - point.x, y: origin.y + next.y - point.y }; graph.positions.set(id, position); card.style.left = `${position.x}px`; card.style.top = `${position.y}px`; paintLines(); } };
      const end = () => { card.removeEventListener("pointermove", move); card.removeEventListener("pointerup", end); card.removeEventListener("pointercancel", end); graph.dragging = null; if (moved) { graph.autoFit = false; graph.ignoreClickUntil = performance.now() + 280; pushHistory(before); persist(); schedule(); } };
      card.addEventListener("pointermove", move); card.addEventListener("pointerup", end); card.addEventListener("pointercancel", end);
    }
    function beginPan(event) {
      if (event.button !== 0 || event.target.closest("button, .kp-connection-hit")) return;
      const origin = { x: graph.x, y: graph.y, clientX: event.clientX, clientY: event.clientY }; let moved = false; graph.panning = true; root.classList.add("is-panning"); root.setPointerCapture?.(event.pointerId);
      const move = (moveEvent) => { const dx = moveEvent.clientX - origin.clientX, dy = moveEvent.clientY - origin.clientY; if (Math.abs(dx) + Math.abs(dy) > 2) { moved = true; graph.autoFit = false; } graph.x = origin.x + dx; graph.y = origin.y + dy; transform(); };
      const end = () => { root.removeEventListener("pointermove", move); root.removeEventListener("pointerup", end); root.removeEventListener("pointercancel", end); graph.panning = false; root.classList.remove("is-panning"); persist(); };
      root.addEventListener("pointermove", move); root.addEventListener("pointerup", end); root.addEventListener("pointercancel", end);
    }
    function zoomBy(factor, focus) {
      const before = graph.scale; const next = clamp(before * factor, .45, 1.8); if (next === before) return;
      const rect = root.getBoundingClientRect(); const x = focus?.x ?? rect.width / 2, y = focus?.y ?? rect.height / 2;
      graph.autoFit = false; graph.x = x - ((x - graph.x) / before) * next; graph.y = y - ((y - graph.y) / before) * next; graph.scale = next; persist(); schedule();
    }
    function fit() {
      if (!all().length || root.clientWidth < 80 || root.clientHeight < 80) return;
      const positions = [...graph.positions.entries()].map(([id, position]) => ({ ...position, box: bounds(id) || { width: root.clientWidth <= 680 ? 150 : 190, height: root.clientWidth <= 680 ? 82 : 94 } }));
      const left = Math.min(...positions.map((position) => position.x)), top = Math.min(...positions.map((position) => position.y));
      const right = Math.max(...positions.map((position) => position.x + position.box.width)), bottom = Math.max(...positions.map((position) => position.y + position.box.height));
      const mobile = root.clientWidth <= 680, inset = mobile ? { left: 24, right: 24, top: 58, bottom: 112 } : { left: 64, right: 64, top: 48, bottom: 78 };
      const width = Math.max(1, root.clientWidth - inset.left - inset.right), height = Math.max(1, root.clientHeight - inset.top - inset.bottom);
      graph.autoFit = true; graph.scale = clamp(Math.min(width / Math.max(1, right - left), height / Math.max(1, bottom - top)), .45, 1);
      graph.x = inset.left + (width - (right - left) * graph.scale) / 2 - left * graph.scale; graph.y = inset.top + (height - (bottom - top) * graph.scale) / 2 - top * graph.scale; graph.viewport = { width: root.clientWidth, height: root.clientHeight }; persist(); transform(); paintGroups(); paintLines();
    }
    function arrange() { pushHistory(); graph.positions.clear(); seedLayout(); graph.scale = 1; graph.x = 0; graph.y = 0; graph.autoFit = true; persist(); schedule(); requestAnimationFrame(fit); }
    function update(next = {}) {
      const environmentChanged = next.environmentId !== undefined && next.environmentId !== graph.environmentId;
      const firstPaint = !graph.painted;
      Object.assign(graph, next);
      if (graph.dragging || graph.panning) return;
      const nextLayoutMode = layoutMode(); const layoutChanged = nextLayoutMode !== graph.layoutMode;
      if (layoutChanged) graph.layoutMode = nextLayoutMode;
      const restored = environmentChanged || layoutChanged ? restore() : true;
      if (environmentChanged || layoutChanged) { graph.history = []; graph.future = []; }
      seedLayout();
      const nextTopology = topologyKey();
      const compositionChanged = nextTopology !== graph.topology;
      graph.topology = nextTopology;
      if (!graph.painted || environmentChanged || layoutChanged || compositionChanged) {
        paintNow();
        if (firstPaint || ((environmentChanged || layoutChanged) && !restored)) fit();
        return;
      }
      schedule();
    }
    root.addEventListener("pointerdown", beginPan);
    let resizeFrame = 0;
    const resized = (width, height) => {
      if (width < 80 || height < 80) return;
      const changed = Math.abs(width - graph.viewport.width) > 1 || Math.abs(height - graph.viewport.height) > 1;
      graph.viewport = { width, height };
      if (!changed || graph.dragging || graph.panning) return;
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => {
        if (graph.dragging || graph.panning) return;
        if (layoutMode() !== graph.layoutMode) { update({}); return; }
        if (graph.autoFit && graph.painted) fit();
      });
    };
    if (typeof ResizeObserver === "function") new ResizeObserver((entries) => { const box = entries[0]?.contentRect; if (box) resized(box.width, box.height); }).observe(root);
    else window.addEventListener("resize", () => resized(root.clientWidth, root.clientHeight));
    root.addEventListener("dblclick", (event) => { if (event.target.closest(".kp-node, button")) return; const rect = root.getBoundingClientRect(); callbacks.onCreate?.(canvasPoint(event.clientX - rect.left, event.clientY - rect.top)); });
    root.addEventListener("contextmenu", (event) => { if (event.target.closest(".kp-node")) return; event.preventDefault(); const rect = root.getBoundingClientRect(); callbacks.onCreate?.(canvasPoint(event.clientX - rect.left, event.clientY - rect.top)); });
    root.addEventListener("wheel", (event) => { if (!event.ctrlKey && !event.metaKey) return; event.preventDefault(); const rect = root.getBoundingClientRect(); zoomBy(event.deltaY < 0 ? 1.1 : .9, { x: event.clientX - rect.left, y: event.clientY - rect.top }); }, { passive: false });
    root.addEventListener("keydown", (event) => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") { event.preventDefault(); if (event.shiftKey) applyHistory(graph.future, graph.history); else applyHistory(graph.history, graph.future); } });
    return { update, fit, arrange, zoomBy, undo: () => applyHistory(graph.history, graph.future), redo: () => applyHistory(graph.future, graph.history) };
  }
  window.KnotplaneCanvas = { create };
})();
