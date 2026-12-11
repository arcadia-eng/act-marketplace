import { once } from "node:events";
import { BoatError, configureProxyEnvironment, row } from "./boat-client";
import { callTool, toolList } from "./tools";
import pkg from "../package.json";

declare const BOAT_MCP_ALLOW_TEST_BASE_URL: boolean;

function bootWithCleanEnvironment() {
  const diagnostics = process.env.BUN_CONFIG_VERBOSE_FETCH !== undefined || process.env.NODE_DEBUG !== undefined;
  delete process.env.BUN_CONFIG_VERBOSE_FETCH;
  delete process.env.NODE_DEBUG;
  const keep = process.env.BOAT_API_KEY?.trim().startsWith("keep-placeholder-") === true;
  const proxy = configureProxyEnvironment(keep);
  if (!diagnostics && !proxy) return;
  const compiled = typeof BOAT_MCP_ALLOW_TEST_BASE_URL !== "undefined" && !BOAT_MCP_ALLOW_TEST_BASE_URL;
  const entry = compiled ? [] : ["--no-env-file", Bun.main];
  try {
    process.execve?.(process.execPath, [process.execPath, ...entry, ...process.argv.slice(2)], process.env);
  } catch {
    process.exit(1);
  }
  process.exit(1);
}

bootWithCleanEnvironment();

type Id = string | number | null;
const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const maxLine = 128 * 1024;
const maxBufferedInput = 1024 * 1024;
const maxInputChunks = 256;
const maxInFlight = 16;
const pending = new Set<Promise<void>>();
const active = new Map<Id, AbortController>();
let phase: "new" | "initializing" | "ready" = "new";

type Outbound = { message: object; signal?: AbortSignal; done: () => void };
const maxOutbound = 64;
const outbound: Outbound[] = [];
let writer: Promise<void> | undefined;
let space: ReturnType<typeof Promise.withResolvers<void>> | undefined;
const transport = new AbortController();

function releaseSpace() {
  const waiting = space;
  space = undefined;
  waiting?.resolve();
}

function stopTransport(failed: boolean) {
  if (transport.signal.aborted) return;
  if (failed) process.exitCode = 1;
  transport.abort();
  process.stdin.pause();
  process.stdin.destroy();
  for (const controller of active.values()) controller.abort();
  for (const entry of outbound.splice(0)) entry.done();
  releaseSpace();
  process.stdout.destroy();
  setImmediate(() => process.exit(process.exitCode ?? 0));
}

process.stdout.on("error", () => stopTransport(true));
process.stdout.on("close", () => stopTransport(true));

function outputSpace() {
  space ??= Promise.withResolvers<void>();
  return space.promise;
}

async function drain() {
  try {
    while (!transport.signal.aborted && outbound.length > 0) {
      const entry = outbound.shift()!;
      releaseSpace();
      try {
        if (entry.signal?.aborted) continue;
        if (!process.stdout.writable) {
          stopTransport(true);
          return;
        }
        if (!process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...entry.message }) + "\n") && !transport.signal.aborted) {
          await once(process.stdout, "drain", { signal: transport.signal });
        }
      } finally {
        entry.done();
      }
    }
  } catch {
    stopTransport(true);
  } finally {
    writer = undefined;
  }
}

async function send(message: object, signal?: AbortSignal) {
  while (outbound.length >= maxOutbound) await outputSpace();
  if (transport.signal.aborted || signal?.aborted) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  outbound.push({ message, signal, done: resolve });
  writer ??= Promise.resolve().then(drain);
  await promise;
}

function fail(id: Id, code: number, message: string) {
  return send({ id, error: { code, message } });
}

function result(id: Id, value: object, signal?: AbortSignal) {
  return send({ id, result: value }, signal);
}

function object(value: unknown): boolean {
  return value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value);
}

function allowed(value: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(value).every(key => keys.includes(key));
}

function metadata(value: Record<string, unknown>) {
  return value._meta === undefined || object(value._meta);
}

async function invoke(id: Id, name: string, args: unknown, signal: AbortSignal) {
  try {
    const data = await callTool(name, args, signal);
    if (signal.aborted) return;
    return result(id, { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data }, signal);
  } catch (error) {
    if (signal.aborted) return;
    const failure = error instanceof BoatError ? error : new BoatError("internal_error");
    const payload = {
      code: failure.code,
      message: failure.message,
      retryAfterSeconds: failure.details.retryAfterSeconds,
      sandboxId: failure.details.sandboxId,
    };
    return result(id, { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload }, signal);
  }
}

