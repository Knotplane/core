export type Point = { x: number; y: number };

export type NodeBox = Point & { width: number; height: number };

export type RouteEdge = { source: string; target: string };

export type EdgeRoute = {
  d: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  labelX: number;
  labelY: number;
  verticalStack: boolean;
  points: Point[];
};

export type RouteOptions = {
  /** Rounds orthogonal corners in the SVG path while keeping `points` exact. */
  cornerRadius?: number;
  /** Uses vertical exits for near-diagonal compact layouts such as the mobile Canvas. */
  mobile?: boolean;
};

type Side = "top" | "right" | "bottom" | "left";
type Port = { side: Side; point: Point; escape: Point };

const clearance = 16;
const laneClearance = 8;
const obstaclePadding = 8;
const turnPenalty = 36;
const overlapPenalty = 3;
const parallelSpacing = 14;
const epsilon = 0.001;

const keyForPoint = (point: Point) => `${point.x},${point.y}`;
const samePoint = (first: Point, second: Point) =>
  Math.abs(first.x - second.x) < epsilon && Math.abs(first.y - second.y) < epsilon;

function sideFor(source: NodeBox, target: NodeBox, mobile = false): Side {
  const sourceCenter = { x: source.x + source.width / 2, y: source.y + source.height / 2 };
  const targetCenter = { x: target.x + target.width / 2, y: target.y + target.height / 2 };
  const dx = targetCenter.x - sourceCenter.x;
  const dy = targetCenter.y - sourceCenter.y;
  if (Math.abs(dx) >= Math.abs(dy) && (!mobile || Math.abs(dy) < Math.abs(dx) * 0.7))
    return dx >= 0 ? "right" : "left";
  return dy >= 0 ? "bottom" : "top";
}

function opposite(side: Side): Side {
  if (side === "top") return "bottom";
  if (side === "bottom") return "top";
  if (side === "left") return "right";
  return "left";
}

function portFor(box: NodeBox, side: Side, offset: number): Port {
  const horizontal = side === "left" || side === "right";
  const point = horizontal
    ? { x: side === "left" ? box.x : box.x + box.width, y: box.y + offset * box.height }
    : { x: box.x + offset * box.width, y: side === "top" ? box.y : box.y + box.height };
  const escape =
    side === "left"
      ? { x: point.x - clearance, y: point.y }
      : side === "right"
        ? { x: point.x + clearance, y: point.y }
        : side === "top"
          ? { x: point.x, y: point.y - clearance }
          : { x: point.x, y: point.y + clearance };
  return { side, point, escape };
}

function offsetFor(index: number, count: number, dimension: number) {
  if (count <= 1 || dimension < 2 * clearance) return 0.5;
  const usable = Math.max(0.25, 1 - (2 * clearance) / dimension);
  return (1 - usable) / 2 + (usable * (index + 1)) / (count + 1);
}

function outerColumnSide(source: NodeBox, target: NodeBox, boxes: readonly NodeBox[]) {
  const columnLeft = Math.max(source.x, target.x);
  const columnRight = Math.min(source.x + source.width, target.x + target.width);
  if (columnRight - columnLeft < Math.min(source.width, target.width) / 2) return null;
  const top = source.y <= target.y ? source : target;
  const bottom = top === source ? target : source;
  if (bottom.y < top.y + top.height) return null;
  const blocked = boxes.some(
    (box) =>
      box !== source &&
      box !== target &&
      box.x < columnRight &&
      box.x + box.width > columnLeft &&
      box.y >= top.y + top.height &&
      box.y + box.height <= bottom.y,
  );
  if (!blocked) return null;
  const left = Math.min(...boxes.map((box) => box.x));
  const right = Math.max(...boxes.map((box) => box.x + box.width));
  const center = (source.x + source.width / 2 + target.x + target.width / 2) / 2;
  return center <= (left + right) / 2 ? "left" : "right";
}

