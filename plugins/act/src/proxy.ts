interface ForwardInput {
  mcpUrl: string;
  token: string | null;
  sessionId: string | null;
}

interface ForwardResult {
  response: unknown | null;
  sessionId: string | null;
  status: number;
}

function rpcError(id: unknown, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code: -32000, message } };
}

function parseMcpBody(contentType: string, text: string): unknown | null {
  const body = text.trim();
  if (!body) return null;
  if (contentType.includes("text/event-stream")) {
    const data = body.split("\n")
      .filter(l => l.startsWith("data:"))
      .map(l => l.slice(5).trim())
      .filter(l => l.length > 0 && l !== "[DONE]");
    const last = data.at(-1);
    if (!last) return null;
    return JSON.parse(last) as unknown;
  }
  return JSON.parse(body) as unknown;
}

function signInMessage(remote: boolean): string {
  return remote
    ? "Act's hosted MCP needs a sign-in: run /act:login, then call again (if the act server shows as failed, reconnect it in /mcp). No token was printed."
    : "The local Act bridge refused the bearer. Set ACT_MCP_TOKEN, or check the token file. The token was not printed.";
}

function unreachableMessage(mcpUrl: string, e: unknown): string {
  const why = e instanceof Error ? e.message : String(e);
  return `Act's MCP at ${mcpUrl} is not answering (${why}): Act is starting or not running. This connection stays up; call again once it is.`;
}

export async function forwardRpc(message: unknown, input: ForwardInput): Promise<ForwardResult> {
  const id = message && typeof message === "object" && "id" in message ? message.id : null;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (input.token) headers.authorization = `Bearer ${input.token}`;
  if (input.sessionId) headers["mcp-session-id"] = input.sessionId;
  let res: Response;
  try {
    res = await fetch(input.mcpUrl, { method: "POST", headers, body: JSON.stringify(message) });
  } catch (e) {
    return { response: rpcError(id, unreachableMessage(input.mcpUrl, e)), sessionId: input.sessionId, status: 0 };
  }
  const sessionId = res.headers.get("mcp-session-id") ?? input.sessionId;
  const text = await res.text();
  if (res.status === 401) {
    return { response: rpcError(id, signInMessage(input.mcpUrl.startsWith("https://"))), sessionId, status: 401 };
  }
  if (!text.trim()) return { response: null, sessionId, status: res.status };
  try {
    return { response: parseMcpBody(res.headers.get("content-type") ?? "", text), sessionId, status: res.status };
  } catch {
    return { response: rpcError(id, `Act MCP returned a body that was not JSON (HTTP ${res.status}).`), sessionId, status: res.status };
  }
}
