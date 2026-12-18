import { ActClient } from "./client";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Hono } from "hono";
import { ACT_MCP_TOOL_NAMES, ACT_MCP_VERSION } from "./tools";
import { createMcpApp } from "./app";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "act-mcp-"));
const priorHome = process.env.ACT_HOME;
beforeAll(() => { process.env.ACT_HOME = home; });
afterAll(() => {
  if (priorHome === undefined) delete process.env.ACT_HOME;
  else process.env.ACT_HOME = priorHome;
  rmSync(home, { recursive: true, force: true });
});

const TOKEN = "operator-secret";
type Route = { status?: number; json: unknown };

function setup(routes: Record<string, Route>, roots: string[] = []) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetchFn = async (url: string, init: RequestInit) => {
    const u = new URL(String(url));
    const key = `${init?.method ?? "GET"} ${u.pathname}`;
    calls.push({ method: init?.method ?? "GET", path: u.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const r = routes[key];
    if (!r) return new Response(JSON.stringify({ error: `stub: no ${key}` }), { status: 404 });
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200 });
  };
  const { app, oauth } = createMcpApp({ actUrl: "http://127.0.0.1:1", publicUrl: "http://127.0.0.1:8792", token: TOKEN, originUrl: "https://accounts.test", bridgeToken: "", bridgeLabel: "test", roots, fetchFn });
  return { app, calls, oauth };
}

async function rpc(app: Hono, method: string, params?: unknown, token: string | null = TOKEN) {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  });
  return res;
}

async function rpcJson(app: Hono, method: string, params?: unknown, token: string | null = TOKEN) {
  const res = await rpc(app, method, params, token);
  const text = await res.text();
  if (!res.ok) return { status: res.status, headers: res.headers, json: null as unknown };
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const line = text.split("\n").find(l => l.startsWith("data: "));
    return { status: res.status, headers: res.headers, json: JSON.parse(line!.slice(6)) as { result?: unknown; error?: unknown } };
  }
  return { status: res.status, headers: res.headers, json: JSON.parse(text) as { result?: unknown; error?: unknown } };
}

async function tool(app: Hono, name: string, args: unknown) {
  const { json } = await rpcJson(app, "tools/call", { name, arguments: args });
  const result = (json as { result: { content: { text: string }[]; isError?: boolean } }).result;
  return { ...result, parsed: JSON.parse(result.content[0]!.text) as Record<string, unknown> };
}

const THREAD = { id: "t1", project_id: "p1", title: "job", model: null, effort: null, mode: null, multitask: null, last_stop_reason: null, created_at: 1, updated_at: 2 };

describe("mcp transport", () => {
  test("initialize identifies the published Act server", async () => {
    const { app } = setup({});
    const { json } = await rpcJson(app, "initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" },
    });
    expect(json).toMatchObject({ result: { serverInfo: { name: "act", version: ACT_MCP_VERSION } } });
  });

  test("/mcp without a bearer is 401 with resource metadata", async () => {
    const { app } = setup({});
    const res = await rpc(app, "tools/list", {}, null);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(".well-known/oauth-protected-resource");
  });
});

describe("thread boundaries", () => {
  test("refuses: neither target, relative path, outside roots", async () => {
    const { app, calls } = setup({}, ["/tmp/roots"]);
    for (const args of [{ prompt: "x" }, { prompt: "x", workspace: "rel/path" }, { prompt: "x", workspace: "/elsewhere" }]) {
      const r = await tool(app, "act_delegate", args);
      expect(r.isError).toBe(true);
      expect(calls).toHaveLength(0);
    }
  });

  test("no roots configured: workspace delegates are refused, projectId works", async () => {
    const { app, calls } = setup({ "POST /api/threads": { json: { thread: THREAD } } });
    const bad = await tool(app, "act_delegate", { prompt: "x", workspace: "/tmp/anywhere" });
    expect(bad.isError).toBe(true);
    expect(calls).toHaveLength(0);
    const good = await tool(app, "act_delegate", { prompt: "x", projectId: "p1" });
    expect(good.parsed.threadId).toBe("t1");
  });

  test("a leading # is escaped and noted, never a silent memory write", async () => {
    const { app, calls } = setup({
      "POST /api/threads": { json: { thread: THREAD } },
      "POST /api/threads/t1/messages": { json: { ok: true } },
    });
    const d = await tool(app, "act_delegate", { prompt: "## Task\nDo it.", projectId: "p1" });
    expect(d.parsed.note).toContain("memory write");
    expect(calls[0]!.body).toMatchObject({ text: "\u200b## Task\nDo it." });
    const s = await tool(app, "act_steer", { threadId: "t1", text: "# remember this" });
    expect(s.parsed.note).toContain("memory write");
    expect(calls[1]!.body).toMatchObject({ text: "\u200b# remember this" });
  });

  test("rewind escapes a leading # and refuses bad seq and unknown restore checkpoints", async () => {
    const { app, calls } = setup({
      "POST /api/threads/t1/restore": { status: 400, json: { error: "unknown checkpoint" } },
      "POST /api/threads/t1/rewind": { json: { ok: true } },
    });
    const r = await tool(app, "act_rewind", { confirm: true, threadId: "t1", seq: 1, text: "# retry" });
    expect(r.parsed.note).toContain("memory write");
    expect(calls[0]!.body).toMatchObject({ text: "\u200b# retry" });
    const { json } = await rpcJson(app, "tools/call", { name: "act_rewind", arguments: { confirm: true, threadId: "t1", seq: 0, text: "x" } });
    const bad = (json as { result: { isError: boolean; content: { text: string }[] } }).result;
    expect(bad.isError).toBe(true);
    const restore = await tool(app, "act_restore", { confirm: true, threadId: "t1", checkpoint: "nope" });
    expect(restore.isError).toBe(true);
  });

  test("stale answers surface the 409", async () => {
    const { app } = setup({ "POST /api/threads/t1/answers": { status: 409, json: { error: "stale answer" } } });
    const r = await tool(app, "act_answer", { threadId: "t1", callId: "old" });
    expect(r.isError).toBe(true);
    expect(r.parsed.error).toContain("409");
    expect(r.parsed.error).not.toContain("stale answer");
  });
});

