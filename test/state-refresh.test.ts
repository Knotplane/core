import assert from "node:assert/strict";
import test from "node:test";
import { StateRefreshCoordinator, type StateRefreshToken } from "../web/state-refresh.ts";

function token(value: StateRefreshToken | null): StateRefreshToken {
  if (!value) throw new Error("Expected a refresh token");
  return value;
}

test("manual state refresh wins over an older timer poll", () => {
  const coordinator = new StateRefreshCoordinator();
  const slowPoll = token(coordinator.begin("poll"));
  const manual = token(coordinator.begin("manual"));

  assert.equal(coordinator.canCommit(manual), true);
  coordinator.finish(manual);
  assert.equal(coordinator.canCommit(slowPoll), false);
});

test("timer polling skips while a manual refresh is active", () => {
  const coordinator = new StateRefreshCoordinator();
  const manual = token(coordinator.begin("manual"));
  const overlappingPoll = coordinator.begin("poll");

  assert.equal(overlappingPoll, null);
  assert.equal(coordinator.canCommit(manual), true);
  coordinator.finish(manual);
});

test("a deliberately delayed poll cannot roll back a completed action refresh", async () => {
  const coordinator = new StateRefreshCoordinator();
  let releasePoll: ((value: "stale") => void) | undefined;
  const delayedPoll = new Promise<"stale">((resolve) => {
    releasePoll = resolve;
  });
  const committed: string[] = [];
  const pollToken = token(coordinator.begin("poll"));
  const settlePoll = delayedPoll.then((value) => {
    if (coordinator.canCommit(pollToken)) committed.push(value);
    coordinator.finish(pollToken);
  });

  const actionToken = token(coordinator.begin("manual"));
  if (coordinator.canCommit(actionToken)) committed.push("fresh");
  coordinator.finish(actionToken);

  releasePoll?.("stale");
  await settlePoll;
  assert.deepEqual(committed, ["fresh"]);
});

test("a slow poll remains eligible when the next timer tick is skipped", () => {
  const coordinator = new StateRefreshCoordinator();
  const slowPoll = token(coordinator.begin("poll"));
  const skippedPoll = coordinator.begin("poll");

  assert.equal(skippedPoll, null);
  assert.equal(coordinator.canCommit(slowPoll), true);
  coordinator.finish(slowPoll);

  const nextPoll = token(coordinator.begin("poll"));
  assert.equal(coordinator.canCommit(nextPoll), true);
});

test("only the latest same-priority response and mounted view can commit", () => {
  const coordinator = new StateRefreshCoordinator();
  const olderManual = token(coordinator.begin("manual"));
  const latestManual = token(coordinator.begin("manual"));

  assert.equal(coordinator.canCommit(olderManual), false);
  assert.equal(coordinator.canCommit(latestManual), true);

  coordinator.dispose();
  assert.equal(coordinator.canCommit(latestManual), false);
});
