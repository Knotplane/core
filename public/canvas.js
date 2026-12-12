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
    if (type === "valkey" || type === "redis") return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3.4 8 4.4v8.4L12 20.6l-8-4.4V7.8l8-4.4Z"/><path d="m7.7 9.8 4.3 2.4 4.3-2.4M12 12.2v5"/></svg>';
    if (type === "bot") return '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="7" width="14" height="11" rx="3"/><path d="M12 3.5V7M8.5 12h.01M15.5 12h.01M9 15h6"/></svg>';
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3.5"/><path d="M8 10.5h8M8 14h5"/></svg>';
  };
  const resourceLabel = (item) => item.type === "postgresql" ? "PostgreSQL" : item.type === "valkey" ? "Valkey" : item.type || "Resource";
  const serviceLabel = (item) => item.kind === "bot" ? "Worker" : item.kind === "web" ? "Web service" : item.kind || "Service";
  const stateLabel = (item) => ({ running: "Running", ready: "Ready", active: "Active", pending: "Deploying", failed: "Failed", stopped: "Stopped" })[item.state] || item.state || "Ready";

  function create(root, callbacks = {}) {
    const graph = {
      environmentId: null, ignoreClickUntil: 0,
      services: [], resources: [], selectedId: null, connectFromId: null, draftedIds: [], sourceEnvironmentId: null,
      scale: 1, x: 0, y: 0, positions: new Map(), dragging: null, panning: null, connecting: null, history: [], future: [], raf: 0,
    };
    root.classList.add("knotplane-canvas");
    root.replaceChildren();
    const scene = document.createElement("div"); scene.className = "kp-canvas-scene";
    const lines = svg("svg", { id: "graph-lines", "aria-hidden": "true" });
    const nodes = document.createElement("div"); nodes.id = "graph-nodes"; nodes.className = "kp-canvas-nodes";
    const empty = document.createElement("div"); empty.className = "kp-canvas-empty";
    const emptyTitle = document.createElement("strong"); emptyTitle.textContent = "最初のサービスを置く";
    const emptyCopy = document.createElement("span"); emptyCopy.textContent = "サービス、データベース、キャッシュを同じネットワークに追加できます。";
    const emptyButton = document.createElement("button"); emptyButton.type = "button"; emptyButton.className = "kp-empty-button"; emptyButton.textContent = "＋ 作成";
    emptyButton.addEventListener("click", () => callbacks.onCreate?.(canvasPoint(root.clientWidth / 2, root.clientHeight / 2)));
    empty.append(emptyTitle, emptyCopy, emptyButton);
    scene.append(lines, nodes); root.append(scene, empty);
    const controls = document.createElement("div"); controls.className = "kp-canvas-controls";
    const control = (label, action, title, iconMarkup) => { const button = document.createElement("button"); button.type = "button"; button.innerHTML = iconMarkup || label; button.title = title; button.setAttribute("aria-label", title); button.addEventListener("click", action); controls.append(button); return button; };
    control("−", () => zoomBy(.84), "縮小");
    const zoomText = document.createElement("output"); zoomText.className = "kp-canvas-zoom"; controls.append(zoomText);
    control("＋", () => zoomBy(1.19), "拡大");
    control("", fit, "全体を表示", '<svg viewBox="0 0 18 18" aria-hidden="true"><path d="M2.5 6V2.5H6M12 2.5h3.5V6M15.5 12v3.5H12M6 15.5H2.5V12"/></svg>');
    control("", arrange, "整列", '<svg viewBox="0 0 18 18" aria-hidden="true"><path d="M3 4.5h12M3 9h12M3 13.5h12"/><circle cx="5" cy="4.5" r="1"/><circle cx="10" cy="9" r="1"/><circle cx="13" cy="13.5" r="1"/></svg>');
    root.append(controls);

    const storageKey = () => `knotplane.canvas.v2.${safeKey(graph.environmentId)}`;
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
    const schedule = () => { cancelAnimationFrame(graph.raf); graph.raf = requestAnimationFrame(paint); };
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
      const columnWidth = 375, cardHeight = mobile ? 88 : 116, verticalGap = mobile ? 20 : 40, centerY = mobile ? 66 : 330;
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
      });
      return edges;
    };
    const addEdge = (edge) => {
      const a = bounds(edge.source), b = bounds(edge.target); if (!a || !b) return;
      const aRight = a.x + a.width, bRight = b.x + b.width;
      const verticalStack = Math.abs(a.x - b.x) < 24;
      const sourceIsLeft = a.x <= b.x;
      const x1 = verticalStack ? aRight : (sourceIsLeft ? aRight : a.x), y1 = a.y + a.height / 2;
      const x2 = verticalStack ? bRight : (sourceIsLeft ? b.x : bRight), y2 = b.y + b.height / 2;
      const bend = Math.max(74, Math.abs(x2 - x1) * .48);
      const lane = 66 + (connectionEdges().findIndex((candidate) => candidate.source === edge.source && candidate.target === edge.target && candidate.alias === edge.alias) % 3) * 25;
      const d = verticalStack
        ? `M ${x1} ${y1} C ${x1 + lane} ${y1}, ${x2 + lane} ${y2}, ${x2} ${y2}`
        : `M ${x1} ${y1} C ${x1 + (sourceIsLeft ? bend : -bend)} ${y1}, ${x2 - (sourceIsLeft ? bend : -bend)} ${y2}, ${x2} ${y2}`;
      const path = svg("path", { d, class: `kp-connection kp-${edge.type}${verticalStack ? " kp-vertical-connection" : ""}` });
      const hit = svg("path", { d: path.getAttribute("d"), class: "kp-connection-hit", tabindex: "0", role: "button", "aria-label": `${edge.alias} binding` });
      hit.addEventListener("click", (event) => { event.stopPropagation(); callbacks.onEdge?.(edge.source, edge.target); });
      hit.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); callbacks.onEdge?.(edge.source, edge.target); } });
      const socket = (x, y) => svg("circle", { cx: x, cy: y, r: 4.5, class: `kp-connection-socket kp-${edge.type}-socket` });
      lines.append(path, socket(x1, y1), socket(x2, y2), hit);
      if (edge.alias) {
        const labelX = verticalStack ? x1 + lane : (x1 + x2) / 2, labelY = (y1 + y2) / 2 - (Math.abs(y2 - y1) < 18 ? 11 : 0);
        const hidden = verticalStack || String(edge.alias).length > 10 ? " kp-label-long" : "";
        const label = svg("text", { x: labelX, y: labelY, class: `kp-connection-label kp-${edge.type}-label${hidden}`, "text-anchor": "middle" });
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
      const preview = svg("path", { d: `M ${sourceX} ${sourceY} C ${sourceX + 72} ${sourceY}, ${pointer.x - 72} ${pointer.y}, ${pointer.x} ${pointer.y}`, class: "kp-connection-preview" });
      lines.append(preview, svg("circle", { cx: sourceX, cy: sourceY, r: 4.5, class: "kp-connection-preview-socket" }));
    };
    const paint = () => {
      transform();
      empty.hidden = all().length > 0;
      nodes.replaceChildren(); lines.replaceChildren();
      all().forEach((item) => {
        const resource = isResource(item); const card = document.createElement("button"); card.type = "button";
        card.className = `node kp-node ${resource ? "resource" : "service"} state-${String(item.state || "unknown").toLowerCase()}${graph.selectedId === item.id ? " selected" : ""}${graph.connectFromId && graph.connectFromId !== item.id ? " connection-target" : ""}`;
        card.dataset.id = item.id; card.style.left = `${graph.positions.get(item.id)?.x || 0}px`; card.style.top = `${graph.positions.get(item.id)?.y || 0}px`;
        card.setAttribute("aria-label", `${item.name} ${resource ? resourceLabel(item) : serviceLabel(item)}`);
        const handleIn = document.createElement("span"); handleIn.className = "kp-handle kp-handle-in"; handleIn.dataset.handle = "in"; handleIn.title = "接続";
        const handleOut = document.createElement("span"); handleOut.className = "kp-handle kp-handle-out"; handleOut.dataset.handle = "out"; handleOut.title = "接続";
        const iconBox = document.createElement("span"); iconBox.className = "kp-node-icon"; iconBox.innerHTML = icon(item, resource);
        const copy = document.createElement("span"); copy.className = "kp-node-copy";
        const name = document.createElement("strong"); name.textContent = item.name;
        const detail = document.createElement("small"); detail.textContent = resource ? resourceLabel(item) : (item.domains || [])[0] || serviceLabel(item);
        const bottom = document.createElement("em"); bottom.textContent = `${stateLabel(item)} · ${resource ? "managed" : (item.git ? "Git" : ((item.domains || []).length ? "public" : "private"))}`;
        copy.append(name, detail, bottom);
        card.append(handleIn, iconBox, copy, handleOut);
        card.addEventListener("click", (event) => { if (graph.dragging || graph.panning || performance.now() < graph.ignoreClickUntil) return; event.stopPropagation(); if (graph.connecting || graph.connectFromId) finishConnect(item.id); else callbacks.onSelect?.(graph.selectedId === item.id ? null : item.id); });
        card.addEventListener("pointerdown", beginNodePointer);
        [handleIn, handleOut].forEach((handle) => handle.addEventListener("pointerdown", (event) => beginConnect(event, item.id)));
        nodes.append(card);
      });
      paintLines();
      nodes.style.width = "1120px"; nodes.style.height = `${Math.max(540, ...[...graph.positions.values()].map((position) => position.y + 150))}px`;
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
      const end = () => { card.removeEventListener("pointermove", move); card.removeEventListener("pointerup", end); card.removeEventListener("pointercancel", end); graph.dragging = null; if (moved) { graph.ignoreClickUntil = performance.now() + 280; pushHistory(before); persist(); schedule(); } };
      card.addEventListener("pointermove", move); card.addEventListener("pointerup", end); card.addEventListener("pointercancel", end);
    }
    function beginPan(event) {
      if (event.button !== 0 || event.target.closest("button, .kp-connection-hit")) return;
      const origin = { x: graph.x, y: graph.y, clientX: event.clientX, clientY: event.clientY }; graph.panning = true; root.classList.add("is-panning"); root.setPointerCapture?.(event.pointerId);
      const move = (moveEvent) => { graph.x = origin.x + moveEvent.clientX - origin.clientX; graph.y = origin.y + moveEvent.clientY - origin.clientY; transform(); };
      const end = () => { root.removeEventListener("pointermove", move); root.removeEventListener("pointerup", end); root.removeEventListener("pointercancel", end); graph.panning = false; root.classList.remove("is-panning"); persist(); };
      root.addEventListener("pointermove", move); root.addEventListener("pointerup", end); root.addEventListener("pointercancel", end);
    }
    function zoomBy(factor, focus) {
      const before = graph.scale; const next = clamp(before * factor, .45, 1.8); if (next === before) return;
      const rect = root.getBoundingClientRect(); const x = focus?.x ?? rect.width / 2, y = focus?.y ?? rect.height / 2;
      graph.x = x - ((x - graph.x) / before) * next; graph.y = y - ((y - graph.y) / before) * next; graph.scale = next; persist(); schedule();
    }
    function fit() {
      if (!all().length) return;
      const positions = [...graph.positions.entries()].map(([id, position]) => ({ ...position, box: bounds(id) || { width: 238, height: 102 } }));
      const left = Math.min(...positions.map((position) => position.x)), top = Math.min(...positions.map((position) => position.y));
      const right = Math.max(...positions.map((position) => position.x + position.box.width)), bottom = Math.max(...positions.map((position) => position.y + position.box.height));
      const padding = 72; graph.scale = clamp(Math.min((root.clientWidth - padding) / Math.max(1, right - left), (root.clientHeight - padding) / Math.max(1, bottom - top)), .45, 1);
      graph.x = (root.clientWidth - (right - left) * graph.scale) / 2 - left * graph.scale; graph.y = (root.clientHeight - (bottom - top) * graph.scale) / 2 - top * graph.scale; persist(); schedule();
    }
    function arrange() { pushHistory(); graph.positions.clear(); seedLayout(); graph.scale = 1; graph.x = 0; graph.y = 0; persist(); schedule(); requestAnimationFrame(fit); }
    function update(next = {}) {
      const environmentChanged = next.environmentId !== undefined && next.environmentId !== graph.environmentId;
      Object.assign(graph, next);
      if (graph.dragging || graph.panning) return;
      const restored = environmentChanged ? restore() : true;
      if (environmentChanged) { graph.history = []; graph.future = []; }
      seedLayout(); schedule();
      if (environmentChanged && !restored) requestAnimationFrame(fit);
    }
    root.addEventListener("pointerdown", beginPan);
    root.addEventListener("dblclick", (event) => { if (event.target.closest(".kp-node, button")) return; const rect = root.getBoundingClientRect(); callbacks.onCreate?.(canvasPoint(event.clientX - rect.left, event.clientY - rect.top)); });
    root.addEventListener("contextmenu", (event) => { if (event.target.closest(".kp-node")) return; event.preventDefault(); const rect = root.getBoundingClientRect(); callbacks.onCreate?.(canvasPoint(event.clientX - rect.left, event.clientY - rect.top)); });
    root.addEventListener("wheel", (event) => { if (!event.ctrlKey && !event.metaKey) return; event.preventDefault(); const rect = root.getBoundingClientRect(); zoomBy(event.deltaY < 0 ? 1.1 : .9, { x: event.clientX - rect.left, y: event.clientY - rect.top }); }, { passive: false });
    root.addEventListener("keydown", (event) => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") { event.preventDefault(); if (event.shiftKey) applyHistory(graph.future, graph.history); else applyHistory(graph.history, graph.future); } });
    return { update, fit, arrange, zoomBy, undo: () => applyHistory(graph.history, graph.future), redo: () => applyHistory(graph.future, graph.history) };
  }
  window.KnotplaneCanvas = { create };
})();
