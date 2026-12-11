import { BoatClient, BoatError, row, sandboxIdPattern, type Row } from "./boat-client";
import { defaultStateDirectory, hash, Journal, type Role } from "./journal";
import { cursorPattern, environmentPattern, PageCursors, Sanitize, sizes } from "./sanitize";

type Field =
  | { type: "string"; pattern?: string; minLength?: number; maxLength?: number; enum?: readonly string[] }
  | { type: "integer"; minimum: number; maximum: number };
type Fields = Record<string, Field>;
type Value<F> = F extends { type: "integer" } ? number : string;
type Args<P extends Fields, K extends keyof P> =
  { [A in K]: Value<P[A]> } & { [A in Exclude<keyof P, K>]?: Value<P[A]> };

function validate(value: unknown, properties: Fields, required: readonly string[]) {
  if (value === undefined) value = {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new BoatError("invalid_arguments");
  const supplied = row(value);
  for (const key of required) if (!Object.hasOwn(supplied, key)) throw new BoatError("invalid_arguments");
  for (const [key, val] of Object.entries(supplied)) {
    if (!Object.hasOwn(properties, key)) throw new BoatError("invalid_arguments");
    const field = properties[key]!;
    if (field.type === "integer") {
      if (typeof val !== "number" || !Number.isInteger(val) || val < field.minimum || val > field.maximum) {
        throw new BoatError("invalid_arguments");
      }
    } else if (typeof val !== "string" ||
      (field.minLength !== undefined && [...val].length < field.minLength) ||
      (field.maxLength !== undefined && [...val].length > field.maxLength) ||
      (field.pattern !== undefined && !new RegExp(field.pattern).test(val)) ||
      (field.enum !== undefined && !field.enum.includes(val))) {
      throw new BoatError("invalid_arguments");
    }
  }
  return supplied;
}

function tool<P extends Fields, K extends keyof P & string>(
  name: string, description: string, readOnlyHint: boolean,
  properties: P, required: readonly K[], run: (ctx: Context, args: Args<P, K>) => Promise<object>,
) {
  return {
    definition: {
      name, description, annotations: { readOnlyHint },
      inputSchema: { type: "object", properties, required, additionalProperties: false },
    },
    call: (ctx: Context, argumentsValue: unknown) => run(ctx, validate(argumentsValue, properties, required) as Args<P, K>),
  };
}

const integer = (minimum: number, maximum: number) => ({ type: "integer", minimum, maximum } as const);
const text = (pattern: RegExp) => ({ type: "string", pattern: pattern.source } as const);
const paging = { cursor: { ...text(cursorPattern), maxLength: 36 }, limit: integer(1, 200) };
const id = { sandboxId: text(sandboxIdPattern) };
const createFields = {
  requestId: text(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  type: { type: "string", enum: sizes },
} as const;
const workerTtl = integer(1, 2_592_000);
const ciTtl = integer(1, 21_600);
const sandboxRoute = (sandboxId: string): `/sandboxes/${string}` => `/sandboxes/${sandboxId}`;

function pageParams({ cursor, limit }: { cursor?: string; limit?: number }) {
  const p = new URLSearchParams();
  if (cursor !== undefined) p.set("cursor", cursor);
  if (limit !== undefined) p.set("limit", String(limit));
  return p;
}

const pageCursors = new PageCursors();
let journal: { directory: string; bindingId: string; instance: Journal } | undefined;

type PagedTool = "list_sandboxes" | "list_snapshots";

class Context {
  readonly client: BoatClient;
  readonly sanitize: Sanitize;
  readonly environment: string;

  constructor(private env: NodeJS.ProcessEnv, signal: AbortSignal) {
    this.client = new BoatClient(env, signal);
    this.sanitize = new Sanitize(this.client.key);
    this.environment = env.BOAT_WORKER_ENVIRONMENT || "base";
  }

  get bindingId() {
    const binding = this.env.BOAT_MCP_BINDING_ID;
    const { base, org, key, proxied } = this.client;
    if (binding) return hash(JSON.stringify([base, org, binding]));
    if (proxied) throw new BoatError("state_unavailable");
    return hash(JSON.stringify(["boat-mcp-key-v1", hash(key), base, org]));
  }

  get journal() {
    const directory = this.env.BOAT_MCP_STATE_DIR || defaultStateDirectory(this.env);
    const bindingId = this.bindingId;
    if (journal?.directory !== directory || journal.bindingId !== bindingId) {
      const instance = new Journal(directory, bindingId);
      journal?.instance.close();
      journal = { directory, bindingId, instance };
    }
    return journal.instance;
  }

  pageQuery(toolName: PagedTool, args: { cursor?: string; limit?: number }) {
    const bindingId = this.bindingId;
    const cursor = args.cursor === undefined ? undefined : pageCursors.resolve(bindingId, toolName, args.cursor);
    return pageParams({ ...args, cursor });
  }

  nextCursor(toolName: PagedTool, response: Row) {
    const info = row(response.pageInfo);
    if (info.nextCursor === undefined || info.nextCursor === null) {
      if (info.hasMore === true) throw new BoatError("upstream_invalid");
      return null;
    }
    return pageCursors.issue(this.bindingId, toolName, info.nextCursor);
  }

  async sandbox(sandboxId: string) {
    const s = row((await this.client.request(sandboxRoute(sandboxId))).sandbox);
    if (s.id !== sandboxId) throw new BoatError("upstream_invalid");
    return s;
  }

  async managed(sandboxId: string, role: Role) {
    if (!this.journal.owns(sandboxId, role)) throw new BoatError("policy_refused");
    const s = await this.sandbox(sandboxId);
    const matchesRole = role === "ci"
      ? s.holdsCreatorLogins === false && s.snapshots === false && Object.hasOwn(s, "environment") && s.environment === null
      : s.environment === this.environment && s.snapshots === true;
    if (s.access !== "owner" || row(s.labels).act_role !== role || !matchesRole) {
      throw new BoatError("policy_refused");
    }
  }

  async requireWorkerSnapshots() {
    const retention = await this.client.request("/account/data-retention");
    if (retention.snapshotsOff !== false || retention.enabled !== false) throw new BoatError("policy_refused");
  }

  async create(requestId: string, role: Role, options: Row) {
    const body = JSON.stringify({ ...options, visibility: "private", labels: { act_role: role } });
    const { key, receipt: cached } = this.journal.reserve(requestId, role, body);
    if (cached) {
      const { workerNotResumable, ...receipt } = cached;
      if (role === "worker" && workerNotResumable) this.refuseNonResumableWorker(receipt.sandboxId);
      await this.managed(receipt.sandboxId, role);
      return receipt;
    }
    if (role === "worker") await this.requireWorkerSnapshots();
    const result = await this.client.request("/sandboxes", { method: "POST", body, idempotencyKey: key });
    const { workerNotResumable, ...receipt } = this.journal.complete(requestId, key, {
      ...this.sanitize.created(result),
      workerNotResumable: role === "worker" && row(result.sandbox).snapshots === false ? true : undefined,
    });
    if (role === "worker" && workerNotResumable) this.refuseNonResumableWorker(receipt.sandboxId);
    return receipt;
  }

  private refuseNonResumableWorker(sandboxId: string): never {
    if (sandboxId.includes(this.client.key)) throw new BoatError("upstream_invalid");
    throw new BoatError("worker_not_resumable", { sandboxId });
  }

  async lifecycle(sandboxId: string, action: "stop" | "resume") {
    await this.managed(sandboxId, "worker");
    if (action === "stop") await this.requireWorkerSnapshots();
    const res = await this.client.request(`${sandboxRoute(sandboxId)}/${action}`, { method: "POST" });
    return this.sanitize.action(res, sandboxId, action === "stop" ? ["archiving", "archived"] : ["resuming", "running", "ready", "idle"]);
  }
}

const tools = [
  tool("list_sandboxes", "List sandbox metadata.", true, paging, [], async (c, a) => {
    const response = await c.client.request("/sandboxes", { query: c.pageQuery("list_sandboxes", a) });
    return { ...c.sanitize.sandboxes(response), nextCursor: c.nextCursor("list_sandboxes", response) };
  }),
  tool("get_sandbox", "Read sandbox metadata and its auto-stop deadline.", true, id, ["sandboxId"], async (c, a) =>
    c.sanitize.sandbox(await c.sandbox(a.sandboxId))),
  tool("list_snapshots", "List completed sandbox snapshot metadata. Do not save or share snapshots of enrolled worker disks.", true, paging, [], async (c, a) => {
    const response = await c.client.request("/snapshots", { query: c.pageQuery("list_snapshots", a) });
    return { ...c.sanitize.snapshots(response), nextCursor: c.nextCursor("list_snapshots", response) };
  }),
  tool("list_environments", "List environment names and safety flags. Does not return values.", true, {}, [], async c =>
    c.sanitize.environments(await c.client.request("/environments"))),
  tool("get_account_limits", "Read sandbox capacity, start limits, and available features.", true, {}, [], async c =>
    c.sanitize.limits(await c.client.request("/limits", { query: new URLSearchParams({ include: "features" }) }))),
  tool("create_worker", "Create a worker in the configured environment. Reuse the request ID for retries.", false,
    { ...createFields, environment: text(environmentPattern), ttlSeconds: workerTtl },
    ["requestId", "environment", "type", "ttlSeconds"], async (c, a) => {
      if (a.environment !== c.environment) throw new BoatError("policy_refused");
      return c.create(a.requestId, "worker", { environment: a.environment, type: a.type, ttlSeconds: a.ttlSeconds });
    }),
  tool("stop_worker", "Stop a managed worker. Boat automatically saves private disk state. Do not save snapshots or templates, fork, share, or export the enrolled disk. Exclude snapshot.write and sandbox.fork from the worker key.", false, id, ["sandboxId"],
    (c, a) => c.lifecycle(a.sandboxId, "stop")),
  tool("resume_worker", "Restart the same enrolled worker from Boat's automatic private disk state. Check readiness. Do not enroll it again.", false, id, ["sandboxId"],
    (c, a) => c.lifecycle(a.sandboxId, "resume")),
  tool("extend_worker_ttl", "Move a managed worker's auto-stop deadline later, if necessary.", false,
    { ...id, ttlSeconds: workerTtl }, ["sandboxId", "ttlSeconds"], async (c, a) => {
      await c.managed(a.sandboxId, "worker");
      const res = await c.client.request(sandboxRoute(a.sandboxId), {
        method: "PATCH", body: JSON.stringify({ ttlSeconds: a.ttlSeconds, extendOnly: true }),
      });
      if (row(res.sandbox).id !== a.sandboxId) throw new BoatError("upstream_invalid");
      return c.sanitize.sandbox(res.sandbox);
    }),
  tool("create_ci_sandbox", "Create a fresh disposable CI sandbox without account credentials.", false,
    { ...createFields, ttlSeconds: ciTtl }, ["requestId", "type", "ttlSeconds"], async (c, a) =>
      c.create(a.requestId, "ci", {
        type: a.type, ttlSeconds: a.ttlSeconds, ci: true, noEnv: true, snapshots: false, monitoring: false,
      })),
  tool("exec_in_ci_sandbox", "Run a command in a managed CI sandbox. Returns status, not logs.", false,
    { ...id, command: { type: "string", minLength: 1, maxLength: 8192, pattern: "^[^\\u0000]+$" }, timeoutSeconds: integer(1, 600) },
    ["sandboxId", "command"], async (c, a) => {
      await c.managed(a.sandboxId, "ci");
      const timeoutSeconds = a.timeoutSeconds ?? 30;
      const res = await c.client.request(`${sandboxRoute(a.sandboxId)}/commands`, {
        method: "POST", body: JSON.stringify({ command: a.command, timeoutSeconds }), timeoutMs: (timeoutSeconds + 75) * 1000,
      });
      try {
        return c.sanitize.command(res, a.sandboxId);
      } catch {
        throw new BoatError("command_outcome_unknown");
      }
    }),
  tool("destroy_ci_sandbox", "Permanently delete a managed CI sandbox. Returns the deletion receipt.", false, id, ["sandboxId"],
    async (c, a) => {
      await c.managed(a.sandboxId, "ci");
      const res = await c.client.request(sandboxRoute(a.sandboxId), { method: "DELETE", confirmDelete: a.sandboxId });
      return c.sanitize.deletion(res, a.sandboxId);
    }),
];

export const toolList = tools.map(t => t.definition);
const byName = new Map(tools.map(t => [t.definition.name, t]));

export async function callTool(name: string, args: unknown, signal: AbortSignal) {
  const context = new Context(process.env, signal);
  const tool = byName.get(name);
  if (!tool) throw new BoatError("invalid_arguments");
  return tool.call(context, args);
}