function portsFor(edges: readonly RouteEdge[], boxes: ReadonlyMap<string, NodeBox>, mobile = false) {
  const allBoxes = [...boxes.values()];
  const plans = edges.map((edge, index) => {
    const source = boxes.get(edge.source);
    const target = boxes.get(edge.target);
    if (!source || !target) return { edge, index, source, target, sourceSide: null, targetSide: null };
    if (edge.source === edge.target)
      return { edge, index, source, target, sourceSide: "right" as Side, targetSide: "top" as Side };
    const outside = mobile ? outerColumnSide(source, target, allBoxes) : null;
    const sourceSide = outside ?? sideFor(source, target, mobile);
    return { edge, index, source, target, sourceSide, targetSide: outside ?? opposite(sourceSide) };
  });
  const groups = new Map<string, number[]>();
  for (const plan of plans) {
    if (!plan.source || !plan.target || !plan.sourceSide || !plan.targetSide) continue;
    for (const [id, side] of [
      [plan.edge.source, plan.sourceSide],
      [plan.edge.target, plan.targetSide],
    ] as const) {
      const key = `${id}:${side}`;
      const group = groups.get(key) ?? [];
      group.push(plan.index);
      groups.set(key, group);
    }
  }
  return plans.map((plan) => {
    if (!plan.source || !plan.target || !plan.sourceSide || !plan.targetSide) return null;
    const sourceGroup = groups.get(`${plan.edge.source}:${plan.sourceSide}`) ?? [];
    const targetGroup = groups.get(`${plan.edge.target}:${plan.targetSide}`) ?? [];
    return {
      source: portFor(
        plan.source,
        plan.sourceSide,
        offsetFor(sourceGroup.indexOf(plan.index), sourceGroup.length, plan.sourceSide === "left" || plan.sourceSide === "right" ? plan.source.height : plan.source.width),
      ),
      target: portFor(
        plan.target,
        plan.targetSide,
        offsetFor(targetGroup.indexOf(plan.index), targetGroup.length, plan.targetSide === "left" || plan.targetSide === "right" ? plan.target.height : plan.target.width),
      ),
    };
  });
}

function crossesBox(first: Point, second: Point, box: NodeBox) {
  if (Math.abs(first.y - second.y) < epsilon) {
    const y = first.y;
    if (y <= box.y + epsilon || y >= box.y + box.height - epsilon) return false;
    const left = Math.min(first.x, second.x);
    const right = Math.max(first.x, second.x);
    return left < box.x + box.width - epsilon && right > box.x + epsilon;
  }
  if (Math.abs(first.x - second.x) < epsilon) {
    const x = first.x;
    if (x <= box.x + epsilon || x >= box.x + box.width - epsilon) return false;
    const top = Math.min(first.y, second.y);
    const bottom = Math.max(first.y, second.y);
    return top < box.y + box.height - epsilon && bottom > box.y + epsilon;
  }
  return true;
}

function visible(first: Point, second: Point, boxes: readonly NodeBox[]) {
  return !boxes.some((box) => crossesBox(first, second, box));
}

function expand(box: NodeBox): NodeBox {
  return {
    x: box.x - obstaclePadding,
    y: box.y - obstaclePadding,
    width: box.width + obstaclePadding * 2,
    height: box.height + obstaclePadding * 2,
  };
}

