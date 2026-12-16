import type { AgentClient } from "./agent-client.ts";
import type { Backups } from "./backups.ts";
import type { Changes } from "./changes.ts";
import type { Store } from "./store.ts";

/**
 * Narrow, shared dependency contract for the P1D/P2 control modules.
 * Individual domains receive this context only after authentication, scope,
 * environment-lifecycle, and capability checks have completed.
 */
export interface PlatformDeps {
  store: Store;
  agent: AgentClient;
  backups: Backups;
  changes: Changes;
}

export interface PlatformContext extends PlatformDeps {
  environmentId: string;
  projectId: string;
  groupId: string;
  owner: boolean;
  /** Present only when the capability verifier accepted this exact audience. */
  audience?: string;
}
