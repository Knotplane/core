import http from "node:http";

const maximumRequestBytes = 1_048_576;

export type WakeProxyConfig = {
  agentUrl: string;
  serviceId: string;
  token: string;
  backendHost: string;
  backendPort: number;
  wakeTimeoutMs?: number;
  wakeConcurrency?: number;
};

type Headers = http.IncomingHttpHeaders;

function withoutHopByHopHeaders(headers: Headers): Headers {
  const cleaned = { ...headers };
  const nominated = typeof cleaned.connection === "string" ? cleaned.connection.split(",") : [];
  for (const header of ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", ...nominated]) {
    delete cleaned[header.trim().toLowerCase()];
  }
  return cleaned;
}

export function createWakeProxyServer(config: WakeProxyConfig): http.Server {
  let waking: Promise<void> | null = null;
  const wakeTimeoutMs = config.wakeTimeoutMs ?? 30_000;
  const wakeConcurrency = config.wakeConcurrency ?? 16;
  if (!Number.isInteger(wakeTimeoutMs) || wakeTimeoutMs < 1_000 || wakeTimeoutMs > 120_000 ||
    !Number.isInteger(wakeConcurrency) || wakeConcurrency < 1 || wakeConcurrency > 64)
    throw new Error("Wake proxy limits are invalid");
  let active = 0;

  function ensureAwake(): Promise<void> {
    if (waking) return waking;
    const payload = JSON.stringify({ serviceId: config.serviceId, token: config.token });
    const work = new Promise<void>((resolve, reject) => {
      const request = http.request(`${config.agentUrl}/wake`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) },
      timeout: wakeTimeoutMs,
    }, (response) => {
      response.resume();
      response.on("end", () => {
        if ((response.statusCode ?? 500) >= 300) reject(new Error("Wake request failed"));
        else resolve();
      });
    });
    request.once("timeout", () => request.destroy(new Error("Wake request timed out")));
    request.once("error", reject);
      request.end(payload);
    }).finally(() => { waking = null; });
    waking = work;
    return work;
  }

  function recordAccess(delta: 1 | -1): void {
    const payload = JSON.stringify({ serviceId: config.serviceId, token: config.token, delta });
    const request = http.request(`${config.agentUrl}/platform/scaling/access`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) },
      timeout: 1_000,
    }, (response) => { response.resume(); });
    // Request accounting informs capacity only. It must never decide whether a
    // user request reaches the running service.
    request.once("timeout", () => request.destroy());
    request.once("error", () => undefined);
    request.end(payload);
  }

  async function body(request: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const part = Buffer.from(chunk as Buffer);
    length += part.length;
    if (length > maximumRequestBytes) throw new Error("Request body is too large");
    chunks.push(part);
  }
  return Buffer.concat(chunks);
  }

  async function forward(request: http.IncomingMessage, response: http.ServerResponse, payload: Buffer): Promise<void> {
  const deadline = Date.now() + wakeTimeoutMs;
    let lastError: unknown;
  while (Date.now() < deadline && !response.headersSent) {
    try {
      await new Promise<void>((resolve, reject) => {
        const upstream = http.request({
          hostname: config.backendHost,
          port: config.backendPort,
          method: request.method,
          path: request.url,
          headers: { ...withoutHopByHopHeaders(request.headers), "content-length": String(payload.length) },
          timeout: Math.min(3_000, Math.max(100, deadline - Date.now())),
        }, (upstreamResponse) => {
          response.writeHead(upstreamResponse.statusCode ?? 502, withoutHopByHopHeaders(upstreamResponse.headers));
          upstreamResponse.pipe(response);
          resolve();
        });
        upstream.once("timeout", () => upstream.destroy(new Error("Backend timed out")));
        upstream.once("error", reject);
        upstream.end(payload);
      });
      return;
    } catch (error) {
      lastError = error;
      // Retrying after bytes could have reached an application risks replaying
      // a non-idempotent write. ECONNREFUSED is raised before a connection is
      // established, which is the expected short window while a cold service
      // is starting.
      if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Backend did not become ready");
  }

  return http.createServer(async (request, response) => {
  if (active >= wakeConcurrency) {
    response.writeHead(503, { "content-type": "text/plain; charset=utf-8", "retry-after": "1" });
    response.end("Knotplane service is waking at capacity");
    request.resume();
    return;
  }
  active += 1;
  recordAccess(1);
  try {
    const payload = await body(request);
    await ensureAwake();
    await forward(request, response, payload);
  } catch (error) {
    if (response.headersSent) return;
    const status = error instanceof Error && error.message === "Request body is too large" ? 413 : 503;
    response.writeHead(status, { "content-type": "text/plain; charset=utf-8", ...(status === 503 ? { "retry-after": "1" } : {}) });
    response.end(status === 413 ? "Request body is too large" : "Knotplane service did not become ready");
  } finally {
    active -= 1;
    recordAccess(-1);
  }
  });
}

function configurationFromEnvironment(): WakeProxyConfig & { port: number } {
  const agentUrl = process.env.KNOTPLANE_WAKE_AGENT_URL ?? "";
  const serviceId = process.env.KNOTPLANE_WAKE_SERVICE_ID ?? "";
  const token = process.env.KNOTPLANE_WAKE_TOKEN ?? "";
  const backendHost = process.env.KNOTPLANE_WAKE_BACKEND_HOST ?? "";
  const backendPort = Number.parseInt(process.env.KNOTPLANE_WAKE_BACKEND_PORT ?? "", 10);
  const wakeTimeoutMs = Number.parseInt(process.env.KNOTPLANE_WAKE_TIMEOUT_MS ?? "30000", 10);
  const wakeConcurrency = Number.parseInt(process.env.KNOTPLANE_WAKE_CONCURRENCY ?? "16", 10);
  const port = Number.parseInt(process.env.PORT ?? "8080", 10);
  if (!/^http:\/\/agent:4321$/.test(agentUrl) || !/^[0-9a-f-]{36}$/i.test(serviceId) || token.length < 32 ||
    !/^[a-z0-9-]{1,63}$/i.test(backendHost) || !Number.isInteger(backendPort) || backendPort < 1 || backendPort > 65535 ||
    !Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(wakeTimeoutMs) || wakeTimeoutMs < 1_000 || wakeTimeoutMs > 120_000 ||
    !Number.isInteger(wakeConcurrency) || wakeConcurrency < 1 || wakeConcurrency > 64) {
    throw new Error("Wake proxy configuration is invalid");
  }
  return { agentUrl, serviceId, token, backendHost, backendPort, wakeTimeoutMs, wakeConcurrency, port };
}

if (process.argv[1]?.endsWith("/wake-proxy.ts")) {
  const { port, ...config } = configurationFromEnvironment();
  createWakeProxyServer(config).listen(port, "0.0.0.0");
}
