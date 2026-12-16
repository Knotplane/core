import assert from "node:assert/strict";
import test from "node:test";
import { routeEdges, type NodeBox } from "../web/edge-routing.ts";

const box = (x: number, y: number, width = 190, height = 94): NodeBox => ({ x, y, width, height });

function intersectsInterior(first: { x: number; y: number }, second: { x: number; y: number }, node: NodeBox) {
  if (first.y === second.y) {
    if (first.y <= node.y || first.y >= node.y + node.height) return false;
    return Math.min(first.x, second.x) < node.x + node.width && Math.max(first.x, second.x) > node.x;
  }
  if (first.x === second.x) {
    if (first.x <= node.x || first.x >= node.x + node.width) return false;
    return Math.min(first.y, second.y) < node.y + node.height && Math.max(first.y, second.y) > node.y;
  }
  return true;
}

function sharedLength(first: readonly { x: number; y: number }[], second: readonly { x: number; y: number }[]) {
  return first.slice(1).reduce((total, point, index) => {
    const previous = first[index];
    return (
      total +
      second.slice(1).reduce((shared, otherPoint, otherIndex) => {
        const otherPrevious = second[otherIndex];
        if (previous.y === point.y && otherPrevious.y === otherPoint.y && previous.y === otherPrevious.y)
          return shared + Math.max(0, Math.min(Math.max(previous.x, point.x), Math.max(otherPrevious.x, otherPoint.x)) - Math.max(Math.min(previous.x, point.x), Math.min(otherPrevious.x, otherPoint.x)));
        if (previous.x === point.x && otherPrevious.x === otherPoint.x && previous.x === otherPrevious.x)
          return shared + Math.max(0, Math.min(Math.max(previous.y, point.y), Math.max(otherPrevious.y, otherPoint.y)) - Math.max(Math.min(previous.y, point.y), Math.min(otherPrevious.y, otherPoint.y)));
        return shared;
      }, 0)
    );
  }, 0);
}

function hasCloseParallelSegment(first: readonly { x: number; y: number }[], second: readonly { x: number; y: number }[]) {
  return first.slice(1).some((point, index) => {
    const previous = first[index];
    return second.slice(1).some((otherPoint, otherIndex) => {
      const otherPrevious = second[otherIndex];
      const horizontal = previous.y === point.y && otherPrevious.y === otherPoint.y;
      const vertical = previous.x === point.x && otherPrevious.x === otherPoint.x;
      if (!horizontal && !vertical) return false;
      const coverage = horizontal
        ? Math.max(0, Math.min(Math.max(previous.x, point.x), Math.max(otherPrevious.x, otherPoint.x)) - Math.max(Math.min(previous.x, point.x), Math.min(otherPrevious.x, otherPoint.x)))
        : Math.max(0, Math.min(Math.max(previous.y, point.y), Math.max(otherPrevious.y, otherPoint.y)) - Math.max(Math.min(previous.y, point.y), Math.min(otherPrevious.y, otherPoint.y)));
      const separation = horizontal ? Math.abs(previous.y - otherPrevious.y) : Math.abs(previous.x - otherPrevious.x);
      return coverage > 1 && separation < 14;
    });
  });
}

test("routes a checkout database binding around the API card instead of suggesting a direct service link", () => {
  const boxes = new Map([
    ["checkout", box(40, 40)],
    ["api", box(280, 40)],
    ["primary", box(520, 40)],
  ]);
  const [route] = routeEdges([{ source: "checkout", target: "primary" }], boxes);
  assert.ok(route.points.length >= 5);
  for (const [first, second] of route.points.slice(1).map((point, index) => [route.points[index], point] as const))
    assert.equal(intersectsInterior(first, second, boxes.get("api")!), false);
  assert.notEqual(route.labelY, 87);
});

test("separates crowded ports on the same side of a service", () => {
  const boxes = new Map([
    ["api", box(40, 40)],
    ["one", box(360, -80)],
    ["two", box(360, 80)],
    ["three", box(360, 240)],
  ]);
  const routes = routeEdges(
    [
      { source: "api", target: "one" },
      { source: "api", target: "two" },
      { source: "api", target: "three" },
    ],
    boxes,
  );
  assert.equal(new Set(routes.map((route) => route.y1)).size, 3);
  assert.ok(routes.every((route) => route.x1 === 230));
});

test("handles vertical stacks, self loops, absent nodes, and negative coordinates deterministically", () => {
  const boxes = new Map([
    ["top", box(-230, -240)],
    ["bottom", box(-230, 40)],
  ]);
  const edges = [
    { source: "top", target: "bottom" },
    { source: "top", target: "top" },
    { source: "missing", target: "top" },
  ];
  const first = routeEdges(edges, boxes);
  assert.deepEqual(routeEdges(edges, boxes), first);
  assert.equal(first[0].verticalStack, true);
  assert.ok(first[1].points.length >= 4);
  assert.deepEqual(first[2].points, []);
});

test("keeps the Northstar checkout binding distinct from the API and worker database routes", () => {
  const boxes = new Map([
    ["frontend", box(90, 72)],
    ["api", box(350, 72)],
    ["checkout", box(610, 72)],
    ["github-bot", box(90, 230)],
    ["worker", box(350, 230)],
    ["primary", box(90, 382)],
    ["cache", box(350, 382)],
  ]);
  const edges = [
    { source: "frontend", target: "api" },
    { source: "api", target: "primary" },
    { source: "api", target: "cache" },
    { source: "api", target: "worker" },
    { source: "github-bot", target: "api" },
    { source: "worker", target: "primary" },
    { source: "checkout", target: "primary" },
  ];
  const routes = routeEdges(edges, boxes);
  const checkout = routes[6];
  for (const [first, second] of checkout.points.slice(1).map((point, index) => [checkout.points[index], point] as const))
    assert.equal(intersectsInterior(first, second, boxes.get("api")!), false);
  assert.equal(sharedLength(checkout.points, routes[1].points), 0);
  assert.equal(sharedLength(checkout.points, routes[5].points), 0);
  assert.equal(hasCloseParallelSegment(checkout.points, routes[2].points), false);
});

test("keeps Northstar mobile routes inside the Canvas gutter and visually separated", () => {
  const boxes = new Map([
    ["frontend", box(24, 72, 150, 82)],
    ["api", box(214, 72, 150, 82)],
    ["checkout", box(24, 198, 150, 82)],
    ["github-bot", box(24, 360, 150, 82)],
    ["worker", box(214, 360, 150, 82)],
    ["primary", box(24, 512, 150, 82)],
    ["cache", box(214, 512, 150, 82)],
  ]);
  const edges = [
    { source: "frontend", target: "api" },
    { source: "api", target: "primary" },
    { source: "api", target: "cache" },
    { source: "api", target: "worker" },
    { source: "github-bot", target: "api" },
    { source: "worker", target: "primary" },
    { source: "checkout", target: "primary" },
  ];
  const routes = routeEdges(edges, boxes);
  const points = routes.flatMap((route) => route.points);
  assert.ok(Math.min(...points.map((point) => point.x)) >= 8);
  assert.ok(Math.max(...points.map((point) => point.x)) <= 380);
  assert.equal(hasCloseParallelSegment(routes[6].points, routes[2].points), false);
});
