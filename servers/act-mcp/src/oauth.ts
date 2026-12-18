import { checkedOrigin, readJson } from "./http.js";
import { bodyLimit } from "hono/body-limit";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Hono } from "hono";
import { BRANDING, FAVICON_PNG_PATH } from "./branding.js";

const b64u = (b: Buffer) =>
  b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const rand = (n = 32) => b64u(randomBytes(n));
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const CODE_TTL_MS = 10 * 60 * 1000;
export const ACCESS_TOKEN_TTL_SEC = 300;
const TOKEN_TTL_MS = ACCESS_TOKEN_TTL_SEC * 1000;
export const REFRESH_TTL_MS = 30 * 24 * 3600 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;

export function secretsEqual(a: string, b: string): boolean {
  const da = createHash("sha256").update(a, "utf8").digest();
  const db = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(da, db);
}

interface Client { id: string; redirectUris: string[]; name: string }
interface Code { clientId: string; redirectUri: string; challenge: string; scope: string; exp: number; grantId: string }
interface Token { exp: number; grantId: string }
interface PendingConsent { clientId: string; redirectUri: string; scope: string; state: string; challenge: string; exp: number }

const CLIENT_ID_RE = /^c_[A-Za-z0-9_-]{16}$/;

export interface OAuthStoreOptions {
  clientsFile?: string;
}

function persistedClient(rec: unknown): Client | null {
  if (!rec || typeof rec !== "object") return null;
  const r = rec as Record<string, unknown>;
  if (typeof r.client_id !== "string" || !CLIENT_ID_RE.test(r.client_id)) return null;
  const uris = r.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || !uris.every(validRedirectUri)) return null;
  if (typeof r.client_name !== "string" || r.client_name.length > 120) return null;
  return { id: r.client_id, redirectUris: uris as string[], name: r.client_name };
}

function writeClientsFile(file: string, clients: Client[]): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const body = JSON.stringify({
    version: 1,
    clients: clients.map(c => ({ client_id: c.id, redirect_uris: c.redirectUris, client_name: c.name })),
  }, null, 2) + "\n";
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeFileSync(fd, body);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, file);
  } catch (e) {
    if (fd !== undefined) try { closeSync(fd); } catch {}
    rmSync(tmp, { force: true });
    throw e;
  }
}

export class OAuthStore {
  readonly grantScopes = new Map<string, string[] | null>();
  clients = new Map<string, Client>();
  codes = new Map<string, Code>();
  access = new Map<string, Token>();
  refresh = new Map<string, { clientId: string; scope: string; exp: number; grantId: string }>();
  pending = new Map<string, PendingConsent>();
  registrationError: string | null = null;
  readonly #clientsFile?: string;

