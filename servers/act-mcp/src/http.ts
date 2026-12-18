const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function checkedOrigin(value: string, localOnly = false): string {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.href !== url.origin + "/" ||
      !(url.protocol === "https:" || url.protocol === "http:") ||
      ((localOnly || url.protocol === "http:") && !loopback.has(url.hostname))) {
    throw new Error("Invalid server origin");
  }
  return url.origin;
}

export async function readJson(response: Response, maxBytes: number, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing response");
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    signal.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("Response too large");
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