function linePenalty(first: Point, second: Point, occupied: readonly [Point, Point][]) {
  let penalty = 0;
  for (const [otherFirst, otherSecond] of occupied) {
    const horizontal = Math.abs(first.y - second.y) < epsilon && Math.abs(otherFirst.y - otherSecond.y) < epsilon;
    const vertical = Math.abs(first.x - second.x) < epsilon && Math.abs(otherFirst.x - otherSecond.x) < epsilon;
    if (!horizontal && !vertical) continue;
    const coverage = horizontal
      ? Math.max(0, Math.min(Math.max(first.x, second.x), Math.max(otherFirst.x, otherSecond.x)) - Math.max(Math.min(first.x, second.x), Math.min(otherFirst.x, otherSecond.x)))
      : Math.max(0, Math.min(Math.max(first.y, second.y), Math.max(otherFirst.y, otherSecond.y)) - Math.max(Math.min(first.y, second.y), Math.min(otherFirst.y, otherSecond.y)));
    if (!coverage) continue;
    const separation = horizontal ? Math.abs(first.y - otherFirst.y) : Math.abs(first.x - otherFirst.x);
    if (separation < parallelSpacing)
      penalty += coverage * (overlapPenalty + (parallelSpacing - separation + 1) * 14);
  }
  return penalty;
}

function pathCost(points: Point[], occupied: readonly [Point, Point][]) {
  return points.slice(1).reduce((total, point, index) => {
    const previous = points[index];
    const length = Math.abs(point.x - previous.x) + Math.abs(point.y - previous.y);
    const before = index ? points[index - 1] : null;
    const turns = before && ((before.x === previous.x) !== (previous.x === point.x)) ? turnPenalty : 0;
    return total + length + turns + linePenalty(previous, point, occupied);
  }, 0);
}

function validPath(points: Point[], boxes: readonly NodeBox[]) {
  return points.slice(1).every((point, index) => visible(points[index], point, boxes));
}

function gutterValues(values: Iterable<number>) {
  const base = [...new Set(values)].sort((first, second) => first - second);
  const gutters = new Set(base);
  for (const value of base) {
    gutters.add(value - parallelSpacing);
    gutters.add(value + parallelSpacing);
  }
  for (let index = 1; index < base.length; index += 1) {
    const before = base[index - 1];
    const after = base[index];
    if (after - before >= laneClearance * 2) gutters.add((before + after) / 2);
  }
  return [...gutters];
}

function simplePaths(start: Point, end: Point, boxes: readonly NodeBox[]) {
  const candidates: Point[][] = [];
  if (start.x === end.x || start.y === end.y) candidates.push([start, end]);
  candidates.push([start, { x: start.x, y: end.y }, end], [start, { x: end.x, y: start.y }, end]);
  const xValues = [start.x, end.x];
  const yValues = [start.y, end.y];
  for (const box of boxes) {
    xValues.push(box.x - laneClearance, box.x + box.width + laneClearance);
    yValues.push(box.y - laneClearance, box.y + box.height + laneClearance);
  }
  for (const lane of gutterValues(xValues))
    candidates.push([start, { x: lane, y: start.y }, { x: lane, y: end.y }, end]);
  for (const lane of gutterValues(yValues))
    candidates.push([start, { x: start.x, y: lane }, { x: end.x, y: lane }, end]);
  return candidates.map(compact).filter((candidate) => validPath(candidate, boxes));
}

function compact(points: Point[]) {
  const unique = points.filter((point, index) => !index || !samePoint(point, points[index - 1]));
  return unique.filter((point, index) => {
    if (!index || index === unique.length - 1) return true;
    const previous = unique[index - 1];
    const next = unique[index + 1];
    return !(
      (Math.abs(previous.x - point.x) < epsilon && Math.abs(point.x - next.x) < epsilon) ||
      (Math.abs(previous.y - point.y) < epsilon && Math.abs(point.y - next.y) < epsilon)
    );
  });
}

