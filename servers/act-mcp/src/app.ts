import { checkedOrigin } from "./http.js";
import { Hono } from "hono";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ActClient, type FetchFn } from "./client.js";
import { buildMcpServer, type ToolOptions } from "./tools.js";
import { authorized, bearerToken, installOAuth, OAuthStore, secretsEqual } from "./oauth.js";
import {
  APPLE_TOUCH_ICON_PATH, FAVICON_ICO_PATH, FAVICON_PNG_PATH,
  faviconIco, iconPng, landingPage,
} from "./branding.js";

export interface McpAppConfig {
  actUrl: string;
  publicUrl: string;
  token: string;
  originUrl: string;
  bridgeToken: string;
  bridgeLabel: string;
  roots: string[];
  clientsFile?: string;
  fetchFn?: FetchFn;
  originFetch?: (path: string, init?: RequestInit) => Promise<Response>;
  buildServer?: (client: ActClient, opts: ToolOptions) => McpServer;
}

export function createMcpApp(cfg: McpAppConfig): { app: Hono; oauth: OAuthStore } {
  const app = new Hono();
  const actUrl = checkedOrigin(cfg.actUrl, true);
  const oauth = installOAuth(app, {
    publicUrl: cfg.publicUrl, token: cfg.token,
    originUrl: cfg.originUrl, bridgeToken: cfg.bridgeToken, bridgeLabel: cfg.bridgeLabel,
    clientsFile: cfg.clientsFile,
    originFetch: cfg.originFetch,
  });
  const build = cfg.buildServer ?? buildMcpServer;

  app.get("/health", c => c.json({ ok: true, service: "act-mcp" }));
  app.all("/mcp/", c => c.redirect("/mcp", 307));

  const iconCache = { "cache-control": "public, max-age=86400" };
  app.get(FAVICON_PNG_PATH, () => new Response(iconPng(), { headers: { "content-type": "image/png", ...iconCache } }));
  app.get(APPLE_TOUCH_ICON_PATH, () => new Response(iconPng(), { headers: { "content-type": "image/png", ...iconCache } }));
  app.get(FAVICON_ICO_PATH, () => new Response(faviconIco(), { headers: { "content-type": "image/x-icon", ...iconCache } }));
  app.get("/", c => c.html(landingPage(cfg.publicUrl)));

  app.all("/mcp", async c => {
    if (!authorized(c.req.raw, oauth, cfg.token)) {
      return c.json({ error: "missing or invalid bearer token" }, 401, {
        "WWW-Authenticate": `Bearer resource_metadata="${cfg.publicUrl.replace(/\/$/, "")}/.well-known/oauth-protected-resource"`,
      });
    }
    const bearer = bearerToken(c.req.raw) ?? "";
    const raw = bearer !== "" && secretsEqual(bearer, cfg.token);
    const grantId = raw ? null : oauth.access.get(bearer)?.grantId ?? null;
    const scope = raw ? null : grantId && oauth.grantScopes.has(grantId) ? oauth.grantScopes.get(grantId)! : [];
    const client = new ActClient(actUrl, cfg.fetchFn, c.req.raw.signal);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = build(client, { roots: cfg.roots, publicUrl: cfg.publicUrl, allowedTools: scope });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      await transport.close().catch(() => {});
      await server.close().catch(() => {});
    }
  });

  return { app, oauth };
}
