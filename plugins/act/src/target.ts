import { findBridge } from "./bridge-path.js";
import { localBase, MissingCheckout, probeBridge } from "./local.js";

const LOCAL_BRIDGE_ORIGIN = "http://127.0.0.1:8792";
export function remoteMcpUrl(env: NodeJS.ProcessEnv) {
  return env.ACT_MCP_REMOTE_URL?.trim().replace(/\/$/, "") || "https://act.arcadia.is/mcp";
}

export interface ProxyTarget { mode: "http" | "remote"; mcpUrl: string }
type Target = ProxyTarget | { mode: "stdio"; bridge: string; actUrl: string } | { mode: "missing"; reason: string };

export async function resolveTarget(env: NodeJS.ProcessEnv, starts: string[]): Promise<Target> {
  const remote: ProxyTarget = { mode: "remote", mcpUrl: remoteMcpUrl(env) };
  if (env.ACT_MCP_REMOTE === "1") return remote;
  const actUrl = localBase(env.ACT_URL ?? "");
  const bridge = findBridge(starts);
  if (bridge) return { mode: "stdio", bridge, actUrl };
  if (actUrl) return { mode: "missing", reason: new MissingCheckout().message };
  if (await probeBridge(LOCAL_BRIDGE_ORIGIN)) return { mode: "http", mcpUrl: `${LOCAL_BRIDGE_ORIGIN}/mcp` };
  return remote;
}
