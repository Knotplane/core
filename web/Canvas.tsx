import {
  type KeyboardEvent,
  type PointerEvent,
  type WheelEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { routeEdges } from "./edge-routing";

type Item = {
  id: string;
  name: string;
  kind?: string;
  type?: string;
  state?: string;
  domains?: string[];
  exposure?: { kind?: string; hostPort?: number; bindAddress?: string };
  git?: unknown;
  volumeName?: string;
  bindings?: Record<string, string>;
  links?: Record<string, string>;
  rpcBindings?: Record<string, { service?: string }>;
};
type Edge = { source: string; target: string; alias: string; type: "binding" | "link" | "rpc" };
type RoutedEdge = { edge: Edge; key: string; route: ReturnType<typeof routeEdges>[number] };

export type CanvasProps = {
  environmentId: string | null;
  services: Item[];
  resources: Item[];
  selectedId?: string | null;
  connectFromId?: string | null;
  draftedIds?: string[];
  sourceEnvironmentId?: string | null;
  onSelect: (id: string | null) => void;
  onConnect: (sourceId: string, targetId: string) => void;
  onCreate: (position?: { x: number; y: number }) => void;
  onEdge: (sourceId: string, targetId: string, edge: Edge) => void;
  onError: (message: string) => void;
};

type Point = { x: number; y: number };
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const safeKey = (value: string | null | undefined) => String(value ?? "none").replace(/[^a-z0-9_-]/gi, "_");
const keyFor = (environmentId: string | null, mode: "desktop" | "mobile") =>
  `knotplane.canvas.${mode === "mobile" ? "v5" : "v4"}.${safeKey(environmentId)}.${mode}`;
const status = (value?: string) =>
  ({
    running: "Running",
    ready: "Ready",
    active: "Active",
    pending: "Deploying",
    failed: "Failed",
    stopped: "Stopped",
  })[value ?? ""] ??
  value ??
  "Ready";
const serviceStatus = (item: Item) =>
  item.kind === "job" && item.state === "stopped" ? "Completed" : status(item.state);
const serviceExposureLabel = (item: Item) => {
  if (item.exposure?.kind === "direct" && item.exposure.hostPort)
    return `${item.exposure.bindAddress ?? "127.0.0.1"}:${item.exposure.hostPort}`;
  if (item.exposure?.kind === "cloudflare") return item.domains?.[0] ?? "Cloudflare Tunnel";
  return item.domains?.[0] || serviceLabel(item);
};
const resourceLabel = (value: Item) =>
  value.type === "postgresql"
    ? "PostgreSQL"
    : value.type === "mysql"
      ? "MySQL"
      : value.type === "mariadb"
        ? "MariaDB"
        : value.type === "valkey"
          ? "Redis互換（Valkey）"
          : value.type || "Resource";

function ItemIcon({ item, resource }: { item: Item; resource: boolean }) {
  const type = resource ? item.type : item.kind;
  if (type === "postgresql" || type === "mysql" || type === "mariadb")
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <ellipse cx="12" cy="5.2" rx="6.6" ry="2.7" />
        <path d="M5.4 5.2v6.7c0 1.5 3 2.7 6.6 2.7s6.6-1.2 6.6-2.7V5.2M5.4 11.9v6.7c0 1.5 3 2.7 6.6 2.7s6.6-1.2 6.6-2.7v-6.7" />
      </svg>
    );
  if (type === "valkey" || type === "redis")
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M5.2 6.1h13.6v3.2H5.2zM4 10.4h16v3.2H4zM5.2 14.7h13.6v3.2H5.2z" />
        <path d="M8 7.7h.1M8 12h.1M8 16.3h.1M11 7.7h5M11 12h5M11 16.3h5" />
      </svg>
    );
  if (type === "bucket" || type === "storage")
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4.5 7.5h15l-1.1 11H5.6l-1.1-11ZM8 7.5l.9-2h6.2l.9 2M9.2 11.5h5.6" />
      </svg>
    );
  if (type === "microdb" || type === "document")
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M6 3.8h8.2L18 7.6v12.6H6zM14 3.8v4h4M9 12h6M9 15.5h4" />
      </svg>
    );
  if (type === "bot")
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <rect x="5" y="7" width="14" height="11" rx="3" />
        <path d="M12 3.5V7M8.5 12h.01M15.5 12h.01M9 15h6" />
      </svg>
    );
  if (item.domains?.length || item.exposure?.kind === "direct")
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="7.5" />
        <path d="M4.5 12h15M12 4.5c2.2 2.1 3.2 4.6 3.2 7.5S14.2 17.4 12 19.5c-2.2-2.1-3.2-4.6-3.2-7.5S9.8 6.6 12 4.5Z" />
      </svg>
    );
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="m9 5-5 7 5 7M15 5l5 7-5 7M13.5 4 10.5 20" />
    </svg>
  );
}

function GitHubIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M8.5 19.4c-4 .8-4-2-5.6-2.5M14 21v-3.1c0-.9.1-1.4-.4-2 2.8-.3 5.7-1.4 5.7-6.3a4.9 4.9 0 0 0-1.3-3.4c.1-.3.6-1.6-.1-3.4 0 0-1.1-.4-3.5 1.3a12 12 0 0 0-6.4 0C5.6 2.4 4.5 2.8 4.5 2.8c-.7 1.8-.2 3.1-.1 3.4A4.9 4.9 0 0 0 3.1 9.6c0 4.9 2.9 6 5.7 6.3-.5.5-.5 1.1-.4 2V21" />
    </svg>
  );
}

function VolumeIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 4.5h10v7H3zM3 6.5h10M5.2 9.5h.1M7.5 9.5h3" />
    </svg>
  );
}

function nodeEdges(services: Item[], resources: Item[]) {
  const edges: Edge[] = [];
  const seen = new Set<string>();
  for (const service of services) {
    const append = (target: Item | undefined, alias: string, type: Edge["type"]) => {
      if (!target) return;
      const key = [service.id, target.id].sort().join(":");
      if (!seen.has(key)) {
        seen.add(key);
        edges.push({ source: service.id, target: target.id, alias, type });
      }
    };
    Object.entries(service.bindings ?? {}).forEach(([alias, id]) =>
      append(
        resources.find((item) => item.id === id || item.name === id),
        alias,
        "binding",
      ),
    );
    Object.entries(service.links ?? {}).forEach(([alias, name]) =>
      append(
        services.find((item) => item.name === name),
        alias,
        "link",
      ),
    );
    Object.entries(service.rpcBindings ?? {}).forEach(([alias, binding]) =>
      append(
        services.find((item) => item.name === binding?.service),
        alias,
        "rpc",
      ),
    );
  }
  return edges;
}

function dimensions(mode: "desktop" | "mobile") {
  return mode === "mobile"
    ? { width: 142, height: 76, columns: 2, rowGap: 124 }
    : { width: 190, height: 94, columns: 3, rowGap: 122 };
}

function groupBounds(items: Item[], positions: Map<string, Point>, mode: "desktop" | "mobile") {
  const { width, height } = dimensions(mode);
  const cards = items.flatMap((item) => {
    const point = positions.get(item.id);
    return point ? [{ ...point, width, height }] : [];
  });
  if (!cards.length) return null;
  const left = Math.min(...cards.map((card) => card.x)) - 13;
  const top = Math.min(...cards.map((card) => card.y)) - 35;
  const right = Math.max(...cards.map((card) => card.x + card.width)) + 13;
  const bottom = Math.max(...cards.map((card) => card.y + card.height)) + 13;
  return { left, top, width: right - left, height: bottom - top };
}

function legacyMobileLayout(services: Item[], resources: Item[]) {
  const next = new Map<string, Point>();
  const publicServices = services.filter((service) => service.domains?.length || service.exposure?.kind === "direct");
  const privateServices = services.filter((service) => !service.domains?.length && service.exposure?.kind !== "direct");
  const place = (items: Item[], y: number) =>
    items.forEach((item, index) =>
      next.set(item.id, { x: 24 + (index % 2) * 190, y: y + Math.floor(index / 2) * 126 }),
    );
  place(publicServices, 72);
  place(privateServices, 72 + Math.ceil(publicServices.length / 2) * 130 + (publicServices.length ? 28 : 0));
  place(resources, 72 + (Math.ceil(publicServices.length / 2) + Math.ceil(privateServices.length / 2)) * 130 + 50);
  return next;
}

function hasCustomLegacyMobileLayout(positions: Map<string, Point>, services: Item[], resources: Item[]) {
  const expected = legacyMobileLayout(services, resources);
  return (
    positions.size !== expected.size ||
    [...positions].some(([id, point]) => {
      const defaultPoint = expected.get(id);
      return !defaultPoint || Math.abs(point.x - defaultPoint.x) > 2 || Math.abs(point.y - defaultPoint.y) > 2;
    })
  );
}

function StateIcon({ state }: { state?: string }) {
  const value = state?.toLowerCase();
  if (["running", "ready", "active", "completed"].includes(value ?? ""))
    return (
      <svg className="kp-node-state-icon" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="5.8" />
        <path d="m5.1 8.1 1.8 1.8 4-4" />
      </svg>
    );
  if (value === "failed")
    return (
      <svg className="kp-node-state-icon" viewBox="0 0 16 16" aria-hidden="true">
        <path d="m8 2.1 6 10.4a1 1 0 0 1-.9 1.4H2.9a1 1 0 0 1-.9-1.4L8 2.1Z" />
        <path d="M8 5.5v3.6M8 11.4h.01" />
      </svg>
    );
  if (["stopped", "paused"].includes(value ?? ""))
    return (
      <svg className="kp-node-state-icon" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="5.8" />
        <path d="M6.3 5.5v5M9.7 5.5v5" />
      </svg>
    );
  return (
    <svg className="kp-node-state-icon" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="5.8" />
      <path d="M8 4.8V8l2.2 1.4" />
    </svg>
  );
}

