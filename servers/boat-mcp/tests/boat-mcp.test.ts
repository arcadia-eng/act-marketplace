import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { connect, createServer } from "node:net";
import { chmodSync, closeSync, constants, cpSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const cwd = join(import.meta.dir, "..");
const apiKey = "boat-secret-do-not-print";
const rotatedKey = "rotated-boat-secret-do-not-print";
const providerCursor = "https://private.example/cursor?token=hidden";
const secretUrl = "https://private.example/path?_token=secret";
const envSecret = "environment-value-do-not-print";
const workerId = "bx_23456789";
const ciId = "bx_abcdefgh";
const forgedId = "bx_jkmnpqrs";
const missingId = "bx_2345678a";
const stopId = "stop_0123456789abcdef";
const deleteId = "bdop_0123456789abcdef0123456789abcdef";
const snapshotId = "7417be09-d419-4ae0-b3fc-7f04a5a71ef1";
const deadline = "2026-07-26T17:10:00Z";

type Wire = { id: number | null; jsonrpc: string; error?: { code: number }; result?: {
  tools?: Array<{ name: string; description: string; annotations: { readOnlyHint: boolean }; inputSchema: { additionalProperties: boolean } }>;
  content?: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  protocolVersion?: string;
} };
type Seen = { method: string; path: string; query: Record<string, string>; headers: Headers; body?: Record<string, unknown> };
type Sandbox = {
  id: string;
  state: string;
  labels: { act_role: string };
  environment: string | null;
  snapshots?: boolean;
  holdsCreatorLogins: boolean;
  access: string;
  name: string;
  archiveAfter: string;
  ttlSeconds: number;
  type: string;
  stop?: { id: string; status: string };
};

let temp: string;
let base: string;
let stopMock: () => void;
let seen: Seen[];
let sandboxes: Map<string, Sandbox>;
let override: ((r: Seen) => Response | Promise<Response> | undefined) | undefined;
let loseCreate: boolean;
let creates: Map<string, { body: unknown; sandbox: Sandbox }>;
const children = new Set<{ close(): Promise<unknown> }>();

function mockSandbox(id: string, role: string): Sandbox {
  return {
    id, labels: { act_role: role }, environment: role === "worker" ? "base" : null,
    snapshots: role === "worker", holdsCreatorLogins: false, access: "owner",
    name: "Build machine", state: "provisioning", archiveAfter: deadline, ttlSeconds: 900, type: "small",
  };
}

function reply(type: string, fields: object, status = 200) {
  return Response.json({ ok: true, type, ...fields }, { status });
}

function failure(status: number, code: string, retryAfter?: string) {
  const message = `Bearer ${apiKey} ${secretUrl} ${envSecret}`;
  return Response.json({
    ok: false, type: "sandbox.error", status, code, message, error: { code, status, message },
  }, { status, headers: retryAfter ? { "Retry-After": retryAfter } : undefined });
}

beforeEach(() => {
  temp = mkdtempSync(join(cwd, ".test-"));
  chmodSync(temp, 0o700);
  seen = [];
  sandboxes = new Map();
  creates = new Map();
  override = undefined;
  loseCreate = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const { method, headers } = request;
      const path = url.pathname;
      const body = headers.has("content-type") ? await request.json() as Record<string, unknown> : undefined;
      const call: Seen = { method, path, headers, query: Object.fromEntries(url.searchParams), body };
      seen.push(call);
      const intercepted = await override?.(call);
      if (intercepted) return intercepted;
      if (![apiKey, rotatedKey].some(key => headers.get("Authorization") === `Bearer ${key}`)) return failure(401, "unauthorized");
      if (path === "/api/v1/sandboxes" && method === "GET") {
        return reply("sandbox.list", { sandboxes: [...sandboxes.values()].map(s => ({ ...s, url: secretUrl })), pageInfo: { nextCursor: providerCursor } });
      }
      if (path === "/api/v1/sandboxes" && method === "POST") {
        const key = headers.get("Idempotency-Key") ?? "";
        if (!key) return failure(400, "missing_idempotency_key");
        let entry = creates.get(key);
        if (!entry) {
          const role = (body?.labels as { act_role: string }).act_role;
          const sandbox = mockSandbox(role === "ci" ? ciId : workerId, role);
          sandbox.ttlSeconds = Number(body?.ttlSeconds);
          entry = { body, sandbox };
          creates.set(key, entry);
          sandboxes.set(sandbox.id, sandbox);
          if (loseCreate) {
            loseCreate = false;
            return failure(504, "gateway_timeout");
          }
        } else if (JSON.stringify(body) !== JSON.stringify(entry.body)) {
          return failure(409, "idempotency_key_reused");
        }
        return reply("sandbox.created", { sandbox: entry.sandbox, ttlSeconds: entry.sandbox.ttlSeconds, status: "provisioning" }, 202);
      }
      if (path === "/api/v1/snapshots" && method === "GET") {
        return reply("snapshot.list", {
          snapshots: [{ id: snapshotId, sandboxId: workerId, status: "completed", completedAt: deadline, downloadUrl: secretUrl }],
          pageInfo: { nextCursor: null },
        });
      }
      if (path === "/api/v1/account/data-retention" && method === "GET") {
        return reply("data_retention.info", { enabled: false, snapshotsOff: false, monitoringOff: false });
      }
      if (path === "/api/v1/environments" && method === "GET") {
        return reply("environments.list", {
          environments: [{ id: snapshotId, name: "base", isDefault: true, safeForThirdParties: true, envContents: envSecret, secretFiles: [apiKey] }],
        });
      }
      if (path === "/api/v1/limits" && method === "GET") {
        return reply("limits.info", {
          canStart: true, activeSandboxes: 2, maxActiveSandboxes: 100, wallet: { balanceDollars: 23 },
          machineTypes: [{ type: "small", available: true, reason: apiKey }],
          features: [{ key: "networkControls", available: false, label: secretUrl }],
        });
      }
      const [, sandboxId, action] = path.match(/^\/api\/v1\/sandboxes\/([^/]+)(?:\/([^/]+))?$/) ?? [];
      const sandbox = sandboxId && sandboxes.get(sandboxId);
      if (!sandbox) return failure(404, "sandbox_not_found");
      if (!action && method === "GET") {
        return reply("sandbox.info", { sandbox: { ...sandbox, desktopUrl: secretUrl, env: envSecret } });
      }
      if (action === "resume" && method === "POST") {
        sandbox.state = "provisioning";
        return reply("sandbox.resuming", { id: sandboxId, status: "resuming", sandbox }, 202);
      }
      if (!action && method === "PATCH") {
        sandbox.ttlSeconds = Number(body?.ttlSeconds);
        sandbox.archiveAfter = "2026-07-26T17:40:00Z";
        return reply("sandbox.info", { sandbox });
      }
      if (action === "stop" && method === "POST") {
        sandbox.state = "archiving";
        sandbox.stop = { id: stopId, status: "pending" };
        return reply("sandbox.stopping", { id: sandboxId, status: "archiving", operation: { ...sandbox.stop, error: apiKey } }, 202);
      }
      if (action === "commands" && method === "POST") {
        return reply("command.finished", { success: true, exitCode: 0, timedOut: false, stdout: apiKey, stderr: secretUrl, cwd: envSecret });
      }
      if (!action && method === "DELETE" && sandboxId) {
        if (headers.get("X-Ascii-Confirm-Delete") !== sandboxId) return failure(409, "delete_confirmation_required");
        sandboxes.delete(sandboxId);
        return reply("sandbox.deleting", { operation: { id: deleteId, kind: "sandbox", targetId: sandboxId, status: "pending", error: envSecret } }, 202);
      }
      return failure(405, "unexpected_request");
    },
  });
  base = server.url.origin + "/api/v1";
  stopMock = () => server.stop(true);
});

