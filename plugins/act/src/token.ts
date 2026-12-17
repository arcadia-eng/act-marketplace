import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function defaultTokenFile(env: Record<string, string | undefined>, home = homedir()): string {
  if (env.ACT_MCP_TOKEN_FILE?.trim()) return env.ACT_MCP_TOKEN_FILE.trim();
  const base = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return join(base, "act", "mcp-token");
}

export interface Bearer {
  token: string | null;
  error: string | null;
}

export function readBearer(
  env: Record<string, string | undefined>,
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
  home?: string,
): Bearer {
  const fromEnv = env.ACT_MCP_TOKEN?.trim();
  if (fromEnv) return { token: fromEnv, error: null };
  const path = defaultTokenFile(env, home);
  let text: string;
  try {
    text = read(path);
  } catch (e) {
    const code = e && typeof e === "object" && "code" in e ? String(e.code) : "";
    if (code === "ENOENT") return { token: null, error: null };
    return { token: null, error: `could not read the bridge token file (${code || "error"})` };
  }
  const token = text.trim();
  if (!token) return { token: null, error: null };
  return { token, error: null };
}
