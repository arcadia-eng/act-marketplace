declare const BOAT_MCP_ALLOW_TEST_BASE_URL: boolean;

const allowTestBase = typeof BOAT_MCP_ALLOW_TEST_BASE_URL !== "undefined"
  ? BOAT_MCP_ALLOW_TEST_BASE_URL : process.env.NODE_ENV === "test";
const productionBase = "https://boat.dev/api/v1";

const messages = {
  auth_missing: "Configure BOAT_API_KEY before calling a tool.",
  auth_denied: "Boat denied the credential or its scope.",
  plan_limit: "A Boat plan or capacity limit blocks this operation.",
  rate_limited: "Boat limited the request rate.",
  not_found: "Boat could not find this resource.",
  policy_refused: "The resource or connection does not meet the local policy.",
  worker_not_resumable: "Boat created the worker without snapshots. Delete it in Boat to avoid compute charges.",
  idempotency_conflict: "The request ID already belongs to a different creation request.",
  idempotency_in_progress: "Boat is still processing the creation. Retry with the same request ID.",
  idempotency_expired: "Reconcile the Boat inventory before creating again. The safe retry window ended.",
  invalid_arguments: "The arguments do not match the tool schema.",
  upstream_timeout: "Boat did not answer in time. For creation, retry with the same request ID.",
  upstream_unavailable: "The server could not complete the request to Boat.",
  upstream_rejected: "Boat refused the operation.",
  sandbox_stopping: "Wait for the sandbox to stop before retrying resume.",
  command_outcome_unknown: "Boat could not confirm the command outcome. Do not retry until you check the sandbox.",
  upstream_invalid: "Boat returned an unexpected response.",
  state_unavailable: "Check BOAT_MCP_BINDING_ID and the private, absolute BOAT_MCP_STATE_DIR.",
  internal_error: "The server could not complete the tool call.",
} as const;

export class BoatError extends Error {
  constructor(public code: keyof typeof messages, public details: { retryAfterSeconds?: number; sandboxId?: string } = {}) {
    super(messages[code]);
  }
}

export type Row = Record<string, unknown>;

export function row(value: unknown): Row {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}

export const sandboxIdPattern = /^bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/;

export const isSandboxId = (id: unknown): id is string =>
  typeof id === "string" && sandboxIdPattern.test(id);

type Route =
  | "/sandboxes"
  | "/snapshots"
  | "/environments"
  | "/account/data-retention"
  | "/limits"
  | `/sandboxes/${string}`;

type Request = {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  query?: URLSearchParams;
  body?: string;
  idempotencyKey?: string;
  confirmDelete?: string;
  timeoutMs?: number;
};

function configuredBase(override: string | undefined) {
  if (!override) return productionBase;
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/api\/v1)?\/?$/.test(override)) {
    throw new BoatError("policy_refused");
  }
  try {
    return new URL("/api/v1", override).href;
  } catch {
    throw new BoatError("policy_refused");
  }
}

type ProxyOption = false | { url: string; respectNoProxy: false };

export function configureProxyEnvironment(keep: boolean, explicit = process.env.BOAT_MCP_PROXY_URL !== undefined) {
  const remove = keep ? [] : ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
  if (keep || explicit) remove.push("NO_PROXY", "no_proxy");
  let changed = false;
  for (const name of remove) {
    if (process.env[name] === undefined) continue;
    delete process.env[name];
    changed = true;
  }
  return changed;
}

function configuredProxy(value: string) {
  try {
    const proxy = new URL(value);
    if (!["http:", "https:"].includes(proxy.protocol) || !proxy.hostname ||
        proxy.pathname !== "/" || proxy.search || proxy.hash) throw new Error();
    return proxy;
  } catch {
    throw new BoatError("policy_refused");
  }
}

function keepProxy(env: NodeJS.ProcessEnv): Exclude<ProxyOption, false> {
  const value = env.https_proxy ?? env.HTTPS_PROXY;
  if (!value) throw new BoatError("policy_refused");
  const proxy = configuredProxy(value);
  if (proxy.protocol !== "http:" || proxy.hostname !== "127.0.0.1" ||
      !proxy.port || !proxy.username || !proxy.password) {
    throw new BoatError("policy_refused");
  }
  return { url: proxy.href, respectNoProxy: false };
}

function retryDelay(value: string | null) {
  if (!value) return undefined;
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.max(0, Math.ceil((Date.parse(value) - Date.now()) / 1000));
  return Number.isSafeInteger(seconds) ? seconds : undefined;
}

function boatFailure(status: number, body: Row, retryAfter: string | null) {
  const codes = [body.code, row(body.error).code, body.error];
  const has = (...candidates: string[]) => codes.some(code =>
    typeof code === "string" && candidates.includes(code));
  if (status === 401) return new BoatError("auth_denied");
  if (has("plan_required", "machine_class_plan_required", "ci_needs_plan", "limit_reached",
    "member_limit_reached", "trial_compute_limit_reached", "customer_key_plan_required") &&
    (status === 402 || status === 403 || status === 429)) return new BoatError("plan_limit");
  if (status === 403) return new BoatError("auth_denied");
  if (status === 402) return new BoatError("plan_limit");
  if (status === 429) return new BoatError("rate_limited", { retryAfterSeconds: retryDelay(retryAfter) });
  if (status === 404) return new BoatError("not_found");
  if (status === 409 && has("idempotency_key_reused")) return new BoatError("idempotency_conflict");
  if (status === 409 && has("idempotency_in_progress")) {
    return new BoatError("idempotency_in_progress", { retryAfterSeconds: retryDelay(retryAfter) });
  }
  if (status === 409 && has("sandbox_stopping")) return new BoatError("sandbox_stopping", { retryAfterSeconds: retryDelay(retryAfter) });
  return new BoatError(status >= 500 ? "upstream_unavailable" : "upstream_rejected");
}