  constructor(opts?: OAuthStoreOptions) {
    this.#clientsFile = opts?.clientsFile;
    if (this.#clientsFile) this.#loadClients(this.#clientsFile);
  }

  #loadClients(file: string): void {
    const fail = (why: string) => {
      this.registrationError = `${file}: ${why}`;
      console.error("[mcp] Client registry unavailable. Registration refused.");
    };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      return fail("unreadable or malformed");
    }
    const env = parsed as { version?: unknown; clients?: unknown };
    if (!env || typeof env !== "object" || env.version !== 1 || !Array.isArray(env.clients))
      return fail("not a version-1 client registry");
    const loaded = new Map<string, Client>();
    for (const rec of env.clients) {
      const c = persistedClient(rec);
      if (!c) return fail("a client record failed validation");
      if (loaded.has(c.id)) return fail(`duplicate client_id ${c.id}`);
      loaded.set(c.id, c);
    }
    for (const [id, c] of loaded) this.clients.set(id, c);
  }

  register(redirectUris: string[], name = ""): Client {
    if (this.registrationError)
      throw new Error(`durable client store unusable: ${this.registrationError}`);
    const c = { id: `c_${rand(12)}`, redirectUris, name };
    if (this.#clientsFile) {
      try {
        writeClientsFile(this.#clientsFile, [...this.clients.values(), c]);
      } catch (e) {
        throw new Error(`could not persist client registration to ${this.#clientsFile}: ${e instanceof Error ? e.message : e}`);
      }
    }
    this.clients.set(c.id, c);
    return c;
  }

  savePending(id: string, p: PendingConsent): void {
    const t = Date.now();
    for (const [k, v] of this.pending)
      if (v.exp <= t) this.pending.delete(k);
    this.pending.set(id, p);
  }

  peekPending(id: string): PendingConsent | null {
    const p = this.pending.get(id);
    if (!p) return null;
    if (p.exp <= Date.now()) { this.pending.delete(id); return null; }
    return p;
  }

  dropPending(id: string): void {
    this.pending.delete(id);
  }

  mintCode(clientId: string, redirectUri: string, challenge: string, scope: string, grantId: string): string {
    const code = `code_${rand(24)}`;
    this.codes.set(code, { clientId, redirectUri, challenge, scope, exp: Date.now() + CODE_TTL_MS, grantId });
    return code;
  }

  redeemCode(code: string, clientId: string, redirectUri: string, verifier: string): Code | null {
    const c = this.codes.get(code);
    if (!c || c.exp < Date.now()) { this.codes.delete(code); return null; }
    if (c.clientId !== clientId || c.redirectUri !== redirectUri) return null;
    if (b64u(createHash("sha256").update(verifier).digest()) !== c.challenge) return null;
    this.codes.delete(code);
    return c;
  }

  mintTokens(clientId: string, scope: string, grantId: string): { accessToken: string; refreshToken: string; expiresIn: number } {
    const accessToken = `at_${rand(24)}`;
    const refreshToken = `rt_${rand(24)}`;
    this.access.set(accessToken, { exp: Date.now() + TOKEN_TTL_MS, grantId });
    this.refresh.set(refreshToken, { clientId, scope, exp: Date.now() + REFRESH_TTL_MS, grantId });
    return { accessToken, refreshToken, expiresIn: TOKEN_TTL_MS / 1000 };
  }

  peekRefresh(refreshToken: string, clientId: string): { clientId: string; scope: string; grantId: string } | null {
    const r = this.refresh.get(refreshToken);
    if (!r) return null;
    if (r.exp < Date.now()) { this.refresh.delete(refreshToken); return null; }
    if (!clientId || r.clientId !== clientId) return null;
    return r;
  }

  rotateRefresh(refreshToken: string, clientId: string): { accessToken: string; refreshToken: string; expiresIn: number } | null {
    const r = this.refresh.get(refreshToken);
    this.refresh.delete(refreshToken);
    if (!r || r.exp < Date.now()) return null;
    if (!clientId || r.clientId !== clientId) return null;
    return this.mintTokens(clientId, r.scope, r.grantId);
  }

  dropRefresh(refreshToken: string): void {
    this.refresh.delete(refreshToken);
  }

  validAccess(token: string): boolean {
    const t = this.access.get(token);
    if (!t) return false;
    if (t.exp < Date.now()) { this.access.delete(token); return false; }
    return true;
  }
}

export interface OAuthConfig {
  publicUrl: string;
  token: string;
  originUrl: string;
  bridgeToken: string;
  bridgeLabel: string;
  store?: OAuthStore;
  clientsFile?: string;
  originFetch?: (path: string, init?: RequestInit) => Promise<Response>;
}

const errorPage = (title: string, detail: string) => `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Act MCP: ${esc(title)}</title>
<link rel="icon" type="image/png" href="${FAVICON_PNG_PATH}">
<style>body{font-family:system-ui,sans-serif;max-width:26rem;margin:4rem auto;padding:0 1rem;color:#eee;background:#111}
a{color:#9ecbff}</style></head>
<body><h1>${esc(title)}</h1><p>${esc(detail)}</p>
<p>Start the connection again from the connector: it opens a fresh link each time.</p></body></html>`;

const redirectError = (uri: string, error: string, state: string | null) => {
  try {
    const u = new URL(uri);
    u.searchParams.set("error", error);
    if (state) u.searchParams.set("state", state);
    return Response.redirect(u.toString(), 302);
  } catch {
    return new Response("invalid redirect_uri", { status: 400 });
  }
};

export function validRedirectUri(v: unknown): v is string {
  if (typeof v !== "string") return false;
  try {
    const u = new URL(v);
    if (u.username || u.password || v.includes("#")) return false;
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
};

export function bearerToken(req: Request): string | null {
  const h = req.headers.get("authorization");
  return h?.startsWith("Bearer ") ? h.slice(7).trim() || null : null;
}

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id);
}

