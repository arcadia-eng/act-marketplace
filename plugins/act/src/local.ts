import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LaneSnap } from "./format.js";

export const CLIENT_HEADER = "x-act-client";
export const SESSION_HEADER = "x-act-session";
export const HOLD_HEADER = "act-hold";

export function machineBase(base: string, ref: string): string {
  return `${base.replace(/\/$/, "")}/api/network/machines/${encodeURIComponent(ref)}`;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** The running app's home: ACT_HOME, else ~/.act. */
function appHome(env: Record<string, string | undefined>): string {
  return env.ACT_HOME?.trim() || join(homedir(), ".act");
}

/**
 * The local session this machine's Act home holds (appHome), for a loopback base only: the app's server answers no
 * /api request without it. Empty before the app has ever run. An app from before it kept the old file, which every
 * start of a newer one deletes: while it is there, it is the running app's.
 */
export function sessionHeaders(base: string, env: Record<string, string | undefined> = process.env): Record<string, string> {
  let host: string;
  try { host = new URL(base).hostname; } catch { return {}; }
  if (!LOOPBACK.has(host)) return {};
  try {
    const old = join(appHome(env), "app-session.key");
    const secret = readFileSync(existsSync(old) ? old : join(appHome(env), "local-session.key"), "utf8").trim();
    return secret ? { [SESSION_HEADER]: secret } : {};
  } catch { return {}; }
}

export async function localGet(base: string, path: string, ms: number, fetchFn: typeof fetch = fetch): Promise<unknown | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetchFn(`${base.replace(/\/$/, "")}${path}`, {
      headers: { [CLIENT_HEADER]: "mcp", accept: "application/json", ...sessionHeaders(base) },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function readLocalLanes(base: string, ms: number): Promise<LaneSnap[] | null> {
  const body = await localGet(base, "/api/lanes?limit=30", ms);
  if (!body) return null;
  const lanes = (body as { lanes?: unknown }).lanes;
  return Array.isArray(lanes) ? lanes : [];
}

export async function probeApp(base: string, ms = 400, fetchFn?: typeof fetch): Promise<boolean> {
  const body = await localGet(base, "/api/health", ms, fetchFn);
  return !!body && typeof body === "object";
}

export async function probeBridge(origin: string, ms = 400, fetchFn: typeof fetch = fetch): Promise<boolean> {
  const body = await localGet(origin, "/health", ms, fetchFn);
  return !!body && typeof body === "object" && (body as { service?: string }).service === "act-mcp";
}
