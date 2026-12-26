import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function readBearer(env: Record<string, string | undefined>) {
  const token = env.ACT_MCP_TOKEN?.trim();
  if (token) return { token, error: null };
  const path = env.ACT_MCP_TOKEN_FILE?.trim() || join(env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"), "act", "mcp-token");
  try {
    return { token: readFileSync(path, "utf8").trim() || null, error: null };
  } catch (e) {
    const code = e && typeof e === "object" && "code" in e ? String(e.code) : "";
    if (code === "ENOENT") return { token: null, error: null };
    return { token: null, error: `could not read the bridge token file (${code || "error"})` };
  }
}
