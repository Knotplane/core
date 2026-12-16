export type StateRefreshKind = "manual" | "poll";

export type StateRefreshToken = Readonly<{
  kind: StateRefreshKind;
  manualVersion: number;
  pollVersion: number;
}>;

/**
 * Accepts only the newest state response that is still relevant to the view.
 * A user action starts a manual refresh and prevents overlapping timer polls
 * from overwriting the state it receives.
 */
export class StateRefreshCoordinator {
  private disposed = false;
  private manualVersion = 0;
  private pollVersion = 0;
  private activePoll = false;
  private activeManualRefreshes = 0;

  begin(kind: StateRefreshKind): StateRefreshToken | null {
    if (kind === "manual") {
      this.manualVersion += 1;
      this.activeManualRefreshes += 1;
      return {
        kind,
        manualVersion: this.manualVersion,
        pollVersion: this.pollVersion,
      };
    }

    // A timer must never keep starting more requests than the Control can
    // answer. The in-flight poll is allowed to finish unless a manual refresh
    // supersedes it.
    if (this.activePoll || this.activeManualRefreshes > 0) return null;
    this.activePoll = true;
    this.pollVersion += 1;
    return {
      kind,
      manualVersion: this.manualVersion,
      pollVersion: this.pollVersion,
    };
  }

  canCommit(token: StateRefreshToken) {
    if (this.disposed) return false;
    if (token.kind === "manual") return token.manualVersion === this.manualVersion;
    return (
      this.activeManualRefreshes === 0 &&
      token.manualVersion === this.manualVersion &&
      token.pollVersion === this.pollVersion
    );
  }

  finish(token: StateRefreshToken) {
    if (token.kind === "manual") this.activeManualRefreshes = Math.max(0, this.activeManualRefreshes - 1);
    else this.activePoll = false;
  }

  dispose() {
    this.disposed = true;
  }
}