describe("project tools", () => {
  const PROJECT = { id: "p1", name: "a", description: "", model: "m", effort: "e", mode: "agent", multitask: false, workspace: "/tmp/roots/a", created_at: 1, updated_at: 2 };

  test("create gates workspaces under roots, allows scratch without them", async () => {
    const { app, calls } = setup({ "POST /api/projects": { json: { project: PROJECT } } }, ["/tmp/roots"]);
    for (const args of [{ workspace: "rel/path" }, { workspace: "/elsewhere" }]) {
      const r = await tool(app, "act_create_project", args);
      expect(r.isError).toBe(true);
      expect(calls).toHaveLength(0);
    }
    const scratch = await tool(app, "act_create_project", { scratch: true, name: "s" });
    expect(scratch.isError).toBeFalsy();
    expect(calls.at(-1)!.body).toMatchObject({ name: "s", scratch: true });

    const noroot = setup({ "POST /api/projects": { json: { project: PROJECT } } });
    const refused = await tool(noroot.app, "act_create_project", { workspace: "/tmp/anywhere" });
    expect(refused.isError).toBe(true);
    expect(noroot.calls).toHaveLength(0);
    const allowed = await tool(noroot.app, "act_create_project", { scratch: true });
    expect(allowed.isError).toBeFalsy();
  });
});

describe("naming", () => {
  const noSnake = (o: unknown) =>
    expect(Object.keys(o as Record<string, unknown>).filter(k => k.includes("_"))).toEqual([]);

  test("tools/list: all public tools carry full inputSchema with camelCase params", async () => {
    const { app } = setup({});
    const { json } = await rpcJson(app, "tools/list", {});
    const tools = (json as { result: { tools: { name: string; inputSchema: { type: string; properties?: Record<string, unknown> } }[] } }).result.tools;
    expect(tools.map(t => t.name).sort()).toEqual([...ACT_MCP_TOOL_NAMES].sort());
    for (const t of tools) {
      expect(t.inputSchema?.type).toBe("object");
      for (const p of Object.keys(t.inputSchema?.properties ?? {})) expect(p).not.toContain("_");
    }
  });

  test("status/check/list/configure payloads use camelCase ids; payload bodies keep engine vocabulary", async () => {
    const detail = {
      thread: THREAD, todos: [], live: true, pendingQuestion: null, tasks: [], backgroundPending: 0,
      entries: [{
        id: "e1", thread_id: "t1", seq: 1, kind: "item",
        payload: { item: { type: "response", id: "r1", parts: [{ type: "call", id: "c1", name: "StrReplace", args: JSON.stringify({ path: "/w/a", old_string: "a", new_string: "b" }) }] } },
        created_at: 1,
      }],
    };
    const { app } = setup({
      "GET /api/health": { json: { busy: false, memoryPending: 0 } },
      "GET /api/models": { json: { data: [{ id: "m1", label: "M", provider: "p", owned_by: "P", efforts: ["high"] }] } },
      "GET /api/projects": { json: { projects: [{ id: "p1", name: "a", workspace: "/w", model: "m", effort: "e", mode: "agent", multitask: false, created_at: 1, updated_at: 2 }] } },
      "GET /api/projects/p1/threads": { json: { threads: [THREAD] } },
      "GET /api/providers/muse/usage": { json: {} },
      "GET /api/providers/zai/usage": { json: {} },
      "GET /api/providers/chatgpt/usage": { json: {} },
      "GET /api/providers/devin/status": { json: {} },
      "GET /api/threads/t1": { json: detail },
      "PATCH /api/threads/t1": { json: { thread: THREAD } },
      "POST /api/projects": { json: { project: { id: "p1", workspace: "/w", created_at: 1, updated_at: 2 } } },
      "PATCH /api/projects/p1": { json: { project: { id: "p1", workspace: "/w", created_at: 1, updated_at: 2 } } },
    });
    const s = await tool(app, "act_status", {});
    noSnake((s.parsed.projects as unknown[])[0]);
    noSnake((s.parsed.threads as unknown[])[0]);
    expect((s.parsed.threads as { projectId: string }[])[0]!.projectId).toBe("p1");

    const c = await tool(app, "act_check", { threadId: "t1" });
    noSnake(c.parsed.thread);
    expect(c.parsed.thread).toMatchObject({ projectId: "p1" });
    const entry = (c.parsed.entries as Record<string, unknown>[])[0]!;
    noSnake(Object.fromEntries(Object.entries(entry).filter(([k]) => k !== "payload")));
    expect(JSON.stringify(entry.payload)).toContain("old_string");

    const l = await tool(app, "act_list", {});
    const row = (l.parsed as unknown as Record<string, unknown>[])[0]!;
    noSnake(Object.fromEntries(Object.entries(row).filter(([k]) => k !== "project")));
    expect(row).toMatchObject({ projectId: "p1" });

    const m = await tool(app, "act_models", {});
    const rows = m.parsed as unknown as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({ ownedBy: "P" });
    expect(rows[0]).not.toHaveProperty("owned_by");

    const cfg = await tool(app, "act_configure", { threadId: "t1", mode: "plan" });
    noSnake(cfg.parsed);
    const created = await tool(app, "act_create_project", { scratch: true });
    noSnake(Object.fromEntries(Object.entries(created.parsed).filter(([k]) => k !== "hint")));
    const cfgp = await tool(app, "act_configure_project", { projectId: "p1", mode: "plan" });
    noSnake(cfgp.parsed);
  });
});

