export type DashboardRecord = Record<string, unknown>;

export type DashboardApi = <T = unknown>(
  path: string,
  options?: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    idempotencyKey?: string;
  },
) => Promise<T>;

export type DashboardDraft = {
  bindings: Record<string, string>;
  links: Record<string, string>;
  rpcBindings: Record<string, unknown>;
};

export type InspectorProps = {
  item: DashboardRecord | null;
  services: DashboardRecord[];
  resources: DashboardRecord[];
  environment: DashboardRecord | null;
  data: DashboardRecord;
  drafts: Record<string, DashboardDraft>;
  api: DashboardApi;
  refresh: () => Promise<void>;
  toast: (message: string, error?: boolean) => void;
  onClose: () => void;
  onConnect: (service: DashboardRecord) => void;
  onOpenService: (service?: DashboardRecord) => void;
  onOpenResource: (resource?: DashboardRecord) => void;
  onOpenGit: (service: DashboardRecord) => void;
  onSelectEnvironment?: (environmentId: string) => void;
  initialTab?: "overview" | "network" | "rpc" | "git";
  initialRpcAlias?: string | null;
  onDraftChange: (serviceId: string, draft: DashboardDraft | null) => void;
};