function grantScope(scope: unknown): string[] | null | undefined {
  if (scope === null) return null;
  if (Array.isArray(scope) && scope.length <= 64 && scope.every(t => typeof t === "string")) return scope;
  return undefined;
}

export function installOAuth(app: Hono, cfg: OAuthConfig): OAuthStore {
  const store = cfg.store ?? new OAuthStore({ clientsFile: cfg.clientsFile });
  const base = checkedOrigin(cfg.publicUrl);
  const origin = checkedOrigin(cfg.originUrl);
  const bridgeHeaders = {
    "content-type": "application/json",
    authorization: `Bearer ${cfg.bridgeToken}`,
  };

  const callOrigin = async (path: string, body: object, cancellation: AbortSignal) => {
    const signal = AbortSignal.any([cancellation, AbortSignal.timeout(15_000)]);
    const init = {
      method: "POST", headers: bridgeHeaders, body: JSON.stringify(body),
      redirect: "manual" as const, signal, verbose: false,
    };
    try {
      signal.throwIfAborted();
      const res = await (cfg.originFetch ? cfg.originFetch(path, init) : fetch(origin + path, init));
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        return { status: res.status, data: null };
      }
      const data = await readJson(res, 64 * 1024, signal) as {
        request?: unknown; live?: unknown; grant?: { id?: unknown; toolScope?: unknown };
      };
      return { status: res.status, data };
    } catch {
      return { status: 503, data: null };
    }
  };

  const metadata = {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["mcp"],
    service_documentation: BRANDING.websiteUrl,
    logo_uri: `${base}${FAVICON_PNG_PATH}`,
  };
  const resourceMeta = {
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: ["mcp"],
    bearer_methods_supported: ["header"],
  };

  app.get("/.well-known/oauth-authorization-server", c => c.json(metadata));
  app.get("/.well-known/oauth-protected-resource", c => c.json(resourceMeta));
  app.get("/.well-known/oauth-protected-resource/mcp", c => c.json(resourceMeta));

  app.post("/register", bodyLimit({ maxSize: 64 * 1024 }), async c => {
    const body = await c.req.json().catch(() => ({}));
    const uris = Array.isArray(body?.redirect_uris) && body.redirect_uris.every(validRedirectUri) ? body.redirect_uris : [];
    if (!uris.length) return c.json({ error: "invalid_redirect_uri" }, 400);
    const name = typeof body.client_name === "string" ? body.client_name.trim().slice(0, 120) : "";
    if (store.registrationError)
      return c.json({ error: "temporarily_unavailable", error_description: "client registration is unavailable until the bridge's client store is repaired" }, 503);
    let client: Client;
    try {
      client = store.register(uris, name);
    } catch {
      console.error("[mcp] Could not persist registration");
      return c.json({ error: "server_error", error_description: "client registration could not be persisted" }, 500);
    }
    return c.json({
      client_id: client.id,
      redirect_uris: client.redirectUris,
      ...(name ? { client_name: name } : {}),
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "mcp",
    }, 201);
  });

  const authorizeParams = (url: URL) => ({
    responseType: url.searchParams.get("response_type"),
    clientId: url.searchParams.get("client_id") ?? "",
    redirectUri: url.searchParams.get("redirect_uri") ?? "",
    scope: url.searchParams.get("scope") ?? "mcp",
    state: url.searchParams.get("state"),
    challenge: url.searchParams.get("code_challenge") ?? "",
    method: url.searchParams.get("code_challenge_method") ?? "plain",
  });

  app.get("/authorize", async c => {
    const p = authorizeParams(new URL(c.req.url));
    const client = store.clients.get(p.clientId);
    if (p.responseType !== "code" || !client || !client.redirectUris.includes(p.redirectUri))
      return c.text("unknown client, redirect_uri or response_type", 400);
    if (!p.challenge || p.method !== "S256")
      return redirectError(p.redirectUri, "invalid_request", p.state);
    if (p.scope !== "mcp")
      return redirectError(p.redirectUri, "invalid_scope", p.state);
    if (!cfg.bridgeToken || !origin)
      return c.html(errorPage("Account sign-in is not configured",
        "This bridge has no origin to consent against (ACT_MCP_BRIDGE_TOKEN / ACT_MCP_ORIGIN_URL)."), 503);
    const { data } = await callOrigin("/api/auth/mcp/requests", {
      bridgeLabel: cfg.bridgeLabel, clientName: client.name,
      redirectUri: p.redirectUri, callbackUrl: `${base}/consent/callback`, scope: "mcp",
    }, c.req.raw.signal);
    const requestId = data?.request;
    if (!validId(requestId))
      return c.html(errorPage("The account server didn't answer",
        "Act could not reach the account server to start sign-in. Check the connection and retry."), 502);
    store.savePending(requestId, {
      clientId: p.clientId, redirectUri: p.redirectUri, scope: p.scope,
      state: p.state ?? "", challenge: p.challenge, exp: Date.now() + PENDING_TTL_MS,
    });
    return c.redirect(`${origin}/api/auth/mcp/requests/${requestId}`, 302);
  });

  app.get("/consent/callback", async c => {
    const query = new URL(c.req.url).searchParams;
    const requestId = query.get("request") ?? "";
    const pending = store.peekPending(requestId);
    if (!pending)
      return c.html(errorPage("This connection link is unknown or expired",
        "It may have been used already, or timed out after ten minutes."), 410);
    const finishError = (error: string) => {
      store.dropPending(requestId);
      return redirectError(pending.redirectUri, error, pending.state || null);
    };
    const denied = query.get("error");
    if (denied) return finishError("access_denied");
    const grant = query.get("grant") ?? "";
    if (!grant)
      return c.html(errorPage("This connection link is incomplete",
        "It carries neither an approval nor a denial."), 400);
    const { data } = await callOrigin(`/api/auth/mcp/requests/${requestId}/redeem`, { grant }, c.req.raw.signal);
    const grantId = data?.grant?.id;
    const tools = grantScope(data?.grant?.toolScope);
    if (!validId(grantId) || tools === undefined)
      return c.html(errorPage("The approval didn't complete",
        "Act could not confirm the approval with the account server. Refresh to retry."), 502);
    store.dropPending(requestId);
    store.grantScopes.set(grantId, tools);
    const code = store.mintCode(pending.clientId, pending.redirectUri, pending.challenge, pending.scope, grantId);
    const u = new URL(pending.redirectUri);
    u.searchParams.set("code", code);
    if (pending.state) u.searchParams.set("state", pending.state);
    return Response.redirect(u.toString(), 302);
  });

  app.post("/token", bodyLimit({ maxSize: 64 * 1024 }), async c => {
    const form = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>;
    const get = (k: string) => typeof form[k] === "string" ? form[k] as string : "";
    const grant = get("grant_type");
    if (grant === "authorization_code") {
      const redeemed = store.redeemCode(get("code"), get("client_id"), get("redirect_uri"), get("code_verifier"));
      if (!redeemed) return c.json({ error: "invalid_grant" }, 400);
      const t = store.mintTokens(get("client_id"), redeemed.scope, redeemed.grantId);
      return c.json({
        access_token: t.accessToken, token_type: "Bearer", expires_in: t.expiresIn,
        refresh_token: t.refreshToken, scope: redeemed.scope,
      });
    }
    if (grant === "refresh_token") {
      const live = store.peekRefresh(get("refresh_token"), get("client_id"));
      if (!live) return c.json({ error: "invalid_grant" }, 400);
      const { status, data } = await callOrigin(`/api/auth/mcp/grants/${live.grantId}/check`, {}, c.req.raw.signal);
      if (status === 404 || status === 410) {
        store.dropRefresh(get("refresh_token"));
        return c.json({ error: "invalid_grant" }, 400);
      }
      const tools = grantScope(data?.grant?.toolScope);
      if (data?.live !== true || data.grant?.id !== live.grantId || tools === undefined)
        return c.json({ error: "temporarily_unavailable" }, 503);
      const t = store.rotateRefresh(get("refresh_token"), get("client_id"));
      if (!t) return c.json({ error: "invalid_grant" }, 400);
      store.grantScopes.set(live.grantId, tools);
      return c.json({
        access_token: t.accessToken, token_type: "Bearer", expires_in: t.expiresIn,
        refresh_token: t.refreshToken, scope: live.scope,
      });
    }
    return c.json({ error: "unsupported_grant_type" }, 400);
  });

  return store;
}

export function authorized(req: Request, store: OAuthStore, token: string): boolean {
  const t = bearerToken(req);
  return !!t && (secretsEqual(t, token) || store.validAccess(t));
}