test("destructive calls require confirmation and never turn an empty task id into cancel-all", async () => {
  const { app, calls } = setup({ "DELETE /api/threads/t1": { json: { ok: true } } });
  for (const [name, args] of [
    ["act_delete_thread", { threadId: "t1" }],
    ["act_delete_project", { projectId: "p1" }],
    ["act_restore", { threadId: "t1", checkpoint: "abc" }],
    ["act_rewind", { threadId: "t1", seq: 1, text: "new" }],
    ["act_stop", { threadId: "t1" }],
    ["act_cancel_task", { threadId: "t1" }],
    ["act_cancel_task", { threadId: "t1", taskId: "", confirm: true }],
    ["act_delete_thread", { threadId: "..", confirm: true }],
  ] as const) {
    const { json } = await rpcJson(app, "tools/call", { name, arguments: args });
    expect(json).toMatchObject({ result: { isError: true } });
    expect(calls).toHaveLength(0);
  }
  expect((await tool(app, "act_delete_thread", { threadId: "t1", confirm: true })).parsed.ok).toBe(true);
  expect(calls).toHaveLength(1);
});

test("tool errors expose status but not upstream diagnostics", async () => {
  const { app } = setup({ "GET /api/projects": { status: 500, json: { error: "sensitive diagnostic" } } });
  const result = await tool(app, "act_projects", {});
  expect(result.isError).toBe(true);
  expect(result.parsed.error).toContain("500");
  expect(result.parsed.error).not.toContain("sensitive diagnostic");
});

test("Act accepts only local targets and limits decoded responses without following redirects", async () => {
  let options: RequestInit | undefined;
  const local = new ActClient("http://127.0.0.1:1", async (_url, init) => {
    options = init;
    return Response.json({ content: "x".repeat(8 * 1024 * 1024) });
  });
  await expect(local.health()).rejects.toMatchObject({ status: 502 });
  expect(options?.redirect).toBe("manual");
  expect(options?.signal).toBeInstanceOf(AbortSignal);
  for (const url of ["https://remote.test", "http://user@localhost", "http://localhost/?next="]) {
    expect(() => new ActClient(url)).toThrow();
  }
});

test("a scoped access token cannot use a hidden tool even with confirmation", async () => {
  const { app, oauth, calls } = setup({});
  const { accessToken } = oauth.mintTokens("client", "mcp", "grant");
  oauth.grantScopes.set("grant", ["act_models"]);
  const { json } = await rpcJson(app, "tools/call", {
    name: "act_delete_thread", arguments: { threadId: "t1", confirm: true },
  }, accessToken);
  expect(json).toMatchObject({ result: { isError: true } });
  expect(calls).toHaveLength(0);
});

test("disconnect cancels a pending Act response without returning the abort reason", async () => {
  const request = new AbortController();
  const reading = Promise.withResolvers<void>();
  let cancelled = false;
  const client = new ActClient("http://127.0.0.1:1", async () => new Response(new ReadableStream({
    pull() { reading.resolve(); },
    cancel() { cancelled = true; },
  })), request.signal);
  const pending = client.health();
  await reading.promise;
  request.abort(new Error("private diagnostic"));
  await expect(pending).rejects.toMatchObject({ status: 504, message: "Act request interrupted" });
  expect(cancelled).toBe(true);
});