function GroupIcon({ kind }: { kind: "public" | "data" }) {
  return kind === "public" ? (
    <svg className="kp-group-icon" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="5.4" />
      <path d="M2.6 8h10.8M8 2.6c1.6 1.5 2.3 3.3 2.3 5.4S9.6 11.9 8 13.4C6.4 11.9 5.7 10.1 5.7 8S6.4 4.1 8 2.6Z" />
    </svg>
  ) : (
    <svg className="kp-group-icon" viewBox="0 0 16 16" aria-hidden="true">
      <ellipse cx="8" cy="4.1" rx="4.7" ry="1.8" />
      <path d="M3.3 4.1v4.2c0 1 2.1 1.8 4.7 1.8s4.7-.8 4.7-1.8V4.1M3.3 8.3v3.6c0 1 2.1 1.8 4.7 1.8s4.7-.8 4.7-1.8V8.3" />
    </svg>
  );
}

function serviceLabel(item: Item) {
  if (item.kind === "bot") return "Worker";
  if (item.kind === "web") return "Web service";
  if (item.kind === "job") return "Job";
  return item.kind || "Service";
}

const edgeKey = (edge: Edge) => `${edge.source}:${edge.target}:${edge.type}:${edge.alias}`;
const edgeTypeLabel = (type: Edge["type"]) =>
  type === "rpc" ? "RPC" : type === "binding" ? "Binding" : "Private link";

