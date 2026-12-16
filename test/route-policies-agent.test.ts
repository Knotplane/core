import assert from "node:assert/strict";
import test from "node:test";
import type { DockerResponse, DockerTransport } from "../src/agent/docker.ts";
import { RoutePoliciesAgent } from "../src/agent/route-policies.ts";

const request = {
  instanceId: "2badd766-fef1-4ce6-b15b-d90afe6a37ab",
  projectId: "a6bc9f77-c9fd-45d3-b340-68b3d1d68dc8",
  environmentId: "d2b20f4c-72f1-48b1-a1c7-e8a2bc2a2c61",
  serviceId: "cc641b9a-d1b1-4ec5-9f7c-5b63e5422af8",
  revisionId: "b3f3e7b5-412e-4be3-bc3b-15ccb96288a4",
  kind: "web",
  port: 3000,
  domains: ["route.example.test"],
  desired: "running",
};
type Container = {
  id: string;
  labels: Record<string, string>;
  running: boolean;
};
class Docker implements DockerTransport {
  containers = new Map<string, Container>([["old", {
    id: "old",
    running: true,
    labels: {
      "io.knotplane.managed": "true",
      "io.knotplane.route-policy-proxy": "true",
      "io.knotplane.instance-id": request.instanceId,
      "io.knotplane.project-id": request.projectId,
      "io.knotplane.environment-id": request.environmentId,
      "io.knotplane.service-id": request.serviceId,
    },
  }]]);
  next = 1;
  fail: "create" | "start" | null = null;
  failPolicyList = false;
  execPolls = 0;
  async request(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<DockerResponse> {
    if (path.startsWith("/containers/json")) {
      const decoded = decodeURIComponent(path);
      if (decoded.includes("com.docker.compose.service=ingress")) {
        return { status: 200, body: [{ Id: "ingress" }] };
      }
      if (this.failPolicyList) return { status: 500, body: {} };
      return {
        status: 200,
        body: [...this.containers.values()].map((item) => ({
          Id: item.id,
          Labels: item.labels,
        })),
      };
    }
    if (path === "/containers/ingress/json") {
      return {
        status: 200,
        body: {
          NetworkSettings: {
            Networks: {
              [`knotplane-env-${request.environmentId}`]: {
                IPAddress: "172.20.0.2",
              },
            },
          },
        },
      };
    }
    if (path.startsWith("/containers/create")) {
      if (this.fail === "create") return { status: 500, body: {} };
      const id = `new-${this.next++}`;
      this.containers.set(id, {
        id,
        running: false,
        labels: (body as { Labels: Record<string, string> }).Labels,
      });
      return { status: 201, body: { Id: id } };
    }
    const start = path.match(/^\/containers\/([^/]+)\/start$/);
    if (start) {
      if (this.fail === "start") return { status: 500, body: {} };
      const item = this.containers.get(start[1]);
      if (item) item.running = true;
      return { status: 204, body: {} };
    }
    if (path.startsWith("/exec/") && path.endsWith("/json")) {
      this.execPolls += 1;
      return this.execPolls === 1
        ? { status: 200, body: { Running: true } }
        : { status: 200, body: { ExitCode: 0, Running: false } };
    }
    if (path.includes("/exec")) return { status: 201, body: { Id: "probe" } };
    if (method === "DELETE") {
      const id = path.match(/^\/containers\/([^?]+)/)?.[1] ?? "";
      this.containers.delete(id);
      return { status: 204, body: {} };
    }
    return { status: 200, body: {} };
  }
}
class Routes {
  fail = false;
  failUnpublish = false;
  target: string | null = null;
  async publish(route: { target: string }) {
    if (this.fail) throw new Error("publish failed");
    this.target = route.target;
  }
  async unpublish() {
    if (this.failUnpublish) throw new Error("unpublish failed");
  }
}
function input(desired: "running" | "stopped" = "running") {
  return {
    request: { ...request, desired },
    config: {
      serviceId: request.serviceId,
      backendHost: "web.knotplane.internal",
      backendPort: 3000,
      signingKey: "k".repeat(32),
      policies: [{ id: "policy", pathPrefix: "/", mode: "public" as const }],
    },
  };
}

test("route proxy remains published when post-publish cleanup listing fails", async () => {
  const previous = process.env.KNOTPLANE_COMPOSE_PROJECT;
  process.env.KNOTPLANE_COMPOSE_PROJECT = "route-test";
  const docker = new Docker(),
    routes = new Routes(),
    agent = new RoutePoliciesAgent(docker, routes as never);
  try {
    docker.failPolicyList = true;
    const result = await agent.execute("sync", input()) as { target: string };
    assert.equal(routes.target, result.target);
    assert.equal(
      [...docker.containers.values()].some((item) => item.id !== "old"),
      true,
    );
    assert.equal(docker.containers.has("old"), true);
  } finally {
    if (previous === undefined) delete process.env.KNOTPLANE_COMPOSE_PROJECT;
    else process.env.KNOTPLANE_COMPOSE_PROJECT = previous;
  }
});

test("remove keeps old proxy when direct publish fails", async () => {
  const docker = new Docker(), routes = new Routes();
  routes.fail = true;
  const agent = new RoutePoliciesAgent(docker, routes as never);
  await assert.rejects(
    () => agent.execute("remove", input()),
    /publish failed/,
  );
  assert.equal(docker.containers.has("old"), true);
});

test("remove keeps old proxy when route unpublish fails", async () => {
  const docker = new Docker(), routes = new Routes();
  routes.failUnpublish = true;
  const agent = new RoutePoliciesAgent(docker, routes as never);
  await assert.rejects(
    () => agent.execute("remove", input("stopped")),
    /unpublish failed/,
  );
  assert.equal(docker.containers.has("old"), true);
});

for (const failure of ["create", "start", "publish"] as const) {
  test(`route proxy retains old proxy when ${failure} fails and succeeds on retry`, async () => {
    const previous = process.env.KNOTPLANE_COMPOSE_PROJECT;
    process.env.KNOTPLANE_COMPOSE_PROJECT = "route-test";
    const docker = new Docker(), routes = new Routes();
    if (failure === "publish") routes.fail = true;
    else docker.fail = failure;
    const agent = new RoutePoliciesAgent(docker, routes as never);
    try {
      await assert.rejects(
        () => agent.execute("sync", input()),
        /failed|500|Route policy/,
      );
      assert.ok(docker.containers.has("old"));
      docker.fail = null;
      routes.fail = false;
      const result = await agent.execute("sync", input()) as { target: string };
      assert.match(result.target, /^knotplane-route-/);
      assert.equal(docker.containers.has("old"), false);
    } finally {
      if (previous === undefined) delete process.env.KNOTPLANE_COMPOSE_PROJECT;
      else process.env.KNOTPLANE_COMPOSE_PROJECT = previous;
    }
  });
}
