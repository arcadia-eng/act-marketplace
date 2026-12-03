import { join } from "node:path";
import { pluginDataDir } from "../data-dir.js";
import { localGet, machineBase } from "../local.js";
import { WATCH_MAX_MS, type WatchEvent } from "../watch.js";
import { READ_SLACK_MS } from "./wire.js";

function flag(argv: readonly string[], name: string): string | null {
  const at = argv.indexOf(name);
  if (at < 0) return null;
  return argv[at + 1] ?? null;
}

function flags(argv: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === name && argv[i + 1] !== undefined) out.push(argv[++i]!);
  return out;
}

export function usage(message: string): never {
  console.error(`watch: ${message}`);
  process.exit(2);
}

const argv = process.argv.slice(2);
export const follow = argv.includes("--follow");
export const threadIds = flags(argv, "--thread");
export const threadId = follow ? null : threadIds[0] ?? null;
export const runId = flag(argv, "--run");
const fleet = argv.includes("--fleet");
export const machineFlag = flag(argv, "--machine");
export const machinesFlag = flag(argv, "--machines");
export const lanePrefixes = flags(argv, "--lane-prefix");
export const lanePrefix = follow ? null : lanePrefixes[0] ?? null;
const until = flag(argv, "--until");
export const base = (flag(argv, "--url") ?? process.env.ACT_URL ?? "http://127.0.0.1:8789").replace(/\/$/, "");
export const cursorPath = flag(argv, "--cursor");
export const followFile = cursorPath ?? join(pluginDataDir(), "follow.json");
const asJson = argv.includes("--json");
export const forever = argv.includes("--forever");
const adding = argv.includes("--add");
export const removing = argv.includes("--remove");
export const editing = adding || removing;

export const monitor = follow && forever && !editing && !lanePrefixes.length && !threadIds.length;
const maxMs = Number(process.env.ACT_WATCH_MAX_MS ?? WATCH_MAX_MS);
export const deadline = forever ? Infinity : Date.now() + (Number.isFinite(maxMs) && maxMs > 0 ? maxMs : WATCH_MAX_MS);

export const fleetish = !follow && (fleet || machinesFlag !== null || (machineFlag !== null && runId === null));
const selectors = [threadId, runId, fleetish ? "fleet" : null, follow ? "follow" : null].filter(s => s !== null);
if (selectors.length === 0) usage("one of --thread, the fleet (--fleet, --machine, --machines), --run or --follow is required");
if (selectors.length > 1) usage("pass one selector: --thread, the fleet, --run, or --follow");
if (until !== null && until !== "all-settled") usage("--until all-settled is the only exit mode");
if (lanePrefix !== null && !fleetish) usage("--lane-prefix goes with the fleet (--fleet, --machine, --machines) or --follow");
if (machineFlag !== null && machinesFlag !== null) usage("pass --machine <name> or --machines <list>, not both");
if (runId !== null && machinesFlag !== null) usage("a workflow run lives on one machine: pass --machine <name>, not --machines");
if (lanePrefixes.some(p => p === "")) usage("--lane-prefix is empty");
if (editing && !follow) usage("--add and --remove go with --follow");
if (adding && removing) usage("pass --add or --remove, not both");
if (editing && (forever || asJson)) usage("--add and --remove edit follow.json and exit: no --forever or --json");
if (editing && !lanePrefixes.length && !threadIds.length && machinesFlag === null && machineFlag === null)
  usage(`--${adding ? "add" : "remove"} needs a --lane-prefix, --thread or --machines`);
if (follow && !monitor && !editing && !lanePrefixes.length && !threadIds.length) usage("--follow needs at least one --lane-prefix or --thread, or --forever to follow what follow.json names");
if (!follow && (lanePrefixes.length > 1 || threadIds.length > 1)) usage("several --lane-prefix or --thread filters go with --follow");
if ((asJson || forever) && !follow) usage("--json and --forever go with --follow");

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

interface Target { label: string; api: string; here: boolean }

export interface Reach { machine: string | null; machines: string | null }
export const cliReach: Reach = { machine: machineFlag, machines: machinesFlag };

export const reachOf = (m?: string): Reach => !m ? { machine: null, machines: null } : m === "*" || m.includes(",") ? { machine: null, machines: m } : { machine: m, machines: null };

export async function resolveTargets(reach: Reach = cliReach): Promise<{ targets: Target[]; notes: string[] }> {
  const local: Target = { label: "local", api: base, here: true };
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
  const list = await localGet(base, "/api/network/machines", READ_SLACK_MS);
  const machines = list && typeof list === "object" && Array.isArray((list as { machines?: unknown }).machines)
    ? (list as { machines: Record<string, unknown>[] }).machines
    : null;
  if (machines === null) {
    if (refs === "*") return { targets: [local], notes: ["machine list unreadable, watching this machine only"] };
    return { targets: refs.map(ref => ({ label: ref, api: machineBase(base, ref), here: false })), notes: [] };
  }
  const rows = machines.map(m => ({
    id: typeof m.id === "string" ? m.id : "",
    name: typeof m.name === "string" ? m.name : "",
    current: m.current === true,
    presence: typeof m.presence === "string" ? m.presence : "unknown",
  }));
  const watchable = (m: typeof rows[number]) => m.presence === "online" || m.presence === "degraded";
  const pick = (m: typeof rows[number]): Target =>
    m.current ? local : { label: m.name || m.id, api: machineBase(base, m.id), here: false };
  const notes: string[] = [];
  const picked: Target[] = [];
  const take = (ref: string) => {
    const hit = rows.find(m => m.id === ref || (m.name && m.name.toLowerCase() === ref.toLowerCase()));
    if (!hit) notes.push(`no machine ${ref} on this account, not watched`);
    else if (!hit.current && !watchable(hit)) notes.push(`${hit.name || hit.id} is ${hit.presence}, not watched`);
    else picked.push(pick(hit));
  };
  if (refs === "*") {
    for (const m of rows) {
      if (m.current) continue;
      if (watchable(m)) picked.push(pick(m));
      else notes.push(`${m.name || m.id} is ${m.presence}, not watched`);
    }
  } else for (const ref of [...new Set(refs)]) take(ref);
  const wanted = refs === "*" || picked.includes(local) ? [local, ...picked] : picked;
  const seen = new Set<string>();
  const targets = wanted.filter(t => {
    if (seen.has(t.api)) return false;
    seen.add(t.api);
    return true;
  });
  return { targets, notes };
}
