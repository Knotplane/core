import { useMemo, useState } from "react";
import { api } from "./api";
import type { DashboardDraft, DashboardRecord } from "./dashboard-types";
import {
  allowedChangeActions,
  changeDescription,
  logicalBindings,
  pendingChanges,
  record,
  scopedDrafts,
  text,
} from "./changes-model";

export type ChangesProps = {
  changes: DashboardRecord[];
  services: DashboardRecord[];
  resources: DashboardRecord[];
  environment: DashboardRecord | null;
  drafts: Record<string, DashboardDraft>;
  setDrafts: (drafts: Record<string, DashboardDraft>) => void;
  refresh: () => Promise<void>;
  toast: (message: string, error?: boolean) => void;
};

const protectedEnvironment = (environment: DashboardRecord | null) =>
  Boolean(environment?.protected || ["production", "prod"].includes(text(environment?.name).toLowerCase()));

const actionLabel: Record<string, string> = {
  approve: "承認",
  reject: "却下",
  apply: "適用",
  retry: "再試行",
  discard: "破棄",
};

/** Pending Change plans plus the local Binding/RPC draft for the selected environment. */
export function Changes({
  changes,
  services,
  resources,
  environment,
  drafts,
  setDrafts,
  refresh,
  toast,
}: ChangesProps) {
  const [busyChangeId, setBusyChangeId] = useState<string | null>(null);
  const environmentId = text(environment?.id) || null;
  const pending = useMemo(() => pendingChanges(changes, environmentId), [changes, environmentId]);
  const draftServices = useMemo(
    () => services.filter((service) => Boolean(drafts[text(service.id)])),
    [drafts, services],
  );

  const act = async (change: DashboardRecord, action: ReturnType<typeof allowedChangeActions>[number]) => {
    const id = text(change.id);
    if (!id || busyChangeId) return;
    setBusyChangeId(id);
    try {
      await api(`/changes/${encodeURIComponent(id)}/${action}`, {
        method: "POST",
        body: { specHash: change.specHash },
      });
      await refresh();
      toast(action === "apply" ? "変更の適用を開始しました" : "変更を更新しました");
    } catch (error) {
      toast(error instanceof Error ? error.message : "変更を更新できませんでした", true);
    } finally {
      setBusyChangeId(null);
    }
  };

  const stage = async () => {
    if (!environment || !draftServices.length || busyChangeId) return;
    setBusyChangeId("draft");
    try {
      const stagedServices = draftServices.map((service) => {
        const draft = drafts[text(service.id)]!;
        return {
          name: text(service.name),
          kind: text(service.kind),
          ...(service.git ? { git: service.git } : { image: service.image }),
          ...(service.kind === "web" && service.port
            ? {
                port: service.port,
                domains: Array.isArray(service.domains) ? service.domains : [],
                ...(service.exposure && typeof service.exposure === "object" ? { exposure: service.exposure } : {}),
              }
            : {}),
          bindings: logicalBindings(draft.bindings, resources),
          links: draft.links,
          limits: record(service.limits),
          ...(service.rpc ? { rpc: service.rpc } : {}),
          ...(Object.keys(draft.rpcBindings).length ? { rpcBindings: draft.rpcBindings } : {}),
          ...(Array.isArray(service.preDeploy) ? { preDeploy: service.preDeploy } : {}),
        };
      });
      const change = record(
        await api("/changes", {
          method: "POST",
          body: { environmentId: environment.id, services: stagedServices },
        }),
      );
      // Removing only the selected environment's service drafts keeps a user
      // editing another environment from losing their work.
      setDrafts(scopedDrafts(drafts, draftServices));
      if (!protectedEnvironment(environment)) {
        await api(`/changes/${encodeURIComponent(text(change.id))}/apply`, {
          method: "POST",
          body: { specHash: change.specHash },
        });
      }
      await refresh();
      toast(protectedEnvironment(environment) ? "Bindingをステージしました" : "Bindingの適用を開始しました");
    } catch (error) {
      toast(error instanceof Error ? error.message : "Bindingを保存できませんでした", true);
    } finally {
      setBusyChangeId(null);
    }
  };

  const discardDraft = () => setDrafts(scopedDrafts(drafts, draftServices));

  if (!pending.length && !draftServices.length) return null;
  return (
    <section className="changes-drawer" aria-label="未適用の変更">
      <div className="changes-title">
        <span className="count">{pending.length + draftServices.length}</span>
        <strong>未適用の変更</strong>
      </div>
      <div className="changes-list">
        {draftServices.length ? (
          <article className="change-card change-row draft-row">
            <div>
              <strong>{draftServices.length}件の接続変更</strong>
              <p>未保存の下書き</p>
            </div>
            <div className="change-actions">
              <button
                className="tiny primary"
                type="button"
                disabled={busyChangeId !== null}
                onClick={() => void stage()}
              >
                {busyChangeId === "draft" ? "保存中…" : "確認して保存"}
              </button>
              <button className="tiny" type="button" disabled={busyChangeId !== null} onClick={discardDraft}>
                破棄
              </button>
            </div>
          </article>
        ) : null}
        {pending.map((change) => {
          const id = text(change.id);
          const status = text(change.status) || "pending";
          const summary = changeDescription(change);
          const actions = allowedChangeActions(status);
          const busy = busyChangeId === id;
          return (
            <article className="change-card change-row" key={id} data-change-status={status}>
              <div>
                <strong>{summary.title}</strong>
                <p>
                  {status}
                  {summary.detail ? ` · ${summary.detail}` : ""}
                </p>
              </div>
              {actions.length ? (
                <div className="change-actions">
                  {actions.map((action) => (
                    <button
                      className={`tiny${action === "approve" || action === "apply" ? " primary" : ""}${action === "discard" ? " quiet" : ""}`}
                      type="button"
                      key={action}
                      disabled={busyChangeId !== null}
                      onClick={() => void act(change, action)}
                    >
                      {busy ? "処理中…" : actionLabel[action]}
                    </button>
                  ))}
                </div>
              ) : null}
            </article>
          );
        })}
      </div>
    </section>
  );
}