function manhattanPath(start: Point, end: Point, boxes: readonly NodeBox[], occupied: readonly [Point, Point][]) {
  if (samePoint(start, end)) return [start];
  const directCandidates = simplePaths(start, end, boxes);
  if (directCandidates.length)
    return directCandidates.sort((first, second) => pathCost(first, occupied) - pathCost(second, occupied))[0];
  const xs = new Set<number>([start.x, end.x]);
  const ys = new Set<number>([start.y, end.y]);
  for (const box of boxes) {
    xs.add(box.x - clearance);
    xs.add(box.x);
    xs.add(box.x + box.width);
    xs.add(box.x + box.width + clearance);
    ys.add(box.y - clearance);
    ys.add(box.y);
    ys.add(box.y + box.height);
    ys.add(box.y + box.height + clearance);
  }
  const xValues = [...xs].sort((a, b) => a - b);
  const yValues = [...ys].sort((a, b) => a - b);
  const points = xValues.flatMap((x) => yValues.map((y) => ({ x, y })));
  const pointIndex = new Map(points.map((point, index) => [keyForPoint(point), index]));
  const startIndex = pointIndex.get(keyForPoint(start));
  const endIndex = pointIndex.get(keyForPoint(end));
  if (startIndex === undefined || endIndex === undefined) return [start, end];
  const byX = new Map<number, number[]>();
  const byY = new Map<number, number[]>();
  points.forEach((point, index) => {
    const sameX = byX.get(point.x) ?? [];
    sameX.push(index);
    byX.set(point.x, sameX);
    const sameY = byY.get(point.y) ?? [];
    sameY.push(index);
    byY.set(point.y, sameY);
  });
  const neighbours = (index: number) => {
    const point = points[index];
    const horizontal = byY.get(point.y) ?? [];
    const vertical = byX.get(point.x) ?? [];
    const adjacent = (values: number[]) => {
      const position = values.indexOf(index);
      return [values[position - 1], values[position + 1]].filter((candidate): candidate is number => candidate !== undefined);
    };
    const candidates = [...adjacent(horizontal), ...adjacent(vertical)];
    return candidates.filter((candidate) => visible(point, points[candidate], boxes));
  };
  type State = { index: number; direction: "horizontal" | "vertical" | null };
  const queue: State[] = [{ index: startIndex, direction: null }];
  const distance = new Map<string, number>([[`${startIndex}:none`, 0]]);
  const previous = new Map<string, string>();
  let finalKey: string | null = null;
  while (queue.length) {
    queue.sort((left, right) => (distance.get(`${left.index}:${left.direction ?? "none"}`) ?? Infinity) - (distance.get(`${right.index}:${right.direction ?? "none"}`) ?? Infinity));
    const current = queue.shift()!;
    const currentKey = `${current.index}:${current.direction ?? "none"}`;
    const currentDistance = distance.get(currentKey)!;
    if (current.index === endIndex) {
      finalKey = currentKey;
      break;
    }
    for (const nextIndex of neighbours(current.index)) {
      const from = points[current.index];
      const to = points[nextIndex];
      const direction = Math.abs(from.x - to.x) < epsilon ? "vertical" : "horizontal";
      const nextKey = `${nextIndex}:${direction}`;
      const nextDistance = currentDistance + Math.abs(from.x - to.x) + Math.abs(from.y - to.y) + (current.direction && current.direction !== direction ? turnPenalty : 0) + linePenalty(from, to, occupied);
      if (nextDistance + epsilon >= (distance.get(nextKey) ?? Infinity)) continue;
      distance.set(nextKey, nextDistance);
      previous.set(nextKey, currentKey);
      queue.push({ index: nextIndex, direction });
    }
  }
  if (!finalKey) return [start, end];
  const path: Point[] = [];
  for (let key: string | undefined = finalKey; key; key = previous.get(key)) {
    const [index] = key.split(":");
    path.push(points[Number(index)]);
  }
  return path.reverse();
}

function loopPath(box: NodeBox, source: Port, target: Port) {
  const outsideX = box.x + box.width + clearance;
  const outsideY = box.y - clearance;
  return [source.point, source.escape, { x: outsideX, y: outsideY }, target.escape, target.point];
}

