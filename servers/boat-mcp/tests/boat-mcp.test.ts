import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
const stopId = "stop_0123456789abcdef";
const deleteId = "bdop_0123456789abcdef0123456789abcdef";
const snapshotId = "7417be09-d419-4ae0-b3fc-7f04a5a71ef1";

type Wire = { id: number | null; error?: { code: number }; result?: {
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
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
  ttlSeconds: number;
};

let temp: string;
let base: string;
let stopMock: () => void;
let seen: Seen[];
let sandboxes: Map<string, Sandbox>;
let override: ((r: Seen) => Response | undefined) | undefined;
let loseCreate: boolean;
let creates: Map<string, { body: unknown; sandbox: Sandbox }>;
const children = new Set<{ close(): Promise<unknown> }>();

function mockSandbox(id: string, role: string): Sandbox {
  return {
    id, labels: { act_role: role }, environment: role === "worker" ? "base" : null,
    snapshots: role === "worker", holdsCreatorLogins: false, access: "owner",
    name: "Build machine", state: "provisioning", ttlSeconds: 900,
  };
}

function reply(type: string, fields: object, status = 200) {
  return Response.json({ ok: true, type, ...fields }, { status });
}

function failure(status: number, code: string) {
  const message = `Bearer ${apiKey} ${secretUrl} ${envSecret}`;
  return Response.json({
    ok: false, type: "sandbox.error", status, code, message, error: { code, status, message },
  }, { status });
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
      const intercepted = override?.(call);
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
          snapshots: [{ id: snapshotId, sandboxId: workerId, status: "completed", downloadUrl: secretUrl }],
          pageInfo: { nextCursor: null },
        });
      }
      if (path === "/api/v1/account/data-retention" && method === "GET") {
        return reply("data_retention.info", { enabled: false, snapshotsOff: false, monitoringOff: false });
      }
      if (path === "/api/v1/environments" && method === "GET") {
        return reply("environments.list", {
          environments: [{ id: snapshotId, name: "base", envContents: envSecret, secretFiles: [apiKey] }],
        });
      }
      if (path === "/api/v1/limits" && method === "GET") {
        return reply("limits.info", {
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
      if (!action && method === "PATCH") {
        return reply("sandbox.info", { sandbox });
      }
      if (action === "stop" && method === "POST") {
        return reply("sandbox.stopping", { id: sandboxId, status: "archiving", operation: { id: stopId, status: "pending", error: apiKey } }, 202);
      }
      if (action === "commands" && method === "POST") {
        return reply("command.finished", { success: true, exitCode: 0, timedOut: false, stdout: apiKey, stderr: secretUrl, cwd: envSecret });
      }
      if (!action && method === "DELETE" && sandboxId) {
        if (headers.get("X-Ascii-Confirm-Delete") !== sandboxId) return failure(409, "delete_confirmation_required");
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
  private buffered = "";
  private decoder = new TextDecoder();
  private counter = 0;

  constructor(options: { key?: string | null; env?: Record<string, string | undefined>; binary?: string; cwd?: string; umask?: string } = {}) {
    const env: Record<string, string | undefined> = {
      PATH: process.env.PATH ?? "", NODE_ENV: "test", BOAT_API_BASE_URL: base, BOAT_MCP_STATE_DIR: temp, BOAT_MCP_BINDING_ID: "test-binding",
      ...options.env,
    };
    if (options.key !== null) env.BOAT_API_KEY = options.key ?? apiKey;
    const argv = options.binary ? [options.binary] : [process.execPath, "--no-env-file", join(cwd, "src/index.ts")];
    const command = options.umask
      ? ["/bin/sh", "-c", 'umask "$1"; shift; exec "$@"', "stdio", options.umask, ...argv] : argv;
    this.proc = Bun.spawn(command, {
      cwd: options.cwd ?? cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    this.reader = this.proc.stdout.getReader();
    children.add(this);
  }

  send(value: object) {
    this.proc.stdin.write(JSON.stringify(value) + "\n");
    this.proc.stdin.flush();
  }

  async read(): Promise<Wire> {
    while (!this.buffered.includes("\n")) {
      const chunk = (await this.reader.read()).value;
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

  async request(method: string, params?: object) {
    const id = ++this.counter;
    this.send({ jsonrpc: "2.0", id, method, params });
    const answer = await this.read();
    expect(answer.id).toBe(id);
    return answer;
  }

  async open() {
    await this.request("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "boat-tests", version: "1" },
    });
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return this;
  }

  async tool(name: string, args?: object) {
    const wire = await this.request("tools/call", { name, arguments: args });
    expect(wire.error).toBeUndefined();
    const result = wire.result!;
    return { data: result.structuredContent!, error: result.isError === true };
  }

  async close() {
    if (!children.delete(this)) return;
    this.proc.stdin.end();
    const timeout = setTimeout(() => this.proc.kill(), 1_000);
    try {
      const stderr = await new Response(this.proc.stderr).text();
      expect(await this.proc.exited).toBe(0);
      expect(stderr.length).toBe(0);
    } finally {
      clearTimeout(timeout);
    }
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
  test("refuses reads and worker creation without a key", async () => {
    const rpc = await new Stdio({ key: null }).open();
    for (const name of ["list_sandboxes", "create_worker"]) expect(await rpc.tool(name)).toEqual(err("auth_missing"));
    expect(seen).toHaveLength(0);
  });

  test("blocks calls before initialization and ignores worker creation notifications", async () => {
    const rpc = new Stdio();
    expect((await rpc.request("tools/call", { name: "list_sandboxes" })).error?.code).toBe(-32002);
    await rpc.open();
    rpc.send({ jsonrpc: "2.0", method: "tools/call", params: { name: "create_worker", arguments: worker } });
    await rpc.request("ping");
    expect(seen).toHaveLength(0);
  });

  test("isolates page handles, redacts secrets and scopes reads to the configured wallet", async () => {
    sandboxes.set(workerId, mockSandbox(workerId, "worker"));
    sandboxes.set(ciId, { ...mockSandbox(ciId, "ci"), name: `Bearer ${apiKey}` });
    const rpc = await new Stdio({ env: { BOAT_ORG: "team_test" } }).open();
    const list = await rpc.tool("list_sandboxes");
    const nextCursor = list.data.nextCursor;
    expect(await rpc.tool("list_snapshots", { cursor: nextCursor })).toEqual(err("invalid_arguments"));
    expect(await rpc.tool("list_sandboxes", { cursor: "cur_" + "0".repeat(32) })).toEqual(err("invalid_arguments"));
    expect((await rpc.tool("list_sandboxes", { cursor: nextCursor })).error).toBe(false);
    expect((list.data.sandboxes as object[])[1]).not.toHaveProperty("name");
    expect((await rpc.tool("get_sandbox", { sandboxId: workerId })).error).toBe(false);
    expect((await rpc.tool("list_snapshots")).error).toBe(false);
    expect((await rpc.tool("list_environments")).error).toBe(false);
    expect((await rpc.tool("get_account_limits")).error).toBe(false);
    const queries = seen.map(x => [x.path, x.query]);
    expect(queries).toEqual([
      ["/api/v1/sandboxes", { org: "team_test" }],
      ["/api/v1/sandboxes", { org: "team_test", cursor: providerCursor }],
      [`/api/v1/sandboxes/${workerId}`, {}],
      ["/api/v1/snapshots", {}],
      ["/api/v1/environments", { org: "team_test" }],
      ["/api/v1/limits", { include: "features", org: "team_test" }],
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
    expect(seen.filter(r => r.method === "POST" && r.path === "/api/v1/sandboxes")).toHaveLength(1);
  });

  test("persists the worker key across processes and rejects changed bodies", async () => {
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
    expect(posts[1]?.headers.get("Idempotency-Key")).toBe(posts[0]?.headers.get("Idempotency-Key"));
    expect(posts[0]?.body).toEqual({ type: "small", environment: "base", ttlSeconds: 900, visibility: "private", labels: { act_role: "worker" } });
    expect(posts[1]?.body).toEqual(posts[0]?.body);
    expect(creates.size).toBe(1);

    expect((await rpc.tool("extend_worker_ttl", { sandboxId: workerId, ttlSeconds: 1800 })).error).toBe(false);
    expect(seen.at(-1)?.body).toEqual({ ttlSeconds: 1800, extendOnly: true });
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
    expect((await rpc.tool("create_ci_sandbox", ci)).error).toBe(false);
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

    expect((await rpc.tool("exec_in_ci_sandbox", { sandboxId: ciId, command: "true" })).error).toBe(false);
    expect((await rpc.tool("destroy_ci_sandbox", { sandboxId: ciId })).error).toBe(false);
    expect(seen.at(-1)?.headers.get("X-Ascii-Confirm-Delete")).toBe(ciId);
  });

  test("rejects unknown arguments, unsafe IDs, invalid TTL and unbound environments before REST", async () => {
    const rpc = await new Stdio().open();
    for (const ttlSeconds of [0, 2_592_001]) {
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
      expect((await trusted.tool("list_sandboxes")).error).toBe(false);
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

  test("refuses CI mutations when the author or safety flags are missing or unsafe", async () => {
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

    writeFileSync(join(temp, ".env"), `BOAT_API_KEY=${apiKey}\n`);
    writeFileSync(join(temp, "bunfig.toml"), 'preload = ["./unexpected.ts"]\n');
    writeFileSync(join(temp, "unexpected.ts"), 'throw new Error("Untrusted preload ran");\n');
    const anonymous = await new Stdio({ binary, cwd: temp, key: null }).open();
    expect(await anonymous.tool("list_sandboxes")).toEqual(err("auth_missing"));
    expect(seen).toHaveLength(0);
  }, 20_000);
});
