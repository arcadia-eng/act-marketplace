import { randomBytes, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writePrivateFile } from "./private-file.js";

interface StoredOAuth {
  mcpUrl: string;
  tokenEndpoint: string;
  clientId: string;
  redirectUri: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
}

export function oauthPath(env: Record<string, string | undefined>): string {
  if (env.ACT_MCP_OAUTH_FILE?.trim()) return env.ACT_MCP_OAUTH_FILE.trim();
  if (env.CLAUDE_PLUGIN_DATA?.trim()) return join(env.CLAUDE_PLUGIN_DATA.trim(), "oauth.json");
  const base = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(base, "act", "claude-plugin-oauth.json");
}

function loadOAuth(text: string): StoredOAuth | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.mcpUrl !== "string" || typeof o.tokenEndpoint !== "string" || typeof o.clientId !== "string") return null;
  if (typeof o.redirectUri !== "string") return null;
  return {
    mcpUrl: o.mcpUrl,
    tokenEndpoint: o.tokenEndpoint,
    clientId: o.clientId,
    redirectUri: o.redirectUri,
    ...(typeof o.accessToken === "string" ? { accessToken: o.accessToken } : {}),
    ...(typeof o.refreshToken === "string" ? { refreshToken: o.refreshToken } : {}),
    ...(typeof o.expiresAt === "number" ? { expiresAt: o.expiresAt } : {}),
  };
}

function readOAuthFile(path: string): StoredOAuth | null {
  try { return loadOAuth(readFileSync(path, "utf8")); } catch { return null; }
}

function oauthPaths(env: Record<string, string | undefined>): string[] {
  const first = oauthPath(env);
  if (env.ACT_MCP_OAUTH_FILE?.trim()) return [first];
  const shared = oauthPath({ ...env, CLAUDE_PLUGIN_DATA: undefined });
  return first === shared ? [first] : [first, shared];
}

export async function remoteToken(env: NodeJS.ProcessEnv, mcpUrl: string, rejected?: string | null): Promise<string | null> {
  for (const path of oauthPaths(env)) {
    const stored = readOAuthFile(path);
    if (!stored || stored.mcpUrl !== mcpUrl) continue;
    if (stored.accessToken && stored.accessToken !== rejected && accessUsable(stored)) return stored.accessToken;
    if (!stored.refreshToken) return null;
    const next = await requestToken(stored, {
      grant_type: "refresh_token",
      refresh_token: stored.refreshToken,
      client_id: stored.clientId,
    });
    try {
      writeOAuthFile(path, next);
    } catch {
      console.error("act mcp: could not save the refreshed sign-in. Run /act:login before the next session.");
    }
    return next.accessToken;
  }
  return null;
}

export function writeOAuthFile(path: string, stored: StoredOAuth): void {
  writePrivateFile(path, JSON.stringify(stored));
}

export function pkcePair(verifier = randomBytes(32).toString("base64url")): { verifier: string; challenge: string } {
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function accessUsable(stored: StoredOAuth): boolean {
  return stored.expiresAt === undefined || stored.expiresAt - Date.now() > 30_000;
}

interface TokenJson {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
}

async function requestToken(stored: StoredOAuth, fields: Record<string, string>) {
  const res = await fetch(stored.tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(fields),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const json = await res.json().catch(() => null) as TokenJson | null;
  if (!res.ok || typeof json?.access_token !== "string" || !json.access_token) {
    throw new Error("Token request failed (HTTP " + res.status + ").");
  }
  const { expiresAt, ...client } = stored;
  return {
    ...client,
    accessToken: json.access_token,
    ...(typeof json.refresh_token === "string" ? { refreshToken: json.refresh_token } : {}),
    ...(typeof json.expires_in === "number" ? { expiresAt: Date.now() + json.expires_in * 1000 } : {}),
  };
}

export function exchangeCode(
  stored: Pick<StoredOAuth, "tokenEndpoint" | "clientId" | "redirectUri" | "mcpUrl">,
  code: string,
  verifier: string,
): Promise<StoredOAuth> {
  return requestToken(stored, {
    grant_type: "authorization_code",
    code,
    client_id: stored.clientId,
    redirect_uri: stored.redirectUri,
    code_verifier: verifier,
  });
}