function toPath(points: Point[], cornerRadius = 0) {
  if (!points.length) return "";
  if (cornerRadius <= 0 || points.length < 3)
    return points.map((point, index) => `${index ? "L" : "M"} ${point.x} ${point.y}`).join(" ");
  let d = `M ${points[0].x} ${points[0].y}`;
  let current = points[0];
  for (let index = 1; index < points.length - 1; index += 1) {
    const previous = points[index - 1];
    const corner = points[index];
    const next = points[index + 1];
    const previousLength = Math.abs(corner.x - previous.x) + Math.abs(corner.y - previous.y);
    const nextLength = Math.abs(next.x - corner.x) + Math.abs(next.y - corner.y);
    const amount = Math.min(cornerRadius, previousLength / 2, nextLength / 2);
    if (!amount || (previous.x !== corner.x && previous.y !== corner.y) || (next.x !== corner.x && next.y !== corner.y)) {
      if (!samePoint(current, corner)) d += ` L ${corner.x} ${corner.y}`;
      current = corner;
      continue;
    }
    const before = {
      x: corner.x + (previous.x === corner.x ? 0 : previous.x < corner.x ? -amount : amount),
      y: corner.y + (previous.y === corner.y ? 0 : previous.y < corner.y ? -amount : amount),
    };
    const after = {
      x: corner.x + (next.x === corner.x ? 0 : next.x < corner.x ? -amount : amount),
      y: corner.y + (next.y === corner.y ? 0 : next.y < corner.y ? -amount : amount),
    };
    if (!samePoint(current, before)) d += ` L ${before.x} ${before.y}`;
    d += ` Q ${corner.x} ${corner.y} ${after.x} ${after.y}`;
    current = after;
  }
  const last = points[points.length - 1];
  return samePoint(current, last) ? d : `${d} L ${last.x} ${last.y}`;
}

function labelAt(points: Point[]) {
  const segments = points.slice(1).map((point, index) => ({
    first: points[index],
    second: point,
    length: Math.abs(point.x - points[index].x) + Math.abs(point.y - points[index].y),
  }));
  const segment = [...segments].sort((left, right) => right.length - left.length)[0];
  if (!segment) return points[0] ?? { x: 0, y: 0 };
  return { x: (segment.first.x + segment.second.x) / 2, y: (segment.first.y + segment.second.y) / 2 };
}

/**
 * Deterministically routes each connection outside every node card.  Ports are
 * distributed on their card edges, then a small visibility graph chooses an
 * orthogonal path with few turns through the available gutters.
 */
export function routeEdges(
  edges: readonly RouteEdge[],
  boxes: ReadonlyMap<string, NodeBox>,
  options?: RouteOptions,
): EdgeRoute[] {
  const allBoxes = [...boxes.values()];
  const routingBoxes = allBoxes.map(expand);
  const ports = portsFor(edges, boxes, options?.mobile);
  const occupied: [Point, Point][] = [];
  return edges.map((edge, index) => {
    const source = boxes.get(edge.source);
    const target = boxes.get(edge.target);
    const plan = ports[index];
    if (!source || !target || !plan)
      return { d: "", x1: 0, y1: 0, x2: 0, y2: 0, labelX: 0, labelY: 0, verticalStack: false, points: [] };
    const points = compact(
      edge.source === edge.target
        ? loopPath(source, plan.source, plan.target)
        : [plan.source.point, plan.source.escape, ...manhattanPath(plan.source.escape, plan.target.escape, routingBoxes, occupied), plan.target.point],
    );
    points.slice(1).forEach((point, pointIndex) => occupied.push([points[pointIndex], point]));
    const label = labelAt(points);
    return {
      d: toPath(points, options?.cornerRadius),
      x1: plan.source.point.x,
      y1: plan.source.point.y,
      x2: plan.target.point.x,
      y2: plan.target.point.y,
      labelX: label.x,
      labelY: label.y,
      verticalStack: plan.source.side === "top" || plan.source.side === "bottom",
      points,
    };
  });
}
