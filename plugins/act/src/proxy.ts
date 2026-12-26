import { isRow } from "./rows.js";
import { sseDecoder } from "./watch.js";
import { READ_SLACK_MS, WAIT_S } from "./watch-cli/wire.js";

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

function initialized(result: unknown): boolean {
  return isRow(result) && typeof result.protocolVersion === "string" && !!result.protocolVersion && isRow(result.capabilities) &&
    isRow(result.serverInfo) && typeof result.serverInfo.name === "string" && !!result.serverInfo.name &&
    typeof result.serverInfo.version === "string" && !!result.serverInfo.version;
}

async function readReply(response: Response, id: unknown, initialize: boolean) {
  if (!response.body) return null;
  function match(data: string) {
    const reply: unknown = JSON.parse(data);
    if (!isRow(reply) || reply.jsonrpc !== "2.0" || reply.id !== id ||
        ("result" in reply) === ("error" in reply) || ("result" in reply && (!response.ok || (initialize && !initialized(reply.result))))) return null;
    return reply;
  }
  if (!response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) {
    const body = (await response.text()).trim();
    return body ? match(body) : null;
  }
  const decode = sseDecoder();
  for await (const chunk of response.body) {
    for (const data of decode(chunk)) {
      if (data === "[DONE]") return null;
      const reply = match(data);
      if (reply) return reply;
    }
  }
  return null;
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

function rpcTimeoutMs(message: unknown): number {
  const params = isRow(message) && message.method === "tools/call" ? message.params : null;
  const args = isRow(params) && (params.name === "act_check" || params.name === "act_fleet") ? params.arguments : null;
  const wait = isRow(args) ? args.waitSeconds : null;
  const seconds = typeof wait === "number" && wait > WAIT_S ? Math.min(Math.ceil(wait), 600) : WAIT_S;
  return seconds * 1000 + READ_SLACK_MS;
}

export async function forwardRpc(message: unknown, input: ForwardInput): Promise<ForwardResult> {
  const id = isRow(message) ? message.id ?? null : null;
  const initialize = isRow(message) && message.method === "initialize";
  const { sessionId } = input;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (input.token) headers.authorization = `Bearer ${input.token}`;
  if (sessionId && !initialize) headers["mcp-session-id"] = sessionId;
  let res: Response | undefined;
  try {
    res = await fetch(input.mcpUrl, {
      method: "POST", redirect: "error", headers, body: JSON.stringify(message),
      signal: AbortSignal.timeout(rpcTimeoutMs(message)),
    });
    if (res.status === 401 || id === null) {
      await res.body?.cancel();
      const response = res.status === 401 ? rpcError(id, signInMessage(input.mcpUrl.startsWith("https://"))) : null;
      return { response, sessionId, status: res.status };
    }
    const response = await readReply(res, id, initialize)
      ?? rpcError(id, `Act MCP returned no reply (HTTP ${res.status}).`);
    const next = initialize && "result" in response ? res.headers.get("mcp-session-id") : sessionId;
    return { response, sessionId: next, status: res.status };
  } catch (e) {
    if (res && e instanceof SyntaxError) {
      const response = rpcError(id, `Act MCP returned invalid JSON (HTTP ${res.status}).`);
      return { response, sessionId, status: res.status };
    }
    return { response: rpcError(id, unreachableMessage(input.mcpUrl, e)), sessionId, status: 0 };
  }
}
