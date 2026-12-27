import { constants, promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";

const maxStatusBytes = 16 * 1024;
const states = new Set(["idle", "unknown", "queued", "running", "succeeded", "failed"]);

export type HostUpdateStatus = {
  version: 1;
  state: "idle" | "unknown" | "queued" | "running" | "succeeded" | "failed";
  requestId?: string;
  requestedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  releaseId?: string;
  error?: string;
  currentReleaseId?: string;
  latestReleaseId?: string;
  updateAvailable?: boolean;
  checkedAt?: string;
};

export type HostUpdateRequest = {
  version: 1;
  operation: "update";
  requestId: string;
  requestedAt: string;
  requestedBy: string;
};

export class HostUpdateError extends Error {
  readonly status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.name = "HostUpdateError";
    this.status = status;
  }
}

/**
 * The Control container can only request the fixed, verified host update.
 * A root-owned systemd unit consumes request.json. No release location,
 * command, or version ever crosses this boundary.
 */
export class HostUpdateControl {
  private readonly requestPath: string;
  private readonly statusPath: string;
  private readonly directory: string;

  constructor(directory: string) {
    if (!directory.startsWith("/")) throw new Error("Host update directory must be absolute");
    this.directory = resolve(directory);
    this.requestPath = join(this.directory, "request");
    this.statusPath = join(this.directory, "status.json");
  }

  static fromEnvironment(): HostUpdateControl | null {
    const directory = process.env.KNOTPLANE_UPDATE_DIRECTORY?.trim();
    return directory ? new HostUpdateControl(directory) : null;
  }

  async status(): Promise<{ available: boolean; status: HostUpdateStatus | null; reason?: string }> {
    try {
      await fs.access(this.directory, constants.R_OK | constants.W_OK);
    } catch {
      return { available: false, status: null, reason: "このホストでは管理画面から更新できません" };
    }
    try {
      return { available: true, status: await this.readStatus() };
    } catch (failure) {
      if (failure instanceof HostUpdateError) return { available: true, status: null, reason: failure.message };
      return { available: true, status: null, reason: "更新状態を確認できません" };
    }
  }

  async request(requestedBy: string): Promise<HostUpdateStatus> {
    const current = await this.status();
    if (!current.available) throw new HostUpdateError(current.reason ?? "このホストでは管理画面から更新できません", 503);
    if (current.status?.state === "queued" || current.status?.state === "running") {
      throw new HostUpdateError("更新はすでに実行中です");
    }
    if (!current.status || current.status.updateAvailable !== true) {
      throw new HostUpdateError("更新できる公開済みリリースがありません");
    }
    const request: HostUpdateRequest = {
      version: 1,
      operation: "update",
      requestId: randomUUID(),
      requestedAt: new Date().toISOString(),
      requestedBy,
    };
    const temporary = join(this.directory, `.request-${request.requestId}`);
    const content = [
      "version=1",
      "operation=update",
      `request_id=${request.requestId}`,
      `requested_at=${request.requestedAt}`,
      `requested_by=${request.requestedBy}`,
      "",
    ].join("\n");
    try {
      await fs.writeFile(temporary, content, { encoding: "utf8", mode: 0o640, flag: "wx" });
      try {
        await fs.link(temporary, this.requestPath);
      } catch (failure) {
        if ((failure as NodeJS.ErrnoException).code === "EEXIST") {
          throw new HostUpdateError("更新はすでに要求されています");
        }
        throw failure;
      }
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
    return { version: 1, state: "queued", requestId: request.requestId, requestedAt: request.requestedAt };
  }

  private async readStatus(): Promise<HostUpdateStatus | null> {
    let text: string;
    try {
      const info = await fs.stat(this.statusPath);
      if (!info.isFile() || info.size > maxStatusBytes) throw new HostUpdateError("更新状態の形式が不正です");
      text = await fs.readFile(this.statusPath, "utf8");
    } catch (failure) {
      if ((failure as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw failure;
    }
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new HostUpdateError("更新状態の形式が不正です"); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new HostUpdateError("更新状態の形式が不正です");
    const item = value as Record<string, unknown>;
    if (item.version !== 1 || typeof item.state !== "string" || !states.has(item.state)) {
      throw new HostUpdateError("更新状態の形式が不正です");
    }
    const needsRequest = item.state !== "idle" && item.state !== "unknown";
    if (needsRequest && (typeof item.requestId !== "string" || typeof item.requestedAt !== "string")) throw new HostUpdateError("更新状態の形式が不正です");
    const optional = (name: string, max = 200) => typeof item[name] === "string" && item[name].length <= max ? item[name] : undefined;
    return {
      version: 1,
      state: item.state as HostUpdateStatus["state"],
      ...(typeof item.requestId === "string" ? { requestId: item.requestId } : {}),
      ...(typeof item.requestedAt === "string" ? { requestedAt: item.requestedAt } : {}),
      ...(optional("startedAt") ? { startedAt: optional("startedAt") } : {}),
      ...(optional("finishedAt") ? { finishedAt: optional("finishedAt") } : {}),
      ...(optional("releaseId") ? { releaseId: optional("releaseId") } : {}),
      ...(optional("error", 500) ? { error: optional("error", 500) } : {}),
      ...(optional("currentReleaseId") ? { currentReleaseId: optional("currentReleaseId") } : {}),
      ...(optional("latestReleaseId") ? { latestReleaseId: optional("latestReleaseId") } : {}),
      ...(typeof item.updateAvailable === "boolean" ? { updateAvailable: item.updateAvailable } : {}),
      ...(optional("checkedAt") ? { checkedAt: optional("checkedAt") } : {}),
    };
  }
}
