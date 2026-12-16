/**
 * Reads a request or response without trusting Content-Length. The declared
 * length is only a cheap preflight: chunked peers and malicious peers still
 * have every received byte counted before it is retained in memory.
 */
export async function boundedUtf8(
  message: {
    headers: Headers;
    body: ReadableStream<Uint8Array<ArrayBufferLike>> | null;
  },
  maximum: number,
  label: string,
): Promise<string> {
  const declared = message.headers.get("content-length");
  if (declared !== null) {
    if (!/^(?:0|[1-9][0-9]*)$/.test(declared))
      throw new Error(`${label} has an invalid Content-Length`);
    if (Number(declared) > maximum)
      throw new Error(`${label} exceeds its size limit`);
  }
  if (!message.body) return "";

  const reader = message.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maximum) {
        // Stop a chunked or falsely-sized peer as soon as it crosses the
        // limit; do not drain an attacker-controlled body into memory.
        await reader.cancel(`${label} exceeds its size limit`).catch(() => undefined);
        throw new Error(`${label} exceeds its size limit`);
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const value = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  try {
    // Validate before decoding with Buffer so malformed UTF-8 never becomes a
    // replacement character that changes a signed request's raw bytes.
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);
  } catch {
    throw new Error(`${label} is not valid UTF-8`);
  }
  return value.toString("utf8");
}

export function jsonContentType(message: Pick<Request | Response, "headers">): boolean {
  return message.headers.get("content-type")?.toLowerCase().startsWith("application/json") === true;
}
