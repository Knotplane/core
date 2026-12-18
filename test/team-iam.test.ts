import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/control/app.ts";
import type { AgentClient } from "../src/control/agent-client.ts";
import type { Reconciler } from "../src/control/reconciler.ts";
import type { ResourceReconciler } from "../src/control/resource-reconciler.ts";
import { Store } from "../src/control/store.ts";

function request(path: string, body?: unknown, cookie?: string): Request {
  return new Request(`http://control.test${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(body === undefined ? {} : { "content-type": "application/json", origin: "http://control.test" }), ...(cookie ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("team invitation scopes access and revokes active sessions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "knotplane-team-"));
  const store = new Store(directory);
  const app = createApp({ allowPasswordSetupForTests: true,
    store, publicDir: directory, sessionTtlMs: 60_000, resources: store.resources,
    agent: { healthy: async () => true, logs: async () => ({ logs: "" }) } as unknown as AgentClient,
    reconciler: { reconcileOne: async () => undefined } as unknown as Reconciler,
    resourceReconciler: { reconcileOne: async () => undefined } as unknown as ResourceReconciler,
  });
  try {
    const setup = await app.request(request("/api/v1/setup", { token: store.setupToken(), password: "a safely long local password" }));
    const ownerCookie = setup.headers.get("set-cookie")!.split(";")[0]!;
    const project = await (await app.request(request("/api/v1/projects", { name: "Scoped" }, ownerCookie))).json() as { id: string };
    const environment = await (await app.request(request("/api/v1/environments", { projectId: project.id, name: "Development" }, ownerCookie))).json() as { id: string };
    const invitationResponse = await app.request(request("/api/v1/team/invitations", {
      email: "viewer@example.test", role: "viewer", environmentId: environment.id,
    }, ownerCookie));
    assert.equal(invitationResponse.status, 201);
    const invitation = await invitationResponse.json() as { token: string; invitation: { id: string } };
    assert.match(invitation.token, /^kp_inv_/);
    assert.equal(JSON.stringify(store.invitations()).includes(invitation.token), false);

    const redeem = await app.request(request("/api/v1/team/invitations/redeem", {
      token: invitation.token, password: "another safely long password", displayName: "Viewer",
    }));
    assert.equal(redeem.status, 201);
    const viewerCookie = redeem.headers.get("set-cookie")!.split(";")[0]!;
    const viewerState = await app.request(request("/api/v1/state", undefined, viewerCookie));
    assert.equal(viewerState.status, 200);
    const blocked = await app.request(request("/api/v1/services", {
      environmentId: environment.id, name: "denied", image: "busybox:1.36",
    }, viewerCookie));
    assert.equal(blocked.status, 403);
    const developerInvitation = await (await app.request(request("/api/v1/team/invitations", {
      email: "developer@example.test", role: "developer", projectId: project.id,
    }, ownerCookie))).json() as { token: string };
    const developerRedeem = await app.request(request("/api/v1/team/invitations/redeem", {
      token: developerInvitation.token, password: "developer safely long password",
    }));
    const developerCookie = developerRedeem.headers.get("set-cookie")!.split(";")[0]!;
    const deploy = await app.request(request("/api/v1/services", {
      environmentId: environment.id, name: "permitted", image: "busybox:1.36",
    }, developerCookie));
    assert.equal(deploy.status, 202);
    const teamAdmin = await app.request(request("/api/v1/team", undefined, developerCookie));
    assert.equal(teamAdmin.status, 403);
    const replacement = await (await app.request(request("/api/v1/team/invitations", {
      email: "viewer@example.test", role: "developer", projectId: project.id,
    }, ownerCookie))).json() as { token: string };
    const stolen = await app.request(request("/api/v1/team/invitations/redeem", {
      token: replacement.token, password: "a different safely long password",
    }));
    assert.equal(stolen.status, 401, "an invitation cannot silently take over an existing account");
    const acceptedWhileSignedIn = await app.request(request("/api/v1/team/invitations/redeem", {
      token: replacement.token, password: "a different safely long password",
    }, viewerCookie));
    assert.equal(acceptedWhileSignedIn.status, 201);
    const members = store.memberships();
    const viewer = members.find((member) => member.email === "viewer@example.test")!;
    assert.ok(viewer);
    assert.equal(store.revokeMembership(viewer.id, project.id, environment.id), true);
    const afterRevoke = await app.request(request("/api/v1/state", undefined, viewerCookie));
    assert.equal(afterRevoke.status, 401);
    assert.throws(() => store.redeemInvitation(invitation.token, "hash"), /invalid or expired/);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