function handle(bytes: Uint8Array) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return fail(null, -32700, "Parse error");
  }
  const msg = row(parsed);
  const hasId = Object.hasOwn(msg, "id");
  const validId = typeof msg.id === "string" || (typeof msg.id === "number" && Number.isSafeInteger(msg.id));
  const id = validId ? msg.id as Id : null;
  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string" ||
      !allowed(msg, ["jsonrpc", "id", "method", "params"]) || hasId && !validId) {
    return fail(null, -32600, "Invalid Request");
  }
  if (!hasId) {
    if (msg.method === "notifications/initialized" && phase === "initializing" &&
        (msg.params === undefined || object(msg.params))) phase = "ready";
    if (msg.method === "notifications/cancelled") {
      const requestId = row(msg.params).requestId;
      if (typeof requestId === "string" || typeof requestId === "number") {
        active.get(requestId)?.abort();
        active.delete(requestId);
      }
    }
    return;
  }
  const params = row(msg.params);
  if ((msg.params !== undefined && !object(msg.params)) || !metadata(params)) {
    return fail(id, -32602, "Invalid params");
  }
  if (active.has(id)) {
    return fail(id, -32600, "Request ID is already in use");
  }
  if (msg.method === "initialize") {
    const client = row(params.clientInfo);
    if (phase !== "new") return fail(id, -32600, "Already initialized");
    if (typeof params.protocolVersion !== "string" || !object(params.capabilities) ||
        typeof client.name !== "string" || typeof client.version !== "string") return fail(id, -32602, "Invalid params");
    phase = "initializing";
    return result(id, {
      protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: pkg.name, version: pkg.version },
    });
  }
  if (msg.method === "ping") {
    if (!allowed(params, ["_meta"])) return fail(id, -32602, "Invalid params");
    return result(id, {});
  }
  if (phase === "new") return fail(id, -32002, "Server not initialized");
  if (msg.method === "tools/list") {
    if (!allowed(params, ["_meta", "cursor"]) || params.cursor !== undefined) return fail(id, -32602, "Invalid params");
    return result(id, { tools: toolList });
  }
  if (msg.method !== "tools/call") return fail(id, -32601, "Method not found");
  if (!allowed(params, ["_meta", "name", "arguments"]) || typeof params.name !== "string" ||
      (params.arguments !== undefined && !object(params.arguments))) return fail(id, -32602, "Invalid params");
  if (phase !== "ready") return fail(id, -32002, "Server not initialized");
  if (active.size >= maxInFlight || pending.size >= maxInFlight * 2) return fail(id, -32000, "Too many requests");
  const controller = new AbortController();
  active.set(id, controller);
  const request = invoke(id, params.name, params.arguments, controller.signal).finally(() => {
    pending.delete(request);
    if (active.get(id) === controller) active.delete(id);
  });
  pending.add(request);
}

async function serve() {
  let pieces: Buffer[] = [];
  let length = 0;
  let oversized = false;
  function collect(part: Buffer) {
    if (oversized) return;
    if (length + part.length > maxLine) {
      oversized = true;
      pieces = [];
      return;
    }
    length += part.length;
    pieces.push(part);
  }

  const chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let inputEnded = false;
  let available: (() => void) | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;

  function finishInput() {
    if (inputEnded) return;
    inputEnded = true;
    if (!transport.signal.aborted) deadline = setTimeout(() => stopTransport(false), 500);
    available?.();
  }

  process.stdin.once("end", finishInput);
  process.stdin.once("close", finishInput);
  process.stdin.on("error", () => stopTransport(true));
  process.stdin.on("data", (chunk: Buffer) => {
    if (chunks.length >= maxInputChunks || bufferedBytes + chunk.length > maxBufferedInput) {
      stopTransport(true);
      return;
    }
    chunks.push(chunk);
    bufferedBytes += chunk.length;
    available?.();
  });

  async function readInput() {
    if (!chunks.length && !inputEnded && !transport.signal.aborted) {
      await new Promise<void>(resolve => { available = resolve; });
      available = undefined;
    }
    if (transport.signal.aborted) return;
    const chunk = chunks.shift();
    if (chunk) bufferedBytes -= chunk.length;
    return chunk;
  }

  try {
    for (let buf = await readInput(); buf; buf = await readInput()) {
      let offset = 0;
      for (let end = buf.indexOf(10); end !== -1; end = buf.indexOf(10, offset)) {
        collect(buf.subarray(offset, end));
        while (outbound.length >= maxOutbound) await outputSpace();
        if (transport.signal.aborted) return;
        if (oversized) void fail(null, -32700, "Message exceeds the size limit");
        else void handle(Buffer.concat(pieces, length));
        pieces = [];
        length = 0;
        oversized = false;
        offset = end + 1;
      }
      if (offset < buf.length) collect(buf.subarray(offset));
    }
    if (transport.signal.aborted) return;
    if (oversized || length) await fail(null, -32700, "Message does not end with a newline");
    await Promise.all(pending);
    await writer;
  } finally {
    clearTimeout(deadline);
  }
}

await serve().catch(() => stopTransport(true));
