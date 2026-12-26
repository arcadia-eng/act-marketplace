import { join } from "node:path";
import { parseArgs } from "node:util";
import { localBase, localClient, type LocalClient } from "../local.js";
import { pluginDataDir } from "../data-dir.js";
import { WATCH_MAX_MS, type WatchEvent } from "../watch.js";

export function usage(message: string): never {
  console.error(`watch: ${message}`);
  process.exit(2);
}

function options() {
  const flag = { type: "boolean" } as const;
  const value = { type: "string" } as const;
  const list = { type: "string", multiple: true } as const;
  try {
    return parseArgs({
      options: {
        follow: flag, fleet: flag, forever: flag, json: flag, add: flag, remove: flag,
        thread: list, "lane-prefix": list,
        run: value, machine: value, machines: value, url: value, cursor: value,
      },
    }).values;
  } catch (e) {
    usage(e instanceof Error ? e.message : "invalid options");
  }
}

const args = options();
for (const [name, value] of Object.entries(args)) {
  if ((Array.isArray(value) ? value : [value]).some(v => typeof v === "string" && !v.trim())) usage(`--${name} is empty`);
}

export const follow = !!args.follow;
export const threadIds = args.thread ?? [];
export const threadId = follow ? null : threadIds[0] ?? null;
export const runId = args.run ?? null;
export const machineFlag = args.machine ?? null;
export const machinesFlag = args.machines ?? null;
export const lanePrefixes = args["lane-prefix"] ?? [];
export const lanePrefix = follow ? null : lanePrefixes[0] ?? null;
export const base = localBase(args.url);
export const cursorPath = args.cursor ?? null;
export const followFile = cursorPath ?? join(pluginDataDir(), "follow.json");
const asJson = !!args.json;
export const forever = !!args.forever;
const adding = !!args.add;
export const removing = !!args.remove;
export const editing = adding || removing;

export const monitor = follow && forever && !editing && !lanePrefixes.length && !threadIds.length;
const maxMs = Number(process.env.ACT_WATCH_MAX_MS ?? WATCH_MAX_MS);
export const deadline = forever ? Infinity : Date.now() + (Number.isFinite(maxMs) && maxMs > 0 ? maxMs : WATCH_MAX_MS);

export const fleetish = !follow && (args.fleet || machinesFlag !== null || (machineFlag !== null && runId === null));
const selectors = [threadId, runId, fleetish ? "fleet" : null, follow ? "follow" : null].filter(s => s !== null);
if (selectors.length === 0) usage("one of --thread, the fleet (--fleet, --machine, --machines), --run or --follow is required");
if (selectors.length > 1) usage("pass one selector: --thread, the fleet, --run, or --follow");
if (lanePrefix !== null && !fleetish) usage("--lane-prefix goes with the fleet (--fleet, --machine, --machines) or --follow");
if (machineFlag !== null && machinesFlag !== null) usage("pass --machine <name> or --machines <list>, not both");
if (runId !== null && machinesFlag !== null) usage("a workflow run lives on one machine: pass --machine <name>, not --machines");
if (args.fleet && follow) usage("pass --fleet or --follow, not both");
if (editing && !follow) usage("--add and --remove go with --follow");
if (adding && removing) usage("pass --add or --remove, not both");
if (editing && (forever || asJson)) usage("--add and --remove edit follow.json and exit: no --forever or --json");
if (editing && !lanePrefixes.length && !threadIds.length && machinesFlag === null && machineFlag === null)
  usage(`--${adding ? "add" : "remove"} needs a --lane-prefix, --thread or --machines`);
if (follow && !monitor && !editing && !lanePrefixes.length && !threadIds.length) usage("--follow needs at least one --lane-prefix or --thread, or --forever to follow what follow.json names");
if (!follow && (lanePrefixes.length > 1 || threadIds.length > 1)) usage("several --lane-prefix or --thread filters go with --follow");
if ((asJson || forever) && !follow) usage("--json and --forever go with --follow");

export function exitAtDeadline(report: () => string): void {
  if (forever) return;
  setTimeout(() => {
    note(report());
    process.exit(0);
  }, Math.max(0, deadline - Date.now())).unref();
}

export function emit(line: string): void {
  process.stdout.write(`${line}\n`);
}

export function note(line: string): void {
  if (asJson) console.error(line);
  else emit(line);
}

export function emitEvent(e: WatchEvent): void {
  if (!asJson) return emit(e.line);
  const meta: Record<string, string> = { thread_id: e.threadId, state: e.kind };
  if (e.lane) meta.lane = e.lane;
  if (e.machine) meta.machine = e.machine;
  emit(JSON.stringify({ content: e.line, meta }));
}

interface Target { label: string; id: string; here: boolean; client: LocalClient }

export interface Reach { machine: string | null; machines: string | null }
export const cliReach: Reach = { machine: machineFlag, machines: machinesFlag };

export const reachOf = (m?: string): Reach => !m ? { machine: null, machines: null } : m === "*" || m.includes(",") ? { machine: null, machines: m } : { machine: m, machines: null };

export async function resolveTargets(reach: Reach = cliReach, signal?: AbortSignal): Promise<{ targets: Target[]; notes: string[] }> {
  const client = await localClient(base);
  const local: Target = { label: "local", id: "local", here: true, client };
  const { machine: machineFlag, machines: machinesFlag } = reach;
  if (machineFlag === null && machinesFlag === null) return { targets: [local], notes: [] };
  const refs: string[] | "*" = machineFlag !== null
    ? [machineFlag]
    : machinesFlag === "*"
      ? "*"
      : (machinesFlag ?? "").split(",").map(s => s.trim()).filter(Boolean);
  if (refs !== "*" && refs.length === 0) {
    if (monitor) return { targets: [local], notes: [] };
    usage("--machines names no machine");
  }
  const { machines: rows } = await client.machines();
  signal?.throwIfAborted();
  const watchable = (m: typeof rows[number]) => m.presence === "online" || m.presence === "degraded" || m.presence === "unknown";
  const pick = (m: typeof rows[number]): Target =>
    m.current ? local : { label: m.name, id: m.id, client: client.forMachine(m.id), here: false };
  const notes: string[] = [];
  const picked: Target[] = [];
  const take = (ref: string) => {
    const hit = rows.find(m => m.id === ref || m.name.toLowerCase() === ref.toLowerCase());
    if (!hit) notes.push(`no machine ${ref} on this account, not watched`);
    else if (!hit.current && !watchable(hit)) notes.push(`${hit.name} is ${hit.presence}, not watched`);
    else picked.push(pick(hit));
  };
  if (refs === "*") {
    for (const m of rows) {
      if (m.current) continue;
      if (watchable(m)) picked.push(pick(m));
      else notes.push(`${m.name} is ${m.presence}, not watched`);
    }
  } else for (const ref of [...new Set(refs)]) take(ref);
  const wanted = refs === "*" || picked.includes(local) ? [local, ...picked] : picked;
  const seen = new Set<string>();
  const targets = wanted.filter(t => {
    if (seen.has(t.id)) return false;
    seen.add(t.id);
    return true;
  });
  return { targets, notes };
}