async function readJson(response: Response, maxBytes: number): Promise<Row> {
  const reader = response.body?.getReader();
  if (!reader) throw new BoatError("upstream_invalid");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new BoatError("upstream_invalid");
      }
      chunks.push(value);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
    } catch {
      throw new BoatError("upstream_invalid");
    }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) throw new BoatError("upstream_invalid");
    return row(payload);
  } finally {
    reader.releaseLock();
  }
}

let unsafeClientEnvironment = false;

export class BoatClient {
  readonly key: string;
  readonly base: string;
  readonly org: string;
  readonly proxied: boolean;
  private proxy: ProxyOption;

  constructor(env: NodeJS.ProcessEnv, private cancellation: AbortSignal) {
    const key = env.BOAT_API_KEY?.trim();
    if (!key) throw new BoatError("auth_missing");
    if (!/^[\x21-\x7e]+$/.test(key) || key.length > 4096) throw new BoatError("auth_denied");
    this.key = key;
    this.base = allowTestBase ? configuredBase(env.BOAT_API_BASE_URL) : productionBase;
    this.org = env.BOAT_ORG || "personal";
    this.proxied = key.startsWith("keep-placeholder-");
    if (configureProxyEnvironment(this.proxied, env.BOAT_MCP_PROXY_URL !== undefined)) unsafeClientEnvironment = true;
    if (unsafeClientEnvironment) throw new BoatError("policy_refused");
    if (this.proxied) {
      if (this.base !== productionBase) throw new BoatError("policy_refused");
      this.proxy = keepProxy(env);
    } else {
      this.proxy = this.base === productionBase && env.BOAT_MCP_PROXY_URL !== undefined
        ? { url: configuredProxy(env.BOAT_MCP_PROXY_URL).href, respectNoProxy: false } : false;
    }
  }

  async request(route: Route, config: Request = {}) {
    const url = new URL(this.base + route);
    const query = new URLSearchParams(config.query);
    if (route === "/sandboxes" || route === "/environments" || route === "/limits") {
      query.set("org", this.org);
    }
    url.search = query.toString();
    const headers = new Headers({ Accept: "application/json", Authorization: `Bearer ${this.key}` });
    if (config.body !== undefined) headers.set("Content-Type", "application/json");
    if (config.idempotencyKey) headers.set("Idempotency-Key", config.idempotencyKey);
    if (config.confirmDelete) headers.set("X-Ascii-Confirm-Delete", config.confirmDelete);
    const deadline = AbortSignal.timeout(config.timeoutMs ?? 30_000);
    const signal = AbortSignal.any([deadline, this.cancellation]);
    const command = config.method === "POST" && route.endsWith("/commands");
    const list = (config.method === undefined || config.method === "GET") &&
      (route === "/sandboxes" || route === "/snapshots" || route === "/environments");
    let response: Response;
    let payload: Row;
    let proxyRejected = false;
    try {
      const options: Omit<BunFetchRequestInit, "proxy"> & { proxy?: ProxyOption } = {
        method: config.method ?? "GET",
        body: config.body,
        headers,
        signal,
        redirect: "manual",
        verbose: false,
        tls: { rejectUnauthorized: true },
        proxy: this.proxy,
      };
      response = await fetch(url, options);
      if (command && response.status >= 500) {
        void response.body?.cancel().catch(() => {});
        throw new BoatError("command_outcome_unknown");
      }
      const proxyFailure = this.proxy !== false && [403, 407, 502].includes(response.status);
      if (proxyFailure) {
        const mediaType = response.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
        if (mediaType !== "application/json") {
          void response.body?.cancel().catch(() => {});
          payload = {};
        } else {
          payload = await readJson(response, 32 * 1024).catch(() => ({}));
        }
        proxyRejected = typeof row(payload.error).code !== "string";
      } else if (response.ok) {
        payload = await readJson(response, (list ? 2048 : 512) * 1024);
        if (payload.ok === false || Object.keys(payload).length === 0) throw new BoatError("upstream_invalid");
      } else {
        const body = readJson(response, 32 * 1024);
        payload = command ? await body : await body.catch(() => ({}));
      }
      signal.throwIfAborted();
    } catch (error) {
      if (command) throw new BoatError("command_outcome_unknown");
      if (deadline.aborted) throw new BoatError("upstream_timeout");
      if (error instanceof BoatError) throw error;
      throw new BoatError("upstream_unavailable");
    }
    if (proxyRejected) throw new BoatError(command ? "command_outcome_unknown" : "upstream_unavailable");
    if (!response.ok) throw boatFailure(response.status, payload, response.headers.get("Retry-After"));
    return payload;
  }
}