export function Canvas(props: CanvasProps) {
  const root = useRef<HTMLDivElement>(null);
  const [positions, setPositions] = useState<Map<string, Point>>(new Map());
  const [view, setView] = useState({ x: 0, y: 0, scale: 1 });
  const [history, setHistory] = useState<Map<string, Point>[]>([]);
  const [future, setFuture] = useState<Map<string, Point>[]>([]);
  const [mode, setMode] = useState<"desktop" | "mobile">("desktop");
  const [connecting, setConnecting] = useState<{ sourceId: string; pointer: Point } | null>(null);
  const [panning, setPanning] = useState(false);
  const [activeEdgeKey, setActiveEdgeKey] = useState<string | null>(null);
  const [activeNodeId, setActiveNodeId] = useState<string | null>(null);
  const [mobileFocusId, setMobileFocusId] = useState<string | null>(null);
  const [coarsePointer, setCoarsePointer] = useState(false);
  const drag = useRef<{
    id: string;
    start: Point;
    position: Point;
    before: Map<string, Point>;
    moved: boolean;
  } | null>(null);
  const pan = useRef<{ start: Point; view: { x: number; y: number; scale: number } } | null>(null);
  const positionsRef = useRef(positions);
  const viewRef = useRef(view);
  const autoFit = useRef(true);
  const ignoreClickUntil = useRef(0);
  const all = useMemo(() => [...props.services, ...props.resources], [props.services, props.resources]);
  const edges = useMemo(() => nodeEdges(props.services, props.resources), [props.services, props.resources]);
  const itemById = useMemo(() => new Map(all.map((item) => [item.id, item])), [all]);
  const routedEdges = useMemo<RoutedEdge[]>(() => {
    const size = dimensions(mode);
    const boxes = new Map(
      all.map((item) => {
        const point = positions.get(item.id) ?? { x: 0, y: 0 };
        return [item.id, { ...point, ...size }] as const;
      }),
    );
    return routeEdges(edges, boxes, mode === "mobile" ? { cornerRadius: 7, mobile: true } : undefined).map((route, index) => ({
      edge: edges[index],
      key: edgeKey(edges[index]),
      route,
    }));
  }, [all, edges, mode, positions]);
  const activeEdge = useMemo(
    () => routedEdges.find((entry) => entry.key === activeEdgeKey) ?? null,
    [activeEdgeKey, routedEdges],
  );
  const isMobileTouch = mode === "mobile" && coarsePointer;
  const traceCandidateId =
    isMobileTouch ? mobileFocusId ?? props.selectedId ?? null : activeNodeId ?? props.selectedId ?? null;
  const tracedNodeId =
    activeEdge || !traceCandidateId || !edges.some((edge) => edge.source === traceCandidateId || edge.target === traceCandidateId)
      ? null
      : traceCandidateId;
  const mobileFocusedItem = mode === "mobile" && mobileFocusId ? itemById.get(mobileFocusId) ?? null : null;
  const mobileFocusedResource = mobileFocusedItem
    ? props.resources.some((resource) => resource.id === mobileFocusedItem.id)
    : false;

  useEffect(() => {
    positionsRef.current = positions;
  }, [positions]);
  useEffect(() => {
    viewRef.current = view;
  }, [view]);
  useEffect(() => {
    if (mode === "desktop") setMobileFocusId(null);
  }, [mode]);
  useEffect(() => {
    const query = window.matchMedia("(pointer: coarse)");
    const sync = () => setCoarsePointer(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  const layout = useCallback(() => {
    const width = root.current?.clientWidth ?? 900;
    const mobile = width <= 680;
    const next = new Map<string, Point>();
    const publicServices = props.services.filter((service) => service.domains?.length || service.exposure?.kind === "direct");
    const privateServices = props.services.filter((service) => !service.domains?.length && service.exposure?.kind !== "direct");
    const rowGap = mobile ? 116 : 126;
    const groupStep = mobile ? 116 : 130;
    const top = mobile ? 80 : 72;
    const place = (items: Item[], y: number) =>
      items.forEach((item, index) =>
        next.set(item.id, {
          x: mobile ? 24 + (index % 2) * 176 : 90 + (index % 3) * 260,
          y: y + Math.floor(index / (mobile ? 2 : 3)) * rowGap,
        }),
      );
    place(publicServices, top);
    place(
      privateServices,
      top +
        Math.ceil(publicServices.length / (mobile ? 2 : 3)) * groupStep +
        (publicServices.length ? (mobile ? 24 : 28) : 0),
    );
    place(
      props.resources,
      top +
        (Math.ceil(publicServices.length / (mobile ? 2 : 3)) +
          Math.ceil(privateServices.length / (mobile ? 2 : 3))) *
          groupStep +
        (mobile ? 42 : 50),
    );
    return next;
  }, [props.resources, props.services]);

  useEffect(() => {
    const canvas = root.current;
    if (!canvas) return;
    const sync = () => setMode((canvas.clientWidth || innerWidth) <= 680 ? "mobile" : "desktop");
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(canvas);
    window.addEventListener("resize", sync);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, [all.length]);
  useEffect(() => {
    if (!props.environmentId) {
      setPositions(new Map());
      setHistory([]);
      setFuture([]);
      return;
    }
    try {
      let stored = JSON.parse(localStorage.getItem(keyFor(props.environmentId, mode)) ?? "null") as {
        positions?: Record<string, [number, number]>;
        x?: number;
        y?: number;
        scale?: number;
      } | null;
      let legacyMobile = false;
      if (!stored && mode === "mobile") {
        stored = JSON.parse(localStorage.getItem(`knotplane.canvas.v4.${safeKey(props.environmentId)}.mobile`) ?? "null") as typeof stored;
        legacyMobile = Boolean(stored);
      }
      if (stored?.positions) {
        const available = new Set(all.map((item) => item.id));
        const restored = new Map(
          Object.entries(stored.positions)
            .filter(([id]) => available.has(id))
            .map(([id, point]) => [id, { x: point[0], y: point[1] }]),
        );
        if (restored.size && (!legacyMobile || hasCustomLegacyMobileLayout(restored, props.services, props.resources))) {
          setPositions(restored);
          setView({
            x: Number(stored.x) || 0,
            y: Number(stored.y) || 0,
            scale: clamp(Number(stored.scale) || 1, 0.45, 1.8),
          });
          autoFit.current = false;
          return;
        }
      }
    } catch {
      /* Browser storage is optional. */
    }
    setPositions(layout());
    setView({ x: 0, y: 0, scale: 1 });
    autoFit.current = true;
    setHistory([]);
    setFuture([]);
  }, [mode, props.environmentId]); // Layout persistence intentionally resets per environment.

  useEffect(() => {
    setPositions((current) => {
      const seeded = current.size ? new Map(current) : layout();
      for (const item of all)
        if (!seeded.has(item.id)) seeded.set(item.id, layout().get(item.id) ?? { x: 80, y: 80 });
      for (const id of seeded.keys()) if (!all.some((item) => item.id === id)) seeded.delete(id);
      return seeded;
    });
  }, [all, layout]);

  useEffect(() => {
    if (!autoFit.current || !positions.size) return;
    const frame = requestAnimationFrame(() => {
      const canvas = root.current;
      if (!canvas) return;
      const allPoints = [...positions.values()];
      const size = dimensions(mode);
      const left = Math.min(...allPoints.map((point) => point.x));
      const top = Math.min(...allPoints.map((point) => point.y));
      const right = Math.max(...allPoints.map((point) => point.x + size.width));
      const bottom = Math.max(...allPoints.map((point) => point.y + size.height));
      const inset =
        mode === "mobile"
          ? { left: 18, right: 18, top: 58, bottom: 64 }
          : { left: 64, right: 64, top: 48, bottom: 78 };
      const width = Math.max(1, canvas.clientWidth - inset.left - inset.right);
      const height = Math.max(1, canvas.clientHeight - inset.top - inset.bottom);
      const scale = clamp(
        Math.min(width / Math.max(1, right - left), height / Math.max(1, bottom - top)),
        0.45,
        1,
      );
      const next = {
        x: inset.left + (width - (right - left) * scale) / 2 - left * scale,
        y: inset.top + (height - (bottom - top) * scale) / 2 - top * scale,
        scale,
      };
      viewRef.current = next;
      setView(next);
    });
    return () => cancelAnimationFrame(frame);
  }, [mode, positions]);

  useEffect(() => {
    if (!props.environmentId || !positions.size) return;
    try {
      localStorage.setItem(
        keyFor(props.environmentId, mode),
        JSON.stringify({
          positions: Object.fromEntries(
            [...positions].map(([id, point]) => [id, [Math.round(point.x), Math.round(point.y)]]),
          ),
          ...view,
        }),
      );
    } catch {
      /* Browser storage is optional. */
    }
  }, [mode, positions, props.environmentId, view]);

  const persist = () => {
    if (!props.environmentId) return;
    try {
      const current = positionsRef.current;
      const currentView = viewRef.current;
      localStorage.setItem(
        keyFor(props.environmentId, mode),
        JSON.stringify({
          positions: Object.fromEntries(
            [...current].map(([id, point]) => [id, [Math.round(point.x), Math.round(point.y)]]),
          ),
          ...currentView,
        }),
      );
    } catch {
      // Canvas layout persistence is optional in private browser contexts.
    }
  };

  const pushHistory = (previous = positionsRef.current) =>
    setHistory((current) => [
      ...current.slice(-29),
      new Map([...previous].map(([id, point]) => [id, { ...point }])),
    ]);
  const undo = () =>
    setHistory((current) => {
      const previous = current.at(-1);
      if (!previous) return current;
      setFuture((value) => [
        ...value,
        new Map([...positionsRef.current].map(([id, point]) => [id, { ...point }])),
      ]);
      setPositions(previous);
      positionsRef.current = previous;
      return current.slice(0, -1);
    });
  const redo = () =>
    setFuture((current) => {
      const next = current.at(-1);
      if (!next) return current;
      setHistory((value) => [
        ...value,
        new Map([...positionsRef.current].map(([id, point]) => [id, { ...point }])),
      ]);
      setPositions(next);
      positionsRef.current = next;
      return current.slice(0, -1);
    });
  const pointAt = (clientX: number, clientY: number) => {
    const box = root.current?.getBoundingClientRect();
    const current = viewRef.current;
    return {
      x: (clientX - (box?.left ?? 0) - current.x) / current.scale,
      y: (clientY - (box?.top ?? 0) - current.y) / current.scale,
    };
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (connecting) {
      setConnecting((current) =>
        current ? { ...current, pointer: pointAt(event.clientX, event.clientY) } : null,
      );
      return;
    }
    if (drag.current) {
      const current = drag.current;
      const point = pointAt(event.clientX, event.clientY);
      current.moved ||= Math.abs(point.x - current.start.x) + Math.abs(point.y - current.start.y) > 3;
      if (!current.moved) return;
      const next = new Map(positionsRef.current).set(current.id, {
        x: current.position.x + point.x - current.start.x,
        y: current.position.y + point.y - current.start.y,
      });
      autoFit.current = false;
      positionsRef.current = next;
      setPositions(next);
      return;
    }
    if (pan.current) {
      const current = pan.current;
      const next = {
        ...current.view,
        x: current.view.x + event.clientX - current.start.x,
        y: current.view.y + event.clientY - current.start.y,
      };
      viewRef.current = next;
      setView(next);
      autoFit.current = false;
    }
  };
  const completeConnection = (targetId: string) => {
    const sourceId = connecting?.sourceId ?? props.connectFromId;
    setConnecting(null);
    if (!sourceId || sourceId === targetId) return;
    const sourceIsResource = props.resources.some((resource) => resource.id === sourceId);
    const targetIsResource = props.resources.some((resource) => resource.id === targetId);
    props.onConnect(
      sourceIsResource && !targetIsResource ? targetId : sourceId,
      sourceIsResource && !targetIsResource ? sourceId : targetId,
    );
  };

  const finishPointer = (event?: PointerEvent<HTMLDivElement>) => {
    if (connecting) {
      const target =
        event &&
        document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>(".kp-node")?.dataset.id;
      if (target) completeConnection(target);
      else setConnecting(null);
      return;
    }
    if (drag.current) {
      const current = drag.current;
      drag.current = null;
      if (current.moved) {
        pushHistory(current.before);
        setFuture([]);
        ignoreClickUntil.current = performance.now() + 280;
        persist();
      }
    }
    if (pan.current) persist();
    pan.current = null;
    setPanning(false);
  };
  const fit = () => {
    autoFit.current = true;
    const canvas = root.current;
    const points = [...positionsRef.current.values()];
    if (!canvas || !points.length) return;
    const size = dimensions(mode);
    const left = Math.min(...points.map((point) => point.x));
    const top = Math.min(...points.map((point) => point.y));
    const right = Math.max(...points.map((point) => point.x + size.width));
    const bottom = Math.max(...points.map((point) => point.y + size.height));
    const inset =
      mode === "mobile"
        ? { left: 18, right: 18, top: 58, bottom: 64 }
        : { left: 64, right: 64, top: 48, bottom: 78 };
    const width = Math.max(1, canvas.clientWidth - inset.left - inset.right);
    const height = Math.max(1, canvas.clientHeight - inset.top - inset.bottom);
    const scale = clamp(
      Math.min(width / Math.max(1, right - left), height / Math.max(1, bottom - top)),
      0.45,
      1,
    );
    const next = {
      x: inset.left + (width - (right - left) * scale) / 2 - left * scale,
      y: inset.top + (height - (bottom - top) * scale) / 2 - top * scale,
      scale,
    };
    viewRef.current = next;
    setView(next);
    persist();
  };
  const zoomBy = (factor: number, focus?: Point) => {
    const before = viewRef.current;
    const scale = clamp(before.scale * factor, 0.45, 1.8);
    if (scale === before.scale) return;
    const box = root.current?.getBoundingClientRect();
    const x = focus?.x ?? (box?.width ?? 0) / 2;
    const y = focus?.y ?? (box?.height ?? 0) / 2;
    const next = {
      x: x - ((x - before.x) / before.scale) * scale,
      y: y - ((y - before.y) / before.scale) * scale,
      scale,
    };
    autoFit.current = false;
    viewRef.current = next;
    setView(next);
    persist();
  };

  if (!all.length)
    return (
      <div ref={root} className={"graph-canvas knotplane-canvas kp-mode-" + mode}>
        <div className="kp-canvas-empty">
          <strong>最初のサービスを置く</strong>
          <span>サービス、データベース、キャッシュを同じネットワークに追加できます。</span>
          <button
            type="button"
            className="kp-empty-button"
            onClick={() => {
              const canvas = root.current;
              const box = canvas?.getBoundingClientRect();
              props.onCreate(
                canvas && box
                  ? pointAt(box.left + canvas.clientWidth / 2, box.top + canvas.clientHeight / 2)
                  : undefined,
              );
            }}
          >
            ＋ 作成
          </button>
        </div>
      </div>
    );
  const bounds = (id: string) => {
    const point = positions.get(id) ?? { x: 0, y: 0 };
    const size = dimensions(mode);
    return { x: point.x, y: point.y, width: size.width, height: size.height };
  };
  const publicServices = props.services.filter((service) => service.domains?.length || service.exposure?.kind === "direct");
  const publicGroup = publicServices.length > 1 ? groupBounds(publicServices, positions, mode) : null;
  const dataGroup = groupBounds(props.resources, positions, mode);

  return (
    <div
      ref={root}
      className={
        "graph-canvas knotplane-canvas kp-mode-" +
        mode +
        (isMobileTouch ? " kp-touch-canvas" : "") +
        (isMobileTouch && mobileFocusedItem ? " has-mobile-summary" : "") +
        (connecting || props.connectFromId ? " is-connecting" : "") +
        (panning ? " is-panning" : "")
      }
      aria-label="サービスとリソースの接続図"
      tabIndex={0}
      onPointerMove={onPointerMove}
      onPointerUp={finishPointer}
      onPointerCancel={finishPointer}
      onWheel={(event: WheelEvent<HTMLDivElement>) => {
        if (!event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        const box = event.currentTarget.getBoundingClientRect();
        zoomBy(event.deltaY > 0 ? 0.9 : 1.1, {
          x: event.clientX - box.left,
          y: event.clientY - box.top,
        });
      }}
      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "z") return;
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
      }}
      onDoubleClick={(event) => {
        if ((event.target as HTMLElement).closest(".kp-node, button")) return;
        props.onCreate(pointAt(event.clientX, event.clientY));
      }}
      onContextMenu={(event) => {
        if ((event.target as HTMLElement).closest(".kp-node")) return;
        event.preventDefault();
        props.onCreate(pointAt(event.clientX, event.clientY));
      }}
      onPointerDown={(event) => {
        if (
          event.button !== 0 ||
          (event.target as HTMLElement).closest(".kp-node, .kp-connection-hit, button")
        )
          return;
        if (isMobileTouch) {
          setMobileFocusId(null);
          setActiveNodeId(null);
        }
        pan.current = { start: { x: event.clientX, y: event.clientY }, view: viewRef.current };
        setPanning(true);
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
    >
      <div
        className="kp-canvas-scene"
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
      >
        <div className="kp-canvas-groups">
          {publicGroup && (
            <section
              className="kp-service-group kp-public-group"
              style={{
                left: publicGroup.left,
                top: publicGroup.top,
                width: publicGroup.width,
                height: publicGroup.height,
              }}
            >
              <span>
                <GroupIcon kind="public" />
                Public
              </span>
            </section>
          )}
          {dataGroup && (
            <section
              className="kp-service-group kp-data-group"
              style={{
                left: dataGroup.left,
                top: dataGroup.top,
                width: dataGroup.width,
                height: dataGroup.height,
              }}
            >
              <span>
                <GroupIcon kind="data" />
                Data
              </span>
            </section>
          )}
        </div>
        <svg id="graph-lines" role="group" aria-label="サービス間の接続" className="kp-canvas-lines">
          {routedEdges.map(({ edge, key, route }) => {
            const highlighted = activeEdgeKey === key || (!activeEdge && tracedNodeId !== null && (edge.source === tracedNodeId || edge.target === tracedNodeId));
            const dimmed = Boolean(activeEdgeKey || tracedNodeId) && !highlighted;
            const source = itemById.get(edge.source)?.name ?? edge.source;
            const target = itemById.get(edge.target)?.name ?? edge.target;
            return (
              <g
                key={key}
                className={"kp-connection-group" + (highlighted ? " is-highlighted" : "") + (dimmed ? " is-dimmed" : "")}
                data-source={edge.source}
                data-target={edge.target}
                onPointerEnter={() => setActiveEdgeKey(key)}
                onPointerLeave={() => setActiveEdgeKey((current) => (current === key ? null : current))}
                onFocusCapture={() => setActiveEdgeKey(key)}
                onBlurCapture={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget))
                    setActiveEdgeKey((current) => (current === key ? null : current));
                }}
              >
                <path d={route.d} className="kp-connection-underlay" aria-hidden="true" />
                <path
                  d={route.d}
                  className={
                    "kp-connection kp-" + edge.type + (route.verticalStack ? " kp-vertical-connection" : "")
                  }
                />
                <circle
                  cx={route.x1}
                  cy={route.y1}
                  r="4.5"
                  className={"kp-connection-socket kp-" + edge.type + "-socket"}
                  aria-hidden="true"
                />
                <circle
                  cx={route.x2}
                  cy={route.y2}
                  r="4.5"
                  className={"kp-connection-socket kp-" + edge.type + "-socket"}
                  aria-hidden="true"
                />
                <path
                  d={route.d}
                  className="kp-connection-hit"
                  tabIndex={0}
                  role="button"
                  aria-label={`${source} と ${target} の ${edgeTypeLabel(edge.type)} ${edge.alias || "接続"}を編集`}
                  onClick={() => props.onEdge(edge.source, edge.target, edge)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      if (event.repeat) return;
                      props.onEdge(edge.source, edge.target, edge);
                    }
                  }}
                />
              </g>
            );
          })}
          {connecting &&
            (() => {
              const source = bounds(connecting.sourceId);
              const x = source.x + source.width;
              const y = source.y + source.height / 2;
              const d =
                "M " +
                x +
                " " +
                y +
                " C " +
                (x + 72) +
                " " +
                y +
                ", " +
                (connecting.pointer.x - 72) +
                " " +
                connecting.pointer.y +
                ", " +
                connecting.pointer.x +
                " " +
                connecting.pointer.y;
              return (
                <>
                  <path d={d} className="kp-connection-preview" aria-hidden="true" />
                  <circle cx={x} cy={y} r="4.5" className="kp-connection-preview-socket" aria-hidden="true" />
                </>
              );
            })()}
        </svg>
        <div id="graph-nodes" className="kp-canvas-nodes">
          {all.map((item) => {
            const resource = props.resources.some((candidate) => candidate.id === item.id);
            const position = positions.get(item.id) ?? { x: 0, y: 0 };
            const selected = props.selectedId === item.id;
            const directlyConnected = activeEdge
              ? activeEdge.edge.source === item.id || activeEdge.edge.target === item.id
              : tracedNodeId !== null && edges.some((edge) =>
                    (edge.source === item.id && edge.target === tracedNodeId) ||
                    (edge.target === item.id && edge.source === tracedNodeId),
                  );
            const dimmed = Boolean(activeEdge || tracedNodeId) && !directlyConnected && item.id !== tracedNodeId;
            const nodeClass = [
              "node",
              "kp-node",
              resource ? "resource kp-resource" : "service kp-service",
              resource ? "type-" + safeKey(item.type) : "kind-" + safeKey(item.kind),
              item.git ? "source-github" : "",
              "state-" + String(item.state ?? "unknown").toLowerCase(),
              selected ? "selected" : "",
              mobileFocusId === item.id ? "is-mobile-focused" : "",
              directlyConnected ? "is-connected" : "",
              item.id === tracedNodeId ? "is-traced" : "",
              dimmed ? "is-dimmed" : "",
              props.connectFromId && props.connectFromId !== item.id ? "connection-target" : "",
              props.draftedIds?.includes(item.id) ? "kp-drafted" : "",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <button
                key={item.id}
                type="button"
                data-id={item.id}
                className={nodeClass}
                style={{ left: position.x, top: position.y }}
                onPointerEnter={(event) => {
                  if (event.pointerType !== "touch") setActiveNodeId(item.id);
                }}
                onPointerLeave={(event) => {
                  if (event.pointerType !== "touch")
                    setActiveNodeId((current) => (current === item.id ? null : current));
                }}
                onFocus={() => setActiveNodeId(item.id)}
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget))
                    setActiveNodeId((current) => (current === item.id ? null : current));
                }}
                onPointerDown={(event) => {
                  if (event.button !== 0 || (event.target as HTMLElement).closest(".kp-handle")) return;
                  event.stopPropagation();
                  drag.current = {
                    id: item.id,
                    start: pointAt(event.clientX, event.clientY),
                    position,
                    before: new Map([...positionsRef.current].map(([id, point]) => [id, { ...point }])),
                    moved: false,
                  };
                  event.currentTarget.setPointerCapture(event.pointerId);
                }}
                onClick={(event) => {
                  event.stopPropagation();
                  if (performance.now() < ignoreClickUntil.current) return;
                  if (connecting || props.connectFromId) completeConnection(item.id);
                  else if (isMobileTouch && event.detail > 0) {
                    setMobileFocusId(item.id);
                    setActiveNodeId(null);
                  } else props.onSelect(selected ? null : item.id);
                }}
              >
                <span
                  className="kp-handle kp-handle-in"
                  data-handle="in"
                  title="接続"
                  onPointerDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    root.current?.setPointerCapture(event.pointerId);
                    setConnecting({ sourceId: item.id, pointer: pointAt(event.clientX, event.clientY) });
                  }}
                />
                <span className="kp-node-body">
                  <span className="kp-node-icon" aria-hidden="true">
                    <ItemIcon item={item} resource={resource} />
                  </span>
                  <span className="kp-node-copy">
                    <strong>{item.name}</strong>
                    <small title={resource ? resourceLabel(item) : serviceExposureLabel(item)}>
                      {mode === "mobile"
                        ? resource
                          ? item.type === "postgresql"
                            ? "Postgres"
                            : item.type === "valkey"
                              ? "Redis互換"
                              : resourceLabel(item)
                          : serviceLabel(item)
                        : resource
                          ? resourceLabel(item)
                          : serviceExposureLabel(item)}
                    </small>
                  </span>
                  {!resource && Boolean(item.git) && (
                    <span className="kp-node-source" title="GitHub repository" aria-label="GitHub repository">
                      <GitHubIcon />
                    </span>
                  )}
                </span>
                <span className="kp-node-footer">
                  <em>
                    <StateIcon state={item.kind === "job" && item.state === "stopped" ? "completed" : item.state} />
                    {serviceStatus(item)}
                  </em>
                  {resource && (
                    <small>
                      <VolumeIcon />
                      {item.volumeName ?? item.name + "-volume"}
                    </small>
                  )}
                </span>
                <span
                  className="kp-handle kp-handle-out"
                  data-handle="out"
                  title="接続"
                  onPointerDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    root.current?.setPointerCapture(event.pointerId);
                    setConnecting({ sourceId: item.id, pointer: pointAt(event.clientX, event.clientY) });
                  }}
                />
              </button>
            );
          })}
        </div>
      </div>
      {activeEdge && (
        <div className="kp-edge-details" aria-live="polite">
          <span className="kp-edge-kind">{edgeTypeLabel(activeEdge.edge.type)}</span>
          <span className="kp-edge-alias">{activeEdge.edge.alias || "接続"}</span>
          <span className="kp-edge-route">
            <span>{itemById.get(activeEdge.edge.source)?.name ?? activeEdge.edge.source}</span>
            <i aria-hidden="true">·</i>
            <span>{itemById.get(activeEdge.edge.target)?.name ?? activeEdge.edge.target}</span>
          </span>
        </div>
      )}
      {isMobileTouch && mobileFocusedItem && (
        <aside id="mobile-node-summary" className="kp-mobile-node-summary" aria-live="polite">
          <span className="kp-mobile-node-summary-copy">
            <strong id="mobile-node-summary-title">{mobileFocusedItem.name}</strong>
            <small id="mobile-node-summary-meta">
              {mobileFocusedResource
                ? [resourceLabel(mobileFocusedItem), mobileFocusedItem.volumeName].filter(Boolean).join(" · ")
                : serviceExposureLabel(mobileFocusedItem)}
            </small>
          </span>
          <button
            id="mobile-node-details"
            type="button"
            onClick={() => {
              props.onSelect(mobileFocusedItem.id);
              setMobileFocusId(null);
            }}
          >
            詳細
          </button>
          <button
            id="mobile-node-summary-dismiss"
            type="button"
            aria-label="選択を解除"
            onClick={() => setMobileFocusId(null)}
          >
            ×
          </button>
        </aside>
      )}
      <div className="kp-canvas-controls">
        <button type="button" aria-label="縮小" title="縮小" onClick={() => zoomBy(0.84)}>
          −
        </button>
        <output className="kp-canvas-zoom">{Math.round(view.scale * 100)}%</output>
        <button type="button" aria-label="拡大" title="拡大" onClick={() => zoomBy(1.19)}>
          ＋
        </button>
        <button type="button" aria-label="全体を表示" title="全体を表示" onClick={fit}>
          <svg viewBox="0 0 18 18" aria-hidden="true">
            <path d="M2.5 6V2.5H6M12 2.5h3.5V6M15.5 12v3.5H12M6 15.5H2.5V12" />
          </svg>
        </button>
        <button
          type="button"
          aria-label="元に戻す"
          title="元に戻す"
          disabled={!history.length}
          onClick={undo}
        >
          <svg viewBox="0 0 18 18" aria-hidden="true">
            <path d="M7 5 3.5 8.5 7 12M4 8.5h6.1a4.1 4.1 0 1 1 0 8.2" />
          </svg>
        </button>
        <button type="button" aria-label="やり直す" title="やり直す" disabled={!future.length} onClick={redo}>
          <svg viewBox="0 0 18 18" aria-hidden="true">
            <path d="m11 5 3.5 3.5-3.5 3.5M14 8.5H7.9a4.1 4.1 0 1 0 0 8.2" />
          </svg>
        </button>
      </div>
    </div>
  );
}
