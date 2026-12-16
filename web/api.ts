export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export type ApiOptions = {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  idempotencyKey?: string;
};

let onAuthenticationFailure: (() => void) | null = null;

export function setAuthenticationFailureHandler(handler: (() => void) | null) {
  onAuthenticationFailure = handler;
}

function apiPath(path: string) {
  return `/api/v1/${path.replace(/^\/+/, "")}`;
}

export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  const headers = new Headers({ accept: "application/json", ...options.headers });
  if (options.body !== undefined) headers.set("content-type", "application/json");
  if (options.idempotencyKey) headers.set("idempotency-key", options.idempotencyKey);
  else if (options.body !== undefined && !headers.has("idempotency-key")) headers.set("idempotency-key", crypto.randomUUID());
  const response = await fetch(apiPath(path), {
    method,
    headers,
    credentials: "same-origin",
    signal: options.signal,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const contentType = response.headers.get("content-type") ?? "";
  const value = contentType.includes("application/json")
    ? await response.json().catch(() => null)
    : await response.text();
  if (!response.ok) {
    // Login and passkey flows use 401 to express an invalid credential. A
    // global session transition here would discard their inline feedback.
    if (response.status === 401 && !/^(login|passkeys\/)/.test(path.replace(/^\/+/, ""))) onAuthenticationFailure?.();
    const message = value && typeof value === "object" && "error" in value
      ? String(value.error)
      : typeof value === "string" && value ? value : `Request failed (${response.status})`;
    throw new ApiError(response.status, message);
  }
  return value as T;
}
