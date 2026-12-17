export const LOCAL_APP_URL = "http://127.0.0.1:8789";
export const LOCAL_BRIDGE_ORIGIN = "http://127.0.0.1:8792";
const LOCAL_BRIDGE_MCP = `${LOCAL_BRIDGE_ORIGIN}/mcp`;
export const REMOTE_MCP_URL = "https://act.arcadia.is/mcp";

interface Probe {
  appUp: boolean;
  bridgeUp: boolean;
}

export type Target =
  | { mode: "stdio"; actUrl: string }
  | { mode: "http"; mcpUrl: string; actUrl: string }
  | { mode: "remote"; mcpUrl: string };

type Resolved =
  | Target
  | { mode: "missing"; actUrl: string; reason: string };

function clean(value: string | undefined): string {
  return value?.trim().replace(/\/$/, "") ?? "";
}

export function chooseTarget(env: Record<string, string | undefined>, probe: Probe | null): Target {
  const explicit = clean(env.ACT_URL);
  if (explicit) return { mode: "stdio", actUrl: explicit };
  if (env.ACT_MCP_REMOTE === "1") {
    return { mode: "remote", mcpUrl: clean(env.ACT_MCP_REMOTE_URL) || REMOTE_MCP_URL };
  }
  if (!probe || probe.appUp) return { mode: "stdio", actUrl: LOCAL_APP_URL };
  if (probe.bridgeUp) return { mode: "http", mcpUrl: LOCAL_BRIDGE_MCP, actUrl: LOCAL_APP_URL };
  return { mode: "remote", mcpUrl: clean(env.ACT_MCP_REMOTE_URL) || REMOTE_MCP_URL };
}

export function resolveTarget(target: Target, opts: { stdioEntry: string | null; bridgeUp: boolean }): Resolved {
  if (target.mode !== "stdio" || opts.stdioEntry) return target;
  if (opts.bridgeUp) return { mode: "http", mcpUrl: LOCAL_BRIDGE_MCP, actUrl: target.actUrl };
  return {
    mode: "missing",
    actUrl: target.actUrl,
    reason: `Act is at ${target.actUrl}, but this plugin cannot find src/mcp/stdio.ts and nothing is listening on ${LOCAL_BRIDGE_ORIGIN}. Set ACT_ROOT to an Act checkout, or start the bridge.`,
  };
}
