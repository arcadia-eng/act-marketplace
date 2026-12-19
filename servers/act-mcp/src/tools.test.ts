import { ActClient } from "./client";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Hono } from "hono";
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
  const calls: { body: unknown }[] = [];
  const fetchFn = async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const key = `${init.method} ${u.pathname}`;
    calls.push({ body: init.body ? JSON.parse(String(init.body)) : undefined });
    const r = routes[key];
    if (!r) return new Response(null, { status: 404 });
    return Response.json(r.json, { status: r.status ?? 200 });
  };
  const { app, oauth } = createMcpApp({ actUrl: "http://127.0.0.1:1", publicUrl: "http://127.0.0.1:8792", token: TOKEN, originUrl: "https://accounts.test", bridgeToken: "", bridgeLabel: "test", roots, fetchFn });
  return { app, calls, oauth };
}

function rpc(app: Hono, method: string, params: unknown, token: string | null) {
  return app.request("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function rpcJson(app: Hono, method: string, params: unknown, token = TOKEN) {
  const res = await rpc(app, method, params, token);
  return res.json();
}

async function tool(app: Hono, name: string, args: unknown) {
  const json = await rpcJson(app, "tools/call", { name, arguments: args });
  const result = (json as { result: { content: { text: string }[]; isError?: boolean } }).result;
  return { ...result, parsed: JSON.parse(result.content[0]!.text) as Record<string, unknown> };
}

const THREAD = { id: "t1", project_id: "p1" };

describe("mcp transport", () => {
  test("/mcp without a bearer is 401 with resource metadata", async () => {
    const { app } = setup({});
    const res = await rpc(app, "tools/list", {}, null);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(".well-known/oauth-protected-resource");
  });
});

describe("thread boundaries", () => {
  test("refuses relative paths and workspaces outside roots", async () => {
    const { app, calls } = setup({}, ["/tmp/roots"]);
    for (const args of [{ prompt: "x", workspace: "rel/path" }, { prompt: "x", workspace: "/elsewhere" }]) {
      const r = await tool(app, "act_delegate", args);
      expect(r.isError).toBe(true);
      expect(calls).toHaveLength(0);
    }
  });

  test("no roots configured: workspace delegates are refused", async () => {
    const { app, calls } = setup({});
    const bad = await tool(app, "act_delegate", { prompt: "x", workspace: "/tmp/anywhere" });
    expect(bad.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("a leading # is escaped, never a silent memory write", async () => {
    const { app, calls } = setup({
      "POST /api/threads": { json: { thread: THREAD } },
      "POST /api/threads/t1/messages": { json: { ok: true } },
    });
    await tool(app, "act_delegate", { prompt: "## Task\nDo it.", projectId: "p1" });
    expect(calls[0]!.body).toMatchObject({ text: "\u200b## Task\nDo it." });
    await tool(app, "act_steer", { threadId: "t1", text: "# remember this" });
    expect(calls[1]!.body).toMatchObject({ text: "\u200b# remember this" });
  });

  test("rewind escapes a leading # and refuses bad seq", async () => {
    const { app, calls } = setup({
      "POST /api/threads/t1/rewind": { json: { ok: true } },
    });
    await tool(app, "act_rewind", { confirm: true, threadId: "t1", seq: 1, text: "# retry" });
    expect(calls[0]!.body).toMatchObject({ text: "\u200b# retry" });
    const json = await rpcJson(app, "tools/call", { name: "act_rewind", arguments: { confirm: true, threadId: "t1", seq: 0, text: "x" } });
    const bad = (json as { result: { isError: boolean } }).result;
    expect(bad.isError).toBe(true);
  });
});

describe("project tools", () => {
  test("create gates workspaces under roots", async () => {
    const { app, calls } = setup({}, ["/tmp/roots"]);
    for (const args of [{ workspace: "rel/path" }, { workspace: "/elsewhere" }]) {
      const r = await tool(app, "act_create_project", args);
      expect(r.isError).toBe(true);
      expect(calls).toHaveLength(0);
    }
    const noroot = setup({});
    const refused = await tool(noroot.app, "act_create_project", { workspace: "/tmp/anywhere" });
    expect(refused.isError).toBe(true);
    expect(noroot.calls).toHaveLength(0);
  });
});

test("act_check forwards the project ID without rewriting tool arguments", async () => {
  const detail = {
    thread: THREAD, todos: [], live: true, pendingQuestion: null, tasks: [], backgroundPending: 0,
    entries: [{
      id: "e1", thread_id: "t1", seq: 1, kind: "item",
      payload: { item: { type: "response", id: "r1", parts: [{ type: "call", id: "c1", name: "StrReplace", args: JSON.stringify({ path: "/w/a", old_string: "a", new_string: "b" }) }] } },
      created_at: 1,
    }],
  };
  const { app } = setup({
    "GET /api/threads/t1": { json: detail },
  });
  const c = await tool(app, "act_check", { threadId: "t1" });
  expect(c.parsed.thread).toMatchObject({ projectId: "p1" });
  const entry = (c.parsed.entries as Record<string, unknown>[])[0]!;
  expect(JSON.stringify(entry.payload)).toContain("old_string");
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
    const json = await rpcJson(app, "tools/call", { name, arguments: args });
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
  for (const url of ["https://remote.test", "http://user@localhost", "http://localhost/?next="]) {
    expect(() => new ActClient(url)).toThrow();
  }
});

test("a scoped access token cannot use a hidden tool even with confirmation", async () => {
  const { app, oauth, calls } = setup({});
  const { accessToken } = oauth.mintTokens("client", "mcp", "grant");
  oauth.grantScopes.set("grant", ["act_models"]);
  const json = await rpcJson(app, "tools/call", {
    name: "act_delete_thread", arguments: { threadId: "t1", confirm: true },
  }, accessToken);
  expect(json).toMatchObject({ result: { isError: true } });
  expect(calls).toHaveLength(0);
});

test("disconnect does not expose the abort reason", async () => {
  const request = new AbortController();
  const reading = Promise.withResolvers<void>();
  const client = new ActClient("http://127.0.0.1:1", async () => new Response(new ReadableStream({
    pull() { reading.resolve(); },
  })), request.signal);
  const pending = client.health();
  await reading.promise;
  request.abort(new Error("private diagnostic"));
  await expect(pending).rejects.toMatchObject({ status: 504, message: expect.not.stringContaining("private diagnostic") });
});