afterEach(async () => {
  await Promise.all([...children].map(child => child.close()));
  stopMock();
  rmSync(temp, { recursive: true, force: true });
});

class Stdio {
  private proc;
  private reader;
  private outputFd?: number;
  private buffered = "";
  private decoder = new TextDecoder();
  private counter = 0;

  constructor(options: { key?: string | null; env?: Record<string, string | undefined>; binary?: string; cwd?: string; stallableOutput?: boolean; umask?: string } = {}) {
    const env: Record<string, string | undefined> = {
      PATH: process.env.PATH ?? "", NODE_ENV: "test", BOAT_API_BASE_URL: base, BOAT_MCP_STATE_DIR: temp, BOAT_MCP_BINDING_ID: "test-binding",
      ...options.env,
    };
    if (options.key !== null) env.BOAT_API_KEY = options.key ?? apiKey;
    let output: "pipe" | number = "pipe";
    if (options.stallableOutput) {
      const fifo = join(temp, "stdout");
      expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
      this.outputFd = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
      output = openSync(fifo, constants.O_WRONLY);
    }
    const argv = options.binary ? [options.binary] : [process.execPath, "--no-env-file", join(cwd, "src/index.ts")];
    const command = options.umask
      ? ["/bin/sh", "-c", 'umask "$1"; shift; exec "$@"', "stdio", options.umask, ...argv] : argv;
    this.proc = Bun.spawn(command, {
      cwd: options.cwd ?? cwd, env, stdin: "pipe", stdout: output, stderr: "pipe",
    });
    this.reader = typeof this.proc.stdout === "object" ? this.proc.stdout.getReader() : undefined;
    if (typeof output === "number") closeSync(output);
    children.add(this);
  }

  send(value: object) {
    this.raw(JSON.stringify(value) + "\n");
  }

  raw(value: string) {
    this.proc.stdin.write(value);
    this.proc.stdin.flush();
  }

  async read(): Promise<Wire> {
    while (!this.buffered.includes("\n")) {
      const chunk = this.reader ? (await this.reader.read()).value : await this.readFifo();
      if (!chunk) throw new Error("Server closed stdout before the response.");
      this.buffered += this.decoder.decode(chunk, { stream: true });
    }
    const i = this.buffered.indexOf("\n");
    const line = this.buffered.slice(0, i);
    this.buffered = this.buffered.slice(i + 1);
    expect(line).not.toContain(apiKey);
    expect(line).not.toContain(rotatedKey);
    expect(line).not.toContain(secretUrl);
    expect(line).not.toContain(providerCursor);
    expect(line).not.toContain(envSecret);
    return JSON.parse(line) as Wire;
  }

  async readFifo(maxBytes = 64 * 1024) {
    const chunk = Buffer.alloc(maxBytes);
    while (true) {
      try {
        const size = readSync(this.outputFd!, chunk);
        return size === 0 ? undefined : chunk.subarray(0, size);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
      }
      await Bun.sleep(5);
    }
  }

  async request(method: string, params?: object) {
    const id = ++this.counter;
    this.send({ jsonrpc: "2.0", id, method, params });
    const answer = await this.read();
    expect(answer.id).toBe(id);
    expect(answer.jsonrpc).toBe("2.0");
    return answer;
  }

  async open() {
    const hello = await this.request("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "boat-tests", version: "1" },
    });
    expect(hello.result?.protocolVersion).toBe("2025-11-25");
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return this;
  }

  async tool(name: string, args?: object) {
    const wire = await this.request("tools/call", { name, arguments: args });
    expect(wire.error).toBeUndefined();
    const result = wire.result!;
    expect(JSON.parse(result.content![0]!.text)).toEqual(result.structuredContent);
    return { data: result.structuredContent!, error: result.isError === true };
  }

  get hasExited() {
    return this.proc.exitCode !== null;
  }

  closeInput() {
    this.proc.stdin.end();
  }

  closeFifo() {
    if (this.outputFd === undefined) return;
    closeSync(this.outputFd);
    this.outputFd = undefined;
  }

  async expectExit(code: number, timeoutMs: number) {
    if (!children.delete(this)) return;
    const timeout = setTimeout(() => this.proc.kill(), timeoutMs);
    try {
      const stderr = await new Response(this.proc.stderr).text();
      expect(await this.proc.exited).toBe(code);
      expect(stderr.length).toBe(0);
    } finally {
      clearTimeout(timeout);
      this.closeFifo();
    }
  }

  async close() {
    this.closeInput();
    await this.expectExit(0, 1_000);
  }
}

async function withKeepProxy(respond: (request: Request) => Response, run: (rpc: Stdio) => Promise<void>) {
  const keyFile = join(temp, "proxy-tls.key");
  const cert = join(temp, "proxy-tls.pem");
  expect(Bun.spawnSync([
    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=boat.dev", "-addext", "subjectAltName=DNS:boat.dev",
    "-keyout", keyFile, "-out", cert,
  ]).exitCode).toBe(0);
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key: Bun.file(keyFile), cert: Bun.file(cert) },
    fetch: respond,
  });
  const proxy = createServer(socket => {
    socket.on("error", () => socket.destroy());
    let header = "";
    const readConnect = (chunk: Buffer) => {
      header += chunk.toString("utf8");
      if (!header.includes("\r\n\r\n")) return;
      socket.off("data", readConnect);
      const remote = connect(origin.port!, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        socket.pipe(remote).pipe(socket);
      });
      remote.on("error", () => socket.destroy());
      socket.on("close", () => remote.destroy());
    };
    socket.on("data", readConnect);
  });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("No local proxy address.");
  const rpc = new Stdio({
    key: "keep-placeholder-" + "a".repeat(52),
    env: {
      BOAT_API_BASE_URL: "",
      HTTPS_PROXY: "http://local:launch@127.0.0.1:" + address.port,
      NODE_EXTRA_CA_CERTS: cert,
    },
  });
  try {
    await rpc.open();
    await run(rpc);
  } finally {
    await rpc.close();
    proxy.close();
    origin.stop(true);
  }
}

