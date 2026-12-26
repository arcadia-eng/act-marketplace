#!/usr/bin/env bun

import { createInterface } from "node:readline";
import { remoteToken } from "../src/oauth.js";
import { forwardRpc } from "../src/proxy.js";
import { resolveTarget, type ProxyTarget } from "../src/target.js";
import { readBearer } from "../src/token.js";

const env = process.env;

function runStdio(entry: string, actUrl: string): void {
  console.error(`act mcp: stdio bridge (${entry}) → ${actUrl || "local Act"}`);
  const args = [process.execPath, "--no-env-file", "--config=/dev/null", "--tsconfig-override=/dev/null", entry];
  process.execve!(process.execPath, args, {
    ...env,
    ACT_URL: actUrl,
    ACT_MCP_VIA: env.ACT_MCP_VIA?.trim() || "Claude Code",
    ACT_MCP_CLIENT_ID: env.ACT_MCP_CLIENT_ID?.trim() || "claude-code",
  });
}

function write(message: unknown) {
  if (message === null || message === undefined) return;
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function bearerFor(target: ProxyTarget, rejected?: string | null) {
  if (target.mode === "http") {
    const read = readBearer(env);
    if (read.error) console.error(`act mcp: ${read.error}`);
    if (!read.token) console.error("act mcp: local bridge is up but no bearer was found. Set ACT_MCP_TOKEN. Nothing secret was printed.");
    return read.token;
  }
  try {
    return await remoteToken(env, target.mcpUrl, rejected);
  } catch {
    console.error("act mcp: could not refresh the remote sign-in. Run /act:login.");
    return null;
  }
}

async function proxy(target: ProxyTarget) {
  console.error(`act mcp: ${target.mode} → ${target.mcpUrl}`);
  let token = await bearerFor(target);
  let sessionId: string | null = null;
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let message: unknown;
    try { message = JSON.parse(trimmed); } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      continue;
    }
    let result = await forwardRpc(message, { mcpUrl: target.mcpUrl, token, sessionId });
    if (result.status === 401 && target.mode === "remote") {
      token = await bearerFor(target, token);
      if (token) result = await forwardRpc(message, { mcpUrl: target.mcpUrl, token, sessionId });
    }
    sessionId = result.sessionId;
    const isRequest = !!message && typeof message === "object" && "id" in message;
    if (isRequest) write(result.response);
  }
}

const resolved = await resolveTarget(env, [env.ACT_ROOT ?? "", env.CLAUDE_PLUGIN_ROOT ?? "", import.meta.dir, process.cwd()]);
if (resolved.mode === "missing") {
  console.error(`act mcp: ${resolved.reason}`);
  process.exit(1);
}
if (resolved.mode === "stdio") runStdio(resolved.bridge, resolved.actUrl);
else await proxy(resolved);
