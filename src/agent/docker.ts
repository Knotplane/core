import http from "node:http";

export type DockerResponse = {
  status: number;
  body: unknown;
};

export interface DockerTransport {
  request(method: string, path: string, body?: unknown): Promise<DockerResponse>;
  requestBuffer?(method: string, path: string): Promise<{ status: number; body: Buffer }>;
}

export class DockerApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "DockerApiError";
    this.status = status;
  }
}

export class UnixDockerTransport implements DockerTransport {
  private readonly socketPath: string;
  private readonly timeoutMs: number;

  constructor(socketPath: string, timeoutMs = 10_000) {
    this.socketPath = socketPath;
    this.timeoutMs = timeoutMs;
  }

  async request(method: string, path: string, body?: unknown): Promise<DockerResponse> {
    const payload = body === undefined ? undefined : JSON.stringify(body);

    return new Promise((resolve, reject) => {
      const request = http.request(
        {
          socketPath: this.socketPath,
          method,
          path,
          headers: payload
            ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
            : undefined,
          timeout: this.timeoutMs,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let parsed: unknown = text;
            if (text) {
              try {
                parsed = JSON.parse(text) as unknown;
              } catch {
                // Docker may return an empty or plain-text response for successful operations.
              }
            }
            resolve({ status: response.statusCode ?? 500, body: parsed });
          });
        },
      );
      request.on("timeout", () => request.destroy(new Error("Docker API timed out")));
      request.on("error", reject);
      if (payload) request.write(payload);
      request.end();
    });
  }

  async requestBuffer(method: string, path: string): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const request = http.request(
        { socketPath: this.socketPath, method, path, timeout: this.timeoutMs },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => resolve({ status: response.statusCode ?? 500, body: Buffer.concat(chunks) }));
        },
      );
      request.on("timeout", () => request.destroy(new Error("Docker API timed out")));
      request.on("error", reject);
      request.end();
    });
  }
}

export function dockerErrorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "message" in body) {
    const message = (body as { message?: unknown }).message;
    if (typeof message === "string" && message) return message;
  }
  return fallback;
}

export async function dockerRequest(
  transport: DockerTransport,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const response = await transport.request(method, path, body);
  if (response.status < 200 || response.status >= 300) {
    throw new DockerApiError(dockerErrorMessage(response.body, `Docker API returned ${response.status}`), response.status);
  }
  return response.body;
}

/** Docker multiplexes non-TTY stdout and stderr in eight-byte framed chunks. */
export function decodeDockerLogStream(buffer: Buffer): string {
  if (buffer.length < 8) return buffer.toString("utf8");
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const size = buffer.readUInt32BE(offset + 4);
    const end = offset + 8 + size;
    if (end > buffer.length) return buffer.toString("utf8");
    chunks.push(buffer.subarray(offset + 8, end));
    offset = end;
  }
  return offset === buffer.length ? Buffer.concat(chunks).toString("utf8") : buffer.toString("utf8");
}
