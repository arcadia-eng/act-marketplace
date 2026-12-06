import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LaneSnap } from "./format.js";

export const CLIENT_HEADER = "x-act-client";
export const SESSION_HEADER = "x-act-session";
export const SESSION_PROOF_HEADER = "x-act-session-proof";
export const SESSION_ANSWER_HEADER = "x-act-session-answer";
export const HOLD_HEADER = "act-hold";

export function machineBase(base: string, ref: string): string {
  return `${base.replace(/\/$/, "")}/api/network/machines/${encodeURIComponent(ref)}`;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

function appHome(env: Record<string, string | undefined>): string {
  return env.ACT_HOME?.trim() || join(homedir(), ".act");
}

function readLocalSecret(base: string, env: Record<string, string | undefined> = process.env): string | null {
  let host: string;
  try { host = new URL(base).hostname; } catch { return null; }
  if (!LOOPBACK.has(host)) return null;
  try {
    const old = join(appHome(env), "app-session.key");
    const secret = readFileSync(existsSync(old) ? old : join(appHome(env), "local-session.key"), "utf8").trim();
    return secret || null;
  } catch { return null; }
}

const sha256hex = (s: string) => createHash("sha256").update(s).digest("hex");
const bodySha256 = (body: Uint8Array) => createHash("sha256").update(body).digest("base64url");
const macOf = (digest: string, text: string) => createHmac("sha256", Buffer.from(digest, "hex")).update(text).digest("base64url");
const sameMac = (got: string | null, want: string): boolean => {
  if (typeof got !== "string") return false;
  const a = Buffer.from(got), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
};

function makeSessionProof(secret: string, url: URL, method: string, body: Uint8Array): { header: string; digest: string; nonce: string } {
  const digest = sha256hex(secret);
  const at = Date.now();
  const nonce = randomBytes(16).toString("base64url");
  const text = `act-session/1\n${url.host.toLowerCase()}\n${method.toUpperCase()}\n${url.pathname + url.search}\n${at}\n${nonce}\n${bodySha256(body)}`;
  return { header: `${at}.${nonce}.${macOf(digest, text)}`, digest, nonce };
}

export function sessionHeaders(
  base: string,
  env: Record<string, string | undefined> = process.env,
  opts: { method?: string; path?: string; body?: Uint8Array } = {},
): Record<string, string> {
  const secret = readLocalSecret(base, env);
  if (!secret) return {};
  const url = new URL(opts.path ? `${base.replace(/\/$/, "")}${opts.path}` : base);
  const proof = makeSessionProof(secret, url, opts.method ?? "GET", opts.body ?? new Uint8Array(0));
  return { [SESSION_PROOF_HEADER]: proof.header };
}

export async function localFetch(
  input: string | URL,
  init: RequestInit = {},
  opts: { env?: Record<string, string | undefined>; fetchFn?: typeof fetch } = {},
): Promise<Response> {
  const fetchFn = opts.fetchFn ?? fetch;
  const url = input instanceof URL ? input : new URL(input);
  const headers = new Headers(init.headers);
  headers.delete(SESSION_HEADER);
  headers.delete(SESSION_PROOF_HEADER);
  const secret = readLocalSecret(url.origin, opts.env ?? process.env);
  if (!secret) return fetchFn(url.href, { ...init, headers });
  const method = init.method ?? "GET";
  const body = typeof init.body === "string" ? Buffer.from(init.body, "utf8") : init.body instanceof Uint8Array ? init.body : new Uint8Array(0);
  const proof = makeSessionProof(secret, url, method, body);
  headers.set(SESSION_PROOF_HEADER, proof.header);
  const res = await fetchFn(url.href, { ...init, headers });
  const isStream = res.status === 200 && (res.headers.get("content-type") ?? "").toLowerCase().startsWith("text/event-stream");
  if (isStream) {
    const want = macOf(proof.digest, `act-session-answer/1\n${proof.nonce}\n${res.status}\nstream`);
    if (!sameMac(res.headers.get(SESSION_ANSWER_HEADER), want)) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`the listener on ${url.origin} did not prove it is this machine's Act`);
    }
    return res;
  }
  const bytes = res.body ? new Uint8Array(await res.arrayBuffer()) : new Uint8Array(0);
  const want = macOf(proof.digest, `act-session-answer/1\n${proof.nonce}\n${res.status}\n${bodySha256(bytes)}`);
  if (!sameMac(res.headers.get(SESSION_ANSWER_HEADER), want)) {
    throw new Error(`the listener on ${url.origin} did not prove it is this machine's Act`);
  }
  return new Response(bytes.byteLength === 0 && NULL_BODY_STATUS.has(res.status) ? null : bytes, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

export async function localGet(base: string, path: string, ms: number, fetchFn: typeof fetch = fetch): Promise<unknown | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await localFetch(`${base.replace(/\/$/, "")}${path}`, {
      headers: { [CLIENT_HEADER]: "mcp", accept: "application/json" },
      signal: ctrl.signal,
    }, { fetchFn });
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