function buildBinary(buildRoot: string) {
  mkdirSync(buildRoot);
  for (const entry of ["src", "package.json", "bunfig.toml"]) {
    cpSync(join(cwd, entry), join(buildRoot, entry), { recursive: true });
  }
  const binary = join(buildRoot, "dist", "boat-mcp");
  const built = Bun.spawnSync([process.execPath, "run", "build"], {
    cwd: buildRoot, env: { PATH: process.env.PATH ?? "" },
  });
  expect(built.exitCode).toBe(0);
  if (process.platform === "darwin") {
    const verified = Bun.spawnSync(["/usr/bin/codesign", "--verify", "--strict", binary]);
    if (verified.exitCode !== 0) {
      expect(Bun.spawnSync(["/usr/bin/codesign", "--force", "--sign", "-", binary]).exitCode).toBe(0);
    }
  }
  return binary;
}

const worker = { requestId: "build-1", environment: "base", type: "small", ttlSeconds: 900 };
const ci = { requestId: "ci-1", type: "small", ttlSeconds: 300 };
const err = (code: string) => ({ error: true, data: expect.objectContaining({ code }) });

describe("Boat MCP stdio", () => {
  test("lists the static tool catalog without a key and refuses all calls", async () => {
    const rpc = await new Stdio({ key: null }).open();
    const answer = await rpc.request("tools/list");
    const reads = ["list_sandboxes", "get_sandbox", "list_snapshots", "list_environments", "get_account_limits"];
    const changes = ["create_worker", "stop_worker", "resume_worker", "extend_worker_ttl", "create_ci_sandbox", "exec_in_ci_sandbox", "destroy_ci_sandbox"];
    expect(answer.result?.tools?.map(t => [t.name, t.annotations.readOnlyHint, t.inputSchema.additionalProperties])).toEqual(
      [...reads.map(name => [name, true, false]), ...changes.map(name => [name, false, false])],
    );
    for (const name of [...reads, ...changes]) expect(await rpc.tool(name)).toEqual(err("auth_missing"));
    expect(seen).toHaveLength(0);
  });

  test("rejects malformed envelopes and does not execute notifications", async () => {
    const rpc = new Stdio();
    rpc.raw("{\n[]\n");
    expect((await rpc.read()).error?.code).toBe(-32700);
    expect((await rpc.read()).error?.code).toBe(-32600);
    expect((await rpc.request("tools/call", { name: "list_sandboxes" })).error?.code).toBe(-32002);
    await rpc.open();
    rpc.send({ jsonrpc: "2.0", method: "tools/call", params: { name: "create_worker", arguments: worker } });
    expect((await rpc.request("ping")).result).toEqual({});
    expect((await rpc.request("nonexistent")).error?.code).toBe(-32601);
    expect(seen).toHaveLength(0);
  });

  test("cancelled calls release all slots and cannot return late replies", async () => {
    const rpc = await new Stdio().open();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Response>();
    override = call => {
      if (!call.path.endsWith("/limits")) return;
      if (seen.length === 16) started.resolve();
      return release.promise.then(r => r.clone());
    };
    try {
      for (let id = 2; id < 18; id++) rpc.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "get_account_limits" } });
      await started.promise;
      for (let requestId = 2; requestId < 18; requestId++) {
        rpc.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
      }
      rpc.send({ jsonrpc: "2.0", id: 18, method: "tools/call", params: { name: "list_sandboxes" } });
      expect(await rpc.read()).toMatchObject({ id: 18, result: { structuredContent: { sandboxes: [] } } });
      release.resolve(reply("limits.info", { canStart: true }));
      rpc.send({ jsonrpc: "2.0", id: 19, method: "ping" });
      expect(await rpc.read()).toMatchObject({ id: 19, result: {} });
    } finally {
      release.resolve(reply("limits.info", { canStart: true }));
    }
  });

  test("delivers complete concurrent replies when the stdout reader is slow", async () => {
    const rpc = await new Stdio().open();
    const dispatched = Promise.withResolvers<void>();
    const sandboxes = Array.from({ length: 1800 }, () => mockSandbox(workerId, "worker"));
    override = () => {
      if (seen.length === 8) dispatched.resolve();
      return reply("sandbox.list", { sandboxes });
    };
    for (let id = 2; id < 10; id++) rpc.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "list_sandboxes" } });
    await dispatched.promise;
    await Bun.sleep(50);
    const ids = new Set<number | null>();
    for (let index = 0; index < 8; index++) {
      const response = await rpc.read();
      ids.add(response.id);
      expect(response.result?.structuredContent?.sandboxes).toHaveLength(1800);
    }
    expect(ids).toEqual(new Set([2, 3, 4, 5, 6, 7, 8, 9]));
    rpc.send({ jsonrpc: "2.0", id: 10, method: "ping" });
    expect(await rpc.read()).toMatchObject({ id: 10, result: {} });
  });

  test("dispatches behind stalled stdout and drops a cancelled queued reply", async () => {
    const rpc = await new Stdio({ stallableOutput: true }).open();
    const largeReply = Promise.withResolvers<void>();
    const limits = Promise.withResolvers<void>();
    const afterCancel = Promise.withResolvers<void>();
    const largeInventory = Array.from({ length: 2400 }, () => mockSandbox(workerId, "worker"));
    override = call => {
      if (call.path.endsWith("/sandboxes")) {
        largeReply.resolve();
        return reply("sandbox.list", { sandboxes: largeInventory });
      }
      if (call.path.endsWith("/limits")) limits.resolve();
      if (call.path.endsWith("/environments")) afterCancel.resolve();
    };
    const reached = async (event: Promise<void>) =>
      Promise.race([event.then(() => true), Bun.sleep(750).then(() => false)]);
    const call = (id: number, name: string) => rpc.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name } });
    call(101, "list_sandboxes");
    expect(await reached(largeReply.promise)).toBe(true);
    await Bun.sleep(100);
    rpc.send({ jsonrpc: "2.0", id: 102, method: "ping" });
    call(103, "get_account_limits");
    const dispatched = await reached(limits.promise);
    await Bun.sleep(100);
    rpc.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 103 } });
    call(104, "list_environments");
    const processedCancel = await reached(afterCancel.promise);
    const ids = [];
    for (let id; id !== 104;) {
      id = (await rpc.read()).id;
      ids.push(id);
    }
    expect(dispatched).toBe(true);
    expect(processedCancel).toBe(true);
    expect(ids).toEqual([101, 102, 104]);
  });

  test("exits nonzero on a broken stdout pipe without waiting for stdin EOF", async () => {
    const rpc = await new Stdio({ stallableOutput: true }).open();
    rpc.closeFifo();
    rpc.send({ jsonrpc: "2.0", id: 2, method: "ping" });
    await Bun.sleep(100);
    if (!rpc.hasExited) {
      rpc.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_account_limits" } });
    }
    await rpc.expectExit(1, 1_500);
    expect(seen).toHaveLength(0);
  });

  test("exits cleanly after stdin EOF with a large reply stalled on stdout", async () => {
    const rpc = await new Stdio({ stallableOutput: true }).open();
    const inventory = Array.from({ length: 200 }, () => ({ ...mockSandbox(workerId, "worker"), name: "a".repeat(120) }));
    override = () => reply("sandbox.list", { sandboxes: inventory });
    rpc.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_sandboxes", arguments: { limit: 200 } } });
    expect(await rpc.readFifo(1)).toEqual(Buffer.from("{"));
    rpc.raw(Array.from({ length: 80 }, (_, i) => JSON.stringify({ jsonrpc: "2.0", id: i + 3, method: "ping" }) + "\n").join(""));
    rpc.closeInput();
    await rpc.expectExit(0, 2_000);
  });

  test("exits cleanly after stdin EOF with a full stdout queue and another input chunk", async () => {
    const rpc = await new Stdio({ stallableOutput: true }).open();
    rpc.raw(Array.from({ length: 90 }, (_, i) => JSON.stringify({ jsonrpc: "2.0", id: i + 2, method: "tools/list" }) + "\n").join(""));
    await Bun.sleep(100);
    rpc.send({ jsonrpc: "2.0", id: 92, method: "ping" });
    rpc.closeInput();
    await rpc.expectExit(0, 1_500);
  });

  test("projects reads and uses the documented pagination, limit, and wallet queries", async () => {
    sandboxes.set(workerId, mockSandbox(workerId, "worker"));
    sandboxes.set(ciId, { ...mockSandbox(ciId, "ci"), name: `Bearer ${apiKey}` });
    const rpc = await new Stdio({ env: { BOAT_ORG: "team_test" } }).open();
    const list = await rpc.tool("list_sandboxes", { limit: 3 });
    const nextCursor = list.data.nextCursor;
    expect(typeof nextCursor).toBe("string");
    expect(nextCursor).toMatch(/^cur_[a-f0-9]{32}$/);
    expect(list.data).toMatchObject({ sandboxes: [{ sandboxId: workerId, name: "Build machine" }, { sandboxId: ciId }] });
    expect(await rpc.tool("list_snapshots", { cursor: nextCursor })).toEqual(err("invalid_arguments"));
    expect(await rpc.tool("list_sandboxes", { cursor: "cur_" + "0".repeat(32) })).toEqual(err("invalid_arguments"));
    expect((await rpc.tool("list_sandboxes", { cursor: nextCursor, limit: 3 })).error).toBe(false);
    expect((list.data.sandboxes as object[])[1]).not.toHaveProperty("name");
    expect((await rpc.tool("get_sandbox", { sandboxId: workerId })).data).toMatchObject({ sandboxId: workerId, archiveAfter: deadline });
    expect((await rpc.tool("list_snapshots", { limit: 5 })).data).toEqual({
      nextCursor: null, snapshots: [{ id: snapshotId, sandboxId: workerId, status: "completed", completedAt: deadline }],
    });
    expect((await rpc.tool("list_environments")).data).toEqual({
      environments: [{ id: snapshotId, name: "base", isDefault: true, safeForThirdParties: true }],
    });
    expect((await rpc.tool("get_account_limits")).data).toMatchObject({
      canStart: true, maxActiveSandboxes: 100,
      machineTypes: [{ type: "small", available: true }], features: [{ key: "networkControls", available: false }],
    });
    const queries = seen.map(x => [x.method, x.path, x.query]);
    expect(queries).toEqual([
      ["GET", "/api/v1/sandboxes", { org: "team_test", limit: "3" }],
      ["GET", "/api/v1/sandboxes", { org: "team_test", cursor: providerCursor, limit: "3" }],
      ["GET", `/api/v1/sandboxes/${workerId}`, {}],
      ["GET", "/api/v1/snapshots", { limit: "5" }],
      ["GET", "/api/v1/environments", { org: "team_test" }],
      ["GET", "/api/v1/limits", { include: "features", org: "team_test" }],
    ]);
  });

  test("refuses worker creation before posting when account retention disables snapshots", async () => {
    override = call => call.method === "GET" && call.path === "/api/v1/account/data-retention"
      ? reply("data_retention.info", { enabled: true, snapshotsOff: true, monitoringOff: false })
      : undefined;
    const rpc = await new Stdio().open();
    const result = await rpc.tool("create_worker", worker);
    expect(seen.filter(r => r.method === "POST" && r.path === "/api/v1/sandboxes")).toHaveLength(0);
    expect(result).toEqual(err("policy_refused"));
  });

  test("refuses worker creation under zero data retention even when snapshots are not turned off", async () => {
    override = call => call.method === "GET" && call.path === "/api/v1/account/data-retention"
      ? reply("data_retention.info", { enabled: true, snapshotsOff: false })
      : undefined;
    const rpc = await new Stdio().open();
    const result = await rpc.tool("create_worker", worker);
    expect(result).toEqual(err("policy_refused"));
    expect(seen.filter(r => r.method === "POST")).toHaveLength(0);
  });

  test("refuses worker stop under zero data retention even when the sandbox has snapshots", async () => {
    const rpc = await new Stdio().open();
    expect((await rpc.tool("create_worker", worker)).error).toBe(false);
    override = call => call.method === "GET" && call.path === "/api/v1/account/data-retention"
      ? reply("data_retention.info", { enabled: true, snapshotsOff: false })
      : undefined;
    const result = await rpc.tool("stop_worker", { sandboxId: workerId });
    expect(result).toEqual(err("policy_refused"));
    expect(seen.filter(r => r.method === "POST" && r.path.endsWith("/stop"))).toHaveLength(0);

    override = call => call.method === "GET" && call.path === "/api/v1/account/data-retention"
      ? failure(403, "forbidden") : undefined;
    expect(await rpc.tool("stop_worker", { sandboxId: workerId })).toEqual(err("auth_denied"));
    expect(seen.filter(r => r.method === "POST" && r.path.endsWith("/stop"))).toHaveLength(0);
    expect(await rpc.tool("create_worker", { ...worker, requestId: "req-denied-retention" })).toEqual(err("auth_denied"));
    expect(seen.filter(r => r.method === "POST" && r.path === "/api/v1/sandboxes")).toHaveLength(1);
  });

  test("keeps the worker receipt when Boat creates without snapshots despite safe retention", async () => {
    const workerWithoutSnapshots = { ...mockSandbox(workerId, "worker"), snapshots: false };
    sandboxes.set(workerId, workerWithoutSnapshots);
    override = call => {
      if (call.method === "POST" && call.path === "/api/v1/sandboxes") {
        return reply("sandbox.created", { sandbox: workerWithoutSnapshots, status: "provisioning", ttlSeconds: 900 }, 202);
      }
    };
    const first = await new Stdio().open();
    const result = await first.tool("create_worker", worker);
    await first.close();
    sandboxes.delete(workerId);
    const retry = await new Stdio().open();
    const replay = await retry.tool("create_worker", worker);
    for (const outcome of [result, replay]) {
      expect(outcome).toMatchObject({ error: true, data: { code: "worker_not_resumable", sandboxId: workerId } });
    }
    expect(seen.filter(r => r.method === "GET" && r.path === "/api/v1/account/data-retention")).toHaveLength(1);
    expect(seen.filter(r => r.method === "POST" && r.path === "/api/v1/sandboxes")).toHaveLength(1);
  });

  test("persists the worker key across processes, rejects changed bodies, and operates the worker", async () => {
    loseCreate = true;
    const first = await new Stdio().open();
    expect(await first.tool("create_worker", worker)).toEqual(err("upstream_unavailable"));
    await first.close();
    const rpc = await new Stdio({ key: rotatedKey }).open();
    expect(await rpc.tool("create_worker", { ...worker, ttlSeconds: 800 })).toEqual(err("idempotency_conflict"));
    const receipt = { data: { sandboxId: workerId, status: "provisioning", ttlSeconds: 900 }, error: false };
    expect(await rpc.tool("create_worker", { ttlSeconds: 900, type: "small", environment: "base", requestId: "build-1" })).toEqual(receipt);
    expect(await rpc.tool("create_worker", worker)).toEqual(receipt);
    const posts = seen.filter(r => r.method === "POST" && r.path === "/api/v1/sandboxes");
    expect(posts).toHaveLength(2);
    expect(posts[0]?.headers.get("Idempotency-Key")).toMatch(/^[a-f0-9-]{36}$/);
    expect(posts[1]?.headers.get("Idempotency-Key")).toBe(posts[0]?.headers.get("Idempotency-Key"));
    expect(posts[0]?.body).toEqual({ type: "small", environment: "base", ttlSeconds: 900, visibility: "private", labels: { act_role: "worker" } });
    expect(posts[1]?.body).toEqual(posts[0]?.body);
    expect(creates.size).toBe(1);

    expect(await rpc.tool("resume_worker", { sandboxId: workerId })).toEqual({
      error: false, data: { sandboxId: workerId, status: "resuming" },
    });
    expect((await rpc.tool("extend_worker_ttl", { sandboxId: workerId, ttlSeconds: 1800 })).data).toMatchObject({
      sandboxId: workerId, ttlSeconds: 1800, archiveAfter: "2026-07-26T17:40:00Z",
    });
    expect(await rpc.tool("stop_worker", { sandboxId: workerId })).toEqual({
      error: false, data: { sandboxId: workerId, status: "archiving", stop: { id: stopId, status: "pending" } },
    });
    expect(seen.filter(r => r.path.startsWith(`/api/v1/sandboxes/${workerId}`) && r.method !== "GET")
      .map(r => [r.method, r.path.split("/").at(-1), r.body])).toEqual([
        ["POST", "resume", undefined], ["PATCH", workerId, { ttlSeconds: 1800, extendOnly: true }], ["POST", "stop", undefined],
      ]);
  });

  test("shares one Boat idempotency key between concurrent MCP processes", async () => {
    const [left, right] = await Promise.all([new Stdio().open(), new Stdio().open()]);
    const results = await Promise.all([left.tool("create_worker", worker), right.tool("create_worker", worker)]);
    const receipt = { data: { sandboxId: workerId, status: "provisioning", ttlSeconds: 900 }, error: false };
    expect(results).toEqual([receipt, receipt]);
    expect(creates.size).toBe(1);
    expect(new Set(seen.filter(r => r.method === "POST").map(r => r.headers.get("Idempotency-Key"))).size).toBe(1);
  });

  test("returns a cached create receipt while another connection holds the write lock", async () => {
    const rpc = await new Stdio().open();
    const receipt = await rpc.tool("create_worker", worker);
    expect(receipt.error).toBe(false);
    const db = new Database(join(temp, "requests.sqlite"));
    db.exec("BEGIN IMMEDIATE");
    const retry = rpc.tool("create_worker", worker);
    let response: Awaited<typeof retry> | undefined;
    try {
      response = await Promise.race([retry, Bun.sleep(750).then(() => undefined)]);
    } finally {
      db.exec("ROLLBACK");
      db.close();
      await retry;
    }
    expect(response).toEqual(receipt);
    expect(seen.filter(r => r.method === "POST")).toHaveLength(1);
  });

  test("does not resend an unresolved creation after the safe replay window", async () => {
    loseCreate = true;
    const first = await new Stdio().open();
    expect(await first.tool("create_worker", worker)).toEqual(err("upstream_unavailable"));
    await first.close();
    const db = new Database(join(temp, "requests.sqlite"));
    db.run("UPDATE creation SET createdAt = ?", [Date.now() - 24 * 60 * 60 * 1000]);
    db.close();
    const rpc = await new Stdio().open();
    expect(await rpc.tool("create_worker", worker)).toEqual(err("idempotency_expired"));
    expect(seen.filter(r => r.method === "POST")).toHaveLength(1);
  });

  test("only executes and deletes on a managed CI sandbox, even if an enrolled worker is relabeled", async () => {
    const rpc = await new Stdio().open();
    expect((await rpc.tool("create_worker", worker)).error).toBe(false);
    expect(await rpc.tool("create_ci_sandbox", ci)).toEqual({
      error: false, data: { sandboxId: ciId, status: "provisioning", ttlSeconds: 300 },
    });
    const ciPost = seen.filter(r => r.method === "POST").at(-1);
    expect(ciPost?.body).toEqual({
      type: "small", ttlSeconds: 300, ci: true, noEnv: true, snapshots: false, monitoring: false,
      visibility: "private", labels: { act_role: "ci" },
    });
    sandboxes.set(forgedId, mockSandbox(forgedId, "ci"));
    for (const sandboxId of [workerId, forgedId]) {
      expect(await rpc.tool("exec_in_ci_sandbox", { sandboxId, command: "true" })).toEqual(err("policy_refused"));
      expect(await rpc.tool("destroy_ci_sandbox", { sandboxId })).toEqual(err("policy_refused"));
    }
    const old = sandboxes.get(workerId)!;
    sandboxes.set(workerId, { ...old, labels: { act_role: "ci" }, environment: null, snapshots: false });
    expect(await rpc.tool("exec_in_ci_sandbox", { sandboxId: workerId, command: "true" })).toEqual(err("policy_refused"));
    expect(await rpc.tool("destroy_ci_sandbox", { sandboxId: workerId })).toEqual(err("policy_refused"));
    expect(await rpc.tool("stop_worker", { sandboxId: ciId })).toEqual(err("policy_refused"));
    const ciSandbox = sandboxes.get(ciId)!;
    ciSandbox.labels.act_role = "worker";
    expect(await rpc.tool("exec_in_ci_sandbox", { sandboxId: ciId, command: "true" })).toEqual(err("policy_refused"));
    expect(await rpc.tool("destroy_ci_sandbox", { sandboxId: ciId })).toEqual(err("policy_refused"));
    ciSandbox.labels.act_role = "ci";
    expect(seen.some(r => r.path.endsWith("/commands") || r.method === "DELETE")).toBe(false);

    override = call => call.path.endsWith("/commands") ? failure(502, "boat_direct_failed") : undefined;
    expect(await rpc.tool("exec_in_ci_sandbox", { sandboxId: ciId, command: "true" })).toEqual(err("command_outcome_unknown"));
    override = undefined;
    expect(await rpc.tool("exec_in_ci_sandbox", { sandboxId: ciId, command: "true", timeoutSeconds: 5 })).toEqual({
      data: { sandboxId: ciId, success: true, exitCode: 0, timedOut: false }, error: false,
    });
    expect(seen.at(-1)?.body).toEqual({ command: "true", timeoutSeconds: 5 });
    expect(await rpc.tool("destroy_ci_sandbox", { sandboxId: ciId })).toEqual({
      data: { sandboxId: ciId, operationId: deleteId, status: "pending" }, error: false,
    });
    expect(seen.at(-1)?.headers.get("X-Ascii-Confirm-Delete")).toBe(ciId);
    expect(await rpc.tool("destroy_ci_sandbox", { sandboxId: ciId })).toEqual(err("not_found"));
  });

  test("rejects unknown arguments, unsafe IDs, invalid TTL and unbound environments before REST", async () => {
    const rpc = await new Stdio().open();
    for (const ttlSeconds of [0, -1, 1.5, 2_592_001, null, "infinite"]) {
      expect(await rpc.tool("create_worker", { ...worker, ttlSeconds })).toEqual(err("invalid_arguments"));
    }
    expect(await rpc.tool("create_worker", { ...worker, environment: "other" })).toEqual(err("policy_refused"));
    expect(await rpc.tool("create_ci_sandbox", { ...ci, ttlSeconds: 21_601 })).toEqual(err("invalid_arguments"));
    expect(await rpc.tool("create_ci_sandbox", { ...ci, from: "snapshot-copy" })).toEqual(err("invalid_arguments"));
    expect(await rpc.tool("exec_in_ci_sandbox", { sandboxId: ciId, command: "true", env: { TOKEN: "x" } })).toEqual(err("invalid_arguments"));
    expect(await rpc.tool("get_sandbox", { sandboxId: "../limits" })).toEqual(err("invalid_arguments"));
    expect(await rpc.tool("list_sandboxes", { url: "http://example.test", headers: {} })).toEqual(err("invalid_arguments"));
    expect(seen).toHaveLength(0);
  });

  test("distinguishes upstream limits, denial, missing resources, and idempotency clashes without leaking errors", async () => {
    const rpc = await new Stdio().open();
    for (const [status, code, result] of [
      [401, "unauthorized", "auth_denied"], [403, "forbidden", "auth_denied"],
      [403, "ci_needs_plan", "plan_limit"], [429, "limit_reached", "plan_limit"],
      [429, "trial_compute_limit_reached", "plan_limit"], [409, "idempotency_key_reused", "idempotency_conflict"],
      [409, "idempotency_in_progress", "idempotency_in_progress"],
    ] as const) {
      override = () => failure(status, code);
      expect(await rpc.tool("list_sandboxes")).toEqual(err(result));
    }
    override = () => failure(429, "rate_limited", "17");
    expect(await rpc.tool("list_sandboxes")).toEqual({
      error: true, data: expect.objectContaining({ code: "rate_limited", retryAfterSeconds: 17 }),
    });
    override = () => failure(429, "rate_limited", "Wed, 21 Oct 2015 07:28:00 GMT");
    expect(await rpc.tool("list_sandboxes")).toEqual({
      error: true, data: expect.objectContaining({ code: "rate_limited", retryAfterSeconds: 0 }),
    });
    override = () => failure(409, "sandbox_stopping", "2");
    expect(await rpc.tool("list_sandboxes")).toEqual({
      error: true, data: expect.objectContaining({ code: "sandbox_stopping", retryAfterSeconds: 2 }),
    });
    override = undefined;
    expect(await rpc.tool("get_sandbox", { sandboxId: missingId })).toEqual(err("not_found"));
  });

  test("blocks foreign origin overrides and does not follow redirects", async () => {
    const invalid = await new Stdio({ env: { BOAT_API_BASE_URL: "https://example.test/api/v1" } }).open();
    expect(await invalid.tool("list_sandboxes")).toEqual(err("policy_refused"));
    expect(seen).toHaveLength(0);
    const rpc = await new Stdio().open();
    override = () => Response.redirect(base + "/redirect-target", 307);
    expect(await rpc.tool("list_sandboxes")).toEqual(err("upstream_rejected"));
    expect(seen.map(r => r.path)).toEqual(["/api/v1/sandboxes"]);
  });

  test("requires an Act launch proxy for Keep placeholders and tunnels only to Boat", async () => {
    const key = "keep-placeholder-" + "a".repeat(52);
    const unavailable = await new Stdio({ key, env: { BOAT_API_BASE_URL: "" } }).open();
    expect(await unavailable.tool("list_sandboxes")).toEqual(err("policy_refused"));
    const loopback = await new Stdio({ key }).open();
    expect(await loopback.tool("list_sandboxes")).toEqual(err("policy_refused"));
    const tunnel: string[] = [];
    const proxy = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, chunk) {
          tunnel.push(Buffer.from(chunk).toString("utf8"));
          socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        },
      },
    });
    const rpcProxy = `http://user:launch@127.0.0.1:${proxy.port}`;
    try {
      const rpc = await new Stdio({
        key, env: { BOAT_API_BASE_URL: "", BOAT_MCP_BINDING_ID: undefined, HTTPS_PROXY: rpcProxy, NO_PROXY: "*" },
      }).open();
      expect(await rpc.tool("create_worker", worker)).toEqual(err("state_unavailable"));
      expect(await rpc.tool("stop_worker", { sandboxId: workerId })).toEqual(err("state_unavailable"));
      expect(tunnel).toHaveLength(0);
      expect(await rpc.tool("list_sandboxes")).toEqual(err("state_unavailable"));
      expect(await rpc.tool("list_snapshots")).toEqual(err("state_unavailable"));
      expect(tunnel).toHaveLength(0);
      const bound = await new Stdio({
        key, env: { BOAT_API_BASE_URL: "", HTTPS_PROXY: rpcProxy, NO_PROXY: "*", no_proxy: "boat.dev" },
      }).open();
      expect(await bound.tool("list_sandboxes")).toEqual(err("upstream_unavailable"));
      expect(tunnel.join("")).toMatch(/^CONNECT boat\.dev:443 HTTP\/1\.[01]/);
      expect(tunnel.join("")).not.toContain(key);
      expect(seen).toHaveLength(0);
    } finally {
      proxy.stop(true);
    }
  });

  test("distinguishes proxy failure responses from Boat JSON denial", async () => {
    const cases = [
      { status: 403, body: "", contentType: "application/json", code: "upstream_unavailable" },
      { status: 403, body: '{"error":{"code":"forbidden"}}', contentType: "text/plain", code: "upstream_unavailable" },
      { status: 407, body: '{"error":"denied"}', contentType: "application/json", code: "upstream_unavailable" },
      { status: 502, body: "<html></html>", contentType: "text/html", code: "upstream_unavailable" },
      { status: 403, body: '{"error":{"code":"forbidden"}}', contentType: "application/json; charset=utf-8", code: "auth_denied" },
    ];
    let requests = 0;
    await withKeepProxy(() => {
      const { status, body, contentType } = cases[requests++]!;
      return new Response(body, { status, headers: { "Content-Type": contentType } });
    }, async rpc => {
      for (const { code } of cases) expect(await rpc.tool("list_sandboxes")).toEqual(err(code));
      expect(requests).toBe(cases.length);
    });
  });

  test("reports an unknown command outcome when the proxy returns HTML 502", async () => {
    const sandbox = mockSandbox(ciId, "ci");
    let commands = 0;
    await withKeepProxy(request => {
      const path = new URL(request.url).pathname;
      if (path === "/api/v1/sandboxes" && request.method === "POST") {
        return reply("sandbox.created", { sandbox, status: "provisioning", ttlSeconds: 300 }, 202);
      }
      if (path === `/api/v1/sandboxes/${ciId}` && request.method === "GET") {
        return reply("sandbox.info", { sandbox });
      }
      if (path === `/api/v1/sandboxes/${ciId}/commands` && request.method === "POST") {
        commands++;
        return new Response("<html></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      }
      return failure(404, "unexpected_request");
    }, async rpc => {
      expect((await rpc.tool("create_ci_sandbox", ci)).error).toBe(false);
      expect(await rpc.tool("exec_in_ci_sandbox", { sandboxId: ciId, command: "true" })).toEqual(err("command_outcome_unknown"));
      expect(commands).toBe(1);
    });
  });

  test("rejects unknown TLS roots even when the launch environment requests disabled verification", async () => {
    const key = join(temp, "tls.key");
    const cert = join(temp, "tls.pem");
    const generated = Bun.spawnSync([
      "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
      "-keyout", key, "-out", cert,
    ], { cwd: temp });
    expect(generated.exitCode).toBe(0);
    let requests = 0;
    const tls = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { key: Bun.file(key), cert: Bun.file(cert) },
      fetch() {
        requests++;
        return reply("sandbox.list", { sandboxes: [] });
      },
    });
    try {
      const env = { BOAT_API_BASE_URL: `https://127.0.0.1:${tls.port}`, NODE_TLS_REJECT_UNAUTHORIZED: "0" };
      const rejected = await new Stdio({ env }).open();
      expect(await rejected.tool("list_sandboxes")).toEqual(err("upstream_unavailable"));
      expect(requests).toBe(0);
      const trusted = await new Stdio({ env: { ...env, NODE_EXTRA_CA_CERTS: cert } }).open();
      expect(await trusted.tool("list_sandboxes")).toEqual({ error: false, data: { sandboxes: [], nextCursor: null } });
      expect(requests).toBe(1);
    } finally {
      tls.stop(true);
    }
  });

  test("defaults to private state and separates receipts for different direct keys", async () => {
    const env = { BOAT_MCP_STATE_DIR: undefined, BOAT_MCP_BINDING_ID: undefined, XDG_STATE_HOME: join(temp, "xdg") };
    const first = await new Stdio({ env }).open();
    expect((await first.tool("create_worker", worker)).error).toBe(false);
    const second = await new Stdio({ env, key: rotatedKey }).open();
    expect(await second.tool("stop_worker", { sandboxId: workerId })).toEqual(err("policy_refused"));
    expect((await second.tool("create_worker", { ...worker, ttlSeconds: 700 })).error).toBe(false);
    expect(creates.size).toBe(2);

    const state = join(env.XDG_STATE_HOME, "boat-mcp");
    expect(statSync(state).mode & 0o777).toBe(0o700);
    expect(statSync(join(state, "requests.sqlite")).mode & 0o777).toBe(0o600);
  });

  test("creates a private journal despite a restrictive umask", async () => {
    const directory = join(temp, "new-state");
    const rpc = await new Stdio({ env: { BOAT_MCP_STATE_DIR: directory }, umask: "0777" }).open();
    expect((await rpc.tool("create_worker", worker)).error).toBe(false);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(join(directory, "requests.sqlite")).mode & 0o777).toBe(0o600);
  });

  test("rejects symlinks in the journal", async () => {
    const dbPath = join(temp, "requests.sqlite");
    const linkPath = join(temp, "state-link");
    symlinkSync(temp, linkPath);
    const linkedDir = await new Stdio({ env: { BOAT_MCP_STATE_DIR: linkPath } }).open();
    expect(await linkedDir.tool("create_worker", worker)).toEqual(err("state_unavailable"));

    const target = join(temp, "target");
    writeFileSync(target, "");
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      symlinkSync(target, dbPath + suffix);
      const rpc = await new Stdio().open();
      expect(await rpc.tool("create_worker", worker)).toEqual(err("state_unavailable"));
      rmSync(dbPath + suffix);
    }
    expect(seen).toHaveLength(0);
  });

  test("refuses exposed journal directories and database files without changing modes", async () => {
    const dbPath = join(temp, "requests.sqlite");
    writeFileSync(dbPath, "", { mode: 0o600 });
    for (const [path, privateMode, modes] of [
      [temp, 0o700, [0o740, 0o702]],
      [dbPath, 0o600, [0o640, 0o602]],
    ] as const) {
      for (const mode of modes) {
        chmodSync(path, mode);
        const rpc = await new Stdio().open();
        expect(await rpc.tool("create_worker", worker)).toEqual(err("state_unavailable"));
        expect(statSync(path).mode & 0o777).toBe(mode);
        chmodSync(path, privateMode);
      }
    }
    expect(seen).toHaveLength(0);
  });

  test("refuses each exposed SQLite sidecar without changing its mode", async () => {
    const original = await new Stdio().open();
    expect((await original.tool("create_worker", worker)).error).toBe(false);
    await original.close();
    const path = join(temp, "requests.sqlite");
    const db = new Database(path);
    try {
      db.exec("PRAGMA journal_mode = WAL; UPDATE creation SET createdAt = createdAt + 1;");
      writeFileSync(path + "-journal", "", { mode: 0o600 });
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        const file = path + suffix;
        chmodSync(file, 0o644);
        const rpc = await new Stdio().open();
        expect(await rpc.tool("create_worker", worker)).toEqual(err("state_unavailable"));
        expect(statSync(file).mode & 0o777).toBe(0o644);
        chmodSync(file, 0o600);
      }
    } finally {
      db.close();
    }
  });

  test("projects a cached receipt and refuses corrupt receipt fields", async () => {
    const rpc = await new Stdio().open();
    const original = await rpc.tool("create_worker", worker);
    expect(original.error).toBe(false);
    const db = new Database(join(temp, "requests.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.run("UPDATE creation SET receipt = ?", [JSON.stringify({ ...original.data, secretUrl })]);
      expect(await rpc.tool("create_worker", worker)).toEqual(original);
      for (const receipt of ["{", '{"status":"ready"}', JSON.stringify({ ...original.data, sandboxId: ciId })]) {
        db.run("UPDATE creation SET receipt = ?", [receipt]);
        expect(await rpc.tool("create_worker", worker)).toEqual(err("state_unavailable"));
        expect(await rpc.tool("stop_worker", { sandboxId: workerId })).toEqual(err("state_unavailable"));
      }
      db.run("UPDATE creation SET receipt = ?", [JSON.stringify(original.data)]);
      expect((await rpc.tool("stop_worker", { sandboxId: workerId })).error).toBe(false);
    } finally {
      db.close();
    }
  });

  test("refuses CI mutations when the owner or safety flags are missing or unsafe", async () => {
    const rpc = await new Stdio().open();
    expect((await rpc.tool("create_ci_sandbox", ci)).error).toBe(false);
    for (const fields of [
      { access: undefined }, { access: "shared" },
      { holdsCreatorLogins: undefined }, { holdsCreatorLogins: true },
      { snapshots: undefined }, { snapshots: true },
      { environment: undefined }, { environment: "base" }, { environment: false },
    ]) {
      override = call => call.method === "GET" && call.path.endsWith(ciId)
        ? reply("sandbox.info", { sandbox: { ...mockSandbox(ciId, "ci"), ...fields } }) : undefined;
      expect(await rpc.tool("exec_in_ci_sandbox", { sandboxId: ciId, command: "true" })).toEqual(err("policy_refused"));
      expect(await rpc.tool("destroy_ci_sandbox", { sandboxId: ciId })).toEqual(err("policy_refused"));
    }
    expect(seen.some(r => r.path.endsWith("/commands") || r.method === "DELETE")).toBe(false);
  });

  test("refuses a worker mutation when owner access or the configured environment is absent", async () => {
    const rpc = await new Stdio().open();
    expect((await rpc.tool("create_worker", worker)).error).toBe(false);
    for (const fields of [{ access: undefined }, { access: "shared" }, { environment: undefined }, { environment: null }]) {
      override = call => call.method === "GET" && call.path.endsWith(workerId)
        ? reply("sandbox.info", { sandbox: { ...mockSandbox(workerId, "worker"), ...fields } }) : undefined;
      expect(await rpc.tool("stop_worker", { sandboxId: workerId })).toEqual(err("policy_refused"));
    }
    expect(seen.some(r => r.path.endsWith("/stop"))).toBe(false);
  });

  test("refuses to stop or resume a worker without confirmed disk snapshots", async () => {
    const rpc = await new Stdio().open();
    expect((await rpc.tool("create_worker", worker)).error).toBe(false);
    const sandbox = sandboxes.get(workerId)!;
    for (const snapshots of [false, undefined]) {
      sandbox.snapshots = snapshots;
      for (const name of ["stop_worker", "resume_worker"]) {
        expect(await rpc.tool(name, { sandboxId: workerId })).toEqual(err("policy_refused"));
      }
    }
    expect(seen.filter(r => r.method === "POST").map(r => r.path)).toEqual(["/api/v1/sandboxes"]);
  });

  test("reports an unknown command outcome after dispatch when the reply is lost or unreadable", async () => {
    const rpc = await new Stdio().open();
    expect((await rpc.tool("create_ci_sandbox", ci)).error).toBe(false);
    for (const reply of [
      () => failure(504, "gateway_timeout"),
      () => new Response("{"),
      () => Response.json({ type: "command.finished", success: true }),
    ]) {
      override = call => call.path.endsWith("/commands") ? reply() : undefined;
      expect(await rpc.tool("exec_in_ci_sandbox", { sandboxId: ciId, command: "true" })).toEqual(err("command_outcome_unknown"));
    }
    expect(seen.filter(r => r.path.endsWith("/commands"))).toHaveLength(3);
  });

  test("uses a larger reply limit for lists than for a single sandbox", async () => {
    const rpc = await new Stdio().open();
    const padding = "a".repeat(600 * 1024);
    override = call => call.path.endsWith("/sandboxes")
      ? reply("sandbox.list", { sandboxes: [], padding })
      : reply("sandbox.info", { sandbox: mockSandbox(workerId, "worker"), padding });
    expect((await rpc.tool("list_sandboxes")).error).toBe(false);
    expect(await rpc.tool("get_sandbox", { sandboxId: workerId })).toEqual(err("upstream_invalid"));
    override = () => reply("sandbox.list", { sandboxes: [], padding: padding.repeat(4) });
    expect(await rpc.tool("list_sandboxes")).toEqual(err("upstream_invalid"));
  });

  test("production binary ignores ambient proxies and loopback overrides, and permits proxy opt-in", async () => {
    const buildRoot = join(temp, "build-prod");
    const binary = buildBinary(buildRoot);
    const tunnel: string[] = [];
    const proxy = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, chunk) {
          tunnel.push(Buffer.from(chunk).toString("utf8"));
          socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        },
      },
    });
    try {
      const env = {
        HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
        BOAT_API_BASE_URL: base, BUN_CONFIG_VERBOSE_FETCH: "curl", NODE_DEBUG: "http,https", BUN_TEST: "1",
      };
      const direct = await new Stdio({ binary, env }).open();
      direct.send({ jsonrpc: "2.0", id: 101, method: "tools/call", params: { name: "get_account_limits" } });
      await Bun.sleep(200);
      direct.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 101 } });
      await direct.close();
      expect(tunnel).toHaveLength(0);
      expect(seen).toHaveLength(0);

      const invalid = await new Stdio({ binary, env: { ...env, BOAT_MCP_PROXY_URL: "file:///tmp/proxy" } }).open();
      expect(await invalid.tool("get_account_limits")).toEqual(err("policy_refused"));
      const rpc = await new Stdio({
        binary, env: { ...env, HTTPS_PROXY: "http://127.0.0.1:1", BOAT_MCP_PROXY_URL: env.HTTPS_PROXY, NO_PROXY: "*" },
      }).open();
      expect(await rpc.tool("get_account_limits")).toEqual(err("upstream_unavailable"));
      expect(tunnel.join("")).toMatch(/^CONNECT boat\.dev:443 HTTP\/1\.[01]/);
      expect(tunnel.join("")).not.toContain(apiKey);
      expect(tunnel.join("")).not.toMatch(/\r\nAuthorization:/i);
      expect(seen).toHaveLength(0);
      await rpc.close();
    } finally {
      proxy.stop(true);
    }
  }, 20_000);

  test("builds the executable and runs a stdio probe without loading a local .env", async () => {
    const buildRoot = join(temp, "build");
    const binary = buildBinary(buildRoot);
    writeFileSync(join(temp, ".env"), `BOAT_API_KEY=${apiKey}\n`);
    writeFileSync(join(temp, "bunfig.toml"), 'preload = ["./unexpected.ts"]\n');
    writeFileSync(join(temp, "unexpected.ts"), 'throw new Error("Untrusted preload ran");\n');
    const anonymous = await new Stdio({ binary, cwd: temp, key: null }).open();
    const tools = (await anonymous.request("tools/list")).result?.tools;
    expect(tools).toHaveLength(12);
    expect(tools?.find(tool => tool.name === "list_snapshots")?.description).toBe(
      "List completed sandbox snapshot metadata. Do not save or share snapshots of enrolled worker disks.",
    );
    expect(await anonymous.tool("list_sandboxes")).toEqual(err("auth_missing"));
    expect(seen).toHaveLength(0);
  }, 20_000);
});
