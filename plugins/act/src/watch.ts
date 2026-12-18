interface SseEvent { data: string }

export function takeSseEvents(buffer: string): { events: SseEvent[]; rest: string } {
  const events: SseEvent[] = [];
  let rest = buffer;
  for (;;) {
    const at = rest.indexOf("\n\n");
    if (at < 0) break;
    const block = rest.slice(0, at);
    rest = rest.slice(at + 2);
    const data = block.split("\n")
      .filter(l => l.startsWith("data:"))
      .map(l => l.slice(5).trimStart())
      .join("\n");
    if (data) events.push({ data });
  }
  return { events, rest };
}

export interface LaneSnap {
  state: string;
  live: boolean;
  working: boolean;
  title?: string;
  question?: string;
  handoff?: boolean;
  lastReply?: string;

  replySeq?: number;

  lastStopReason?: string;

  openTodos?: { count: number; lastLine: string };

  shells?: readonly { id?: number | string; command?: string }[];
  watches?: readonly { id?: number | string; title?: string; until?: number }[];

  parked?: { until?: number; model?: string };

  replyCut?: boolean;

  landed?: { pr: number; merge?: string; at?: number };

  lane?: string;
  updatedAt?: number;
  asking?: { id: string; question: string; options?: string[]; to?: { kind: string; name: string } };
}

const OPEN = new Set(["running", "background", "compacting", "restoring"]);

const IN_FLIGHT = new Set(["new", "running", "queued", "background", "compacting", "restoring"]);

const SETTLED_ORDER = ["done", "open-todos", "incomplete", "stopped", "quota", "failed", "interrupted"] as const;
const SETTLED = new Set<string>(SETTLED_ORDER);

const OPEN_TODOS = "open-todos";
const laneOpenTodos = (l: Pick<LaneSnap, "state" | "openTodos" | "shells" | "watches">): LaneSnap["openTodos"] =>
  l.state === "done" && !l.shells?.length && !l.watches?.length ? l.openTodos : undefined;
export const rowSettledOnOwnWork = (l: LaneSnap): boolean =>
  l.state === "done" && !l.live && (l.shells?.length ?? 0) + (l.watches?.length ?? 0) > 0;
const openTodosLine = (n: number): string => `stopped with ${n} open ${n === 1 ? "todo" : "todos"}, nothing running`;
const incompleteHow = (stop: string | undefined): string => {
  const s = stop ?? "limit";
  return s === "max_rounds" ? "hit the round limit"
    : s === "length" ? "hit the output limit"
    : s === "context_exhausted" ? "ran out of context"
    : `ended (${s})`;
};

interface WatchExtras {

  runsAsking?: number;
  askTold?: boolean;

  crashResume?: string;

  resetsAt?: number;

  machine?: string;

  replyTold?: boolean;
}

const isoMinute = (ms: number) => `${new Date(ms).toISOString().slice(0, 16)}Z`;
const errTail = (text?: string, chars = 240) => {
  const t = text?.trim();
  return t ? `: ${t.slice(0, chars)}` : "";
};

const GIST_FIRST = 200;
const GIST_CLOSING = 600;
const OMITTED = /\n…\[\d+ chars omitted\]…\n/;

const DECISION = /^[*_#>\s]*decision for the lead\s*:\s*(?:\*\*|__)?\s*/i;

const flat = (s: string) => s.replace(/\s+/g, " ").trim();

function sentencesWithin(text: string, max: number): string {
  const t = flat(text);
  if (t.length <= max) return t;
  const ends = [...t.matchAll(/[.!?](?=\s|$)/g)].map(m => m.index! + 1).filter(i => i <= max);
  if (ends.length) return t.slice(0, ends.at(-1));
  const space = t.lastIndexOf(" ", max - 1);
  return `${t.slice(0, space > max / 2 ? space : max - 1)}…`;
}

interface ReplyGist {
  first: string;

  closing: string;

  decision?: string;
}

function replyGist(reply?: string): ReplyGist | null {
  const t = reply?.trim();
  if (!t) return null;
  const cut = OMITTED.exec(t);
  const head = cut ? t.slice(0, cut.index) : t;
  const paras = (cut ? t.slice(cut.index + cut[0].length) : t).split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);

  const at = cut && paras.length ? paras[0]!.search(/[.!?]\s/) : -1;
  if (at >= 0) paras[0] = paras[0]!.slice(at + 2).trim();
  const firstLine = (head.split("\n").map(l => l.trim()).find(Boolean) ?? "").replace(/^[#>*\s]+/, "").replace(/\*\*/g, "");
  const first = sentencesWithin(firstLine, GIST_FIRST);
  const closing = sentencesWithin(paras.at(-1) || firstLine, GIST_CLOSING);
  const asked = [...paras].reverse().find(p => DECISION.test(p));
  return { first, closing, ...(asked ? { decision: sentencesWithin(asked.replace(DECISION, ""), GIST_CLOSING) } : {}) };
}

function gistTail(reply?: string): string {
  const g = replyGist(reply);
  if (!g) return "";
  if (!g.first || g.closing.startsWith(g.first.replace(/…$/, ""))) return `: ${g.closing}`;
  return `: ${g.first} … ${g.closing}`;
}

type WatchKind =
  | "parked" | "needs_input" | "workflow_asks" | "quota" | "open-todos" | "incomplete" | "asks" | "landed" | "settled"
  | "done" | "failed" | "stopped" | "interrupted" | "gone" | (string & {});

export interface WatchEvent { threadId: string; line: string; kind: WatchKind; machine?: string; lane?: string }

const ownCut = (s: string): string => { const t = flat(s); return t.length > 80 ? `${t.slice(0, 79)}…` : t; };
const ownParen = (bits: string[]): string => (bits.length ? ` (${bits.join(", ")})` : "");

function ownWorkLine(lane: LaneSnap): string {
  const shells = lane.shells ?? [];
  const watches = lane.watches ?? [];
  const parts: string[] = [];
  if (watches.length === 1) {
    const w = watches[0]!;
    parts.push(`its watch${w.title ? ` "${ownCut(w.title)}"` : ""}${ownParen([...(w.id !== undefined ? [`shell ${w.id}`] : []), ...(w.until ? [`until ${isoMinute(w.until)}`] : [])])}`);
  } else if (watches.length > 1) {
    const until = Math.min(...watches.map(w => w.until ?? Infinity));
    parts.push(`${watches.length} watches${Number.isFinite(until) ? ` (the earliest until ${isoMinute(until)})` : ""}`);
  }
  if (shells.length === 1) {
    const s = shells[0]!;
    parts.push(`its command${s.command ? ` "${ownCut(s.command)}"` : ""}${ownParen(s.id !== undefined ? [`shell ${s.id}`] : [])}`);
  } else if (shells.length > 1) parts.push(`${shells.length} commands`);
  return `settled, ${parts.join(" and ")} ${shells.length + watches.length === 1 ? "wakes" : "wake"} it`;
}

function watchEvent(threadId: string, lane: LaneSnap | null, x: WatchExtras = {}): Omit<WatchEvent, "threadId"> | null {
  if (!lane) return null;
  const title = lane.title?.trim() || threadId;
  const at = `${x.machine ? `${x.machine}: ` : ""}${title} (${threadId})`;
  const say = (kind: WatchKind, line: string) => ({ kind, line: `[act] ${at} ${line}`, ...(x.machine ? { machine: x.machine } : {}), ...(lane.lane ? { lane: lane.lane } : {}) });
  if (lane.state === "parked" && !lane.live) {
    const plan = lane.parked?.model ? `${lane.parked.model}'s plan` : "its plan";
    return say("parked", `waiting for ${plan}${lane.parked?.until ? ` until ${isoMinute(lane.parked.until)}` : ""}`);
  }
  if (lane.state === "needs_input") {
    const q = lane.question?.trim();
    if (lane.handoff) return say("needs_input", `needs input: take over the Browser${q ? `: ${q}` : ""}`);
    return say("needs_input", q ? `needs input: ${q}` : "needs input");
  }
  if ((x.runsAsking ?? 0) > 0) return say("workflow_asks", `workflow asks (${x.runsAsking} open)`);
  const ask = lane.asking && (!lane.asking.to || lane.asking.to.kind === "mcp") ? lane.asking : undefined;
  if (ask && (lane.live || lane.working) && !x.askTold) {
    const options = ask.options?.length ? ` (${ask.options.map((o, i) => `${i + 1}. ${flat(o)}`).join(" ")})` : "";
    return say("asks", `asks while it works: ${sentencesWithin(ask.question, GIST_CLOSING)}${options}; answer with act_steer`);
  }
  if (lane.live) return null;
  const decision = !x.replyTold && (lane.state === "done" || OPEN.has(lane.state)) && !laneOpenTodos(lane)
    ? replyGist(lane.lastReply)?.decision : undefined;
  if (decision) {
    const how = lane.state === "done" ? "done" : `turn done (${lane.state})`;
    return say("asks", `${how}${lane.landed ? `, landed #${lane.landed.pr}` : ""}, asks: ${decision}`);
  }
  if (lane.working || OPEN.has(lane.state)) return null;
  if (lane.state === "quota") {
    const resets = x.resetsAt ? ` (resets ${isoMinute(x.resetsAt)})` : "";
    return say("quota", `quota${resets}${gistTail(lane.lastReply)}`);
  }
  const todos = laneOpenTodos(lane);
  if (todos) return say(OPEN_TODOS, `${openTodosLine(todos.count)}${gistTail(todos.lastLine || lane.lastReply)}`);
  if (lane.state === "incomplete") return say("incomplete", `incomplete: ${incompleteHow(lane.lastStopReason)}${gistTail(lane.lastReply)}`);
  if (lane.state === "done" && lane.landed) return say("landed", `landed #${lane.landed.pr}`);
  if (rowSettledOnOwnWork(lane)) return say("settled", ownWorkLine(lane));
  return say(lane.state, `${lane.state}${gistTail(lane.lastReply)}`);
}

export function watchLine(threadId: string, lane: LaneSnap | null, x: WatchExtras = {}): string | null {
  return watchEvent(threadId, lane, x)?.line ?? null;
}

export interface FleetRow extends LaneSnap {
  threadId: string;
  runsAsking?: number;
  crashResume?: string;
  resetsAt?: number;
}

export const rowWaitsForPlan = (row: LaneSnap): boolean => row.state === "parked" && !row.live;

const rowWaitsOnPerson = (row: FleetRow): boolean => row.state === "needs_input" || (row.runsAsking ?? 0) > 0;

function rowOpen(row: FleetRow): boolean {
  if (rowWaitsOnPerson(row)) return true;
  if (row.working || row.live || IN_FLIGHT.has(row.state)) return true;
  if (rowSettledOnOwnWork(row)) return true;
  if (row.state === "interrupted" && (row.crashResume === "pending" || row.crashResume === "resumed")) return true;
  return !SETTLED.has(row.state);
}

const ownMark = (row: FleetRow): string => {
  const ids = [...(row.shells ?? []).map((s, i) => `s${s.id ?? i}`), ...(row.watches ?? []).map((w, i) => `w${w.id ?? i}`)];
  return ids.length ? `+own${ids.join(".")}` : "";
};

export function rowMark(row: FleetRow): string {
  const landed = row.state === "done" && row.landed ? `+landed${row.landed.pr}` : "";
  const reply = !row.live && row.replySeq !== undefined ? `+r${row.replySeq}` : "";
  return `${row.state}${(row.runsAsking ?? 0) > 0 ? "+asking" : ""}${row.asking ? `?${row.asking.id}` : ""}${laneOpenTodos(row) ? "+todos" : ""}${landed}${ownMark(row)}${row.crashResume ? `~${row.crashResume}` : ""}${reply}`;
}

const REPLY_PART = /\+r\d+$/;
const replyPart = (mark: string | undefined): string | undefined => mark ? REPLY_PART.exec(mark)?.[0] : undefined;

export function sameMark(before: string | undefined, mark: string): boolean {
  if (before === undefined) return false;
  return before === mark || (!replyPart(before) && before === mark.replace(REPLY_PART, ""));
}

function markOpen(mark: string): boolean {
  const state = markState(mark);
  if (state === "needs_input" || mark.includes("+asking") || mark.includes("+own")) return true;
  if (IN_FLIGHT.has(state)) return true;
  if (state === "interrupted" && (mark.includes("~pending") || mark.includes("~resumed"))) return true;
  return !SETTLED.has(state);
}

interface FleetStep {

  lines: string[];

  events: WatchEvent[];
  marks: Map<string, string>;

  open: number;

  answers: number;
}

export function fleetStep(rows: FleetRow[], before: Map<string, string>, x: { machine?: string; complete?: boolean } = {}): FleetStep {
  const marks = new Map<string, string>();
  const events: WatchEvent[] = [];
  let open = 0;
  let answers = 0;
  for (const row of rows) {
    const prev = before.get(row.threadId);

    const mark = row.live ? `${rowMark(row)}${replyPart(prev) ?? ""}` : rowMark(row);
    marks.set(row.threadId, mark);
    if (sameMark(prev, mark)) {
      if (rowOpen(row)) open++;
      continue;
    }
    const replyTold = !!replyPart(mark) && replyPart(prev) === replyPart(mark);
    const askTold = !!row.asking && !!prev?.includes(`?${row.asking.id}`);
    const got = watchEvent(row.threadId, row, { runsAsking: row.runsAsking, askTold, resetsAt: row.resetsAt, machine: x.machine, replyTold });
    const ev = got ? { threadId: row.threadId, ...got } : null;
    if (rowWaitsOnPerson(row)) {
      open++;
      if (ev) { events.push(ev); answers++; }
      continue;
    }

    if (rowWaitsForPlan(row)) { open++; if (ev) events.push(ev); continue; }
    if (rowSettledOnOwnWork(row)) { open++; if (ev) { events.push(ev); if (ev.kind === "asks") answers++; } continue; }
    const going = rowOpen(row);
    if (going) open++;

    if (ev && (!going || ev.kind === "asks")) { events.push(ev); if (ev.kind === "asks") answers++; }
  }
  if (x.complete !== false) {
    for (const [id, mark] of before) {
      if (marks.has(id)) continue;
      if (markOpen(mark)) events.push(goneEvent(id, x.machine));
    }
  }
  return { lines: events.map(e => e.line), events, marks, open, answers };
}

const goneEvent = (id: string, machine?: string): WatchEvent =>
  ({ threadId: id, kind: "gone", line: `[act] ${machine ? `${machine}: ` : ""}${id} left the fleet (archived or deleted)`, ...(machine ? { machine } : {}) });

export function fleetSummary(rows: FleetRow[], machines = 1): string {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const state = laneOpenTodos(r) ? OPEN_TODOS : r.state;
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  const parts = SETTLED_ORDER.filter(s => counts.has(s)).map(s => `${counts.get(s)} ${s}`);
  const where = machines > 1 ? ` across ${machines} machines` : "";
  return `[act] fleet settled${where}: ${parts.join(", ")}`;
}

const markState = (mark: string): string => mark.split(/[+~?]/)[0] ?? mark;

export function fleetDeadline(rows: FleetRow[], moreMarks?: Iterable<string>): string {
  const counts = new Map<string, number>();
  const add = (state: string) => counts.set(state, (counts.get(state) ?? 0) + 1);
  for (const r of rows) if (rowOpen(r) || rowWaitsForPlan(r)) add(rowSettledOnOwnWork(r) ? "waiting on own work" : r.state);
  if (moreMarks) for (const mark of moreMarks) {
    const state = markState(mark);
    if (mark.includes("+asking")) add("asking");
    else if (state === "parked" || state === "interrupted" || markOpen(mark)) add(state);
  }
  const parts = [...counts.entries()].map(([s, n]) => `${n} ${s}`).join(", ");
  return `[act] fleet still working${parts ? ` (${parts})` : ""}. Arm the watcher again.`;
}

export function decodeFleetCursor(cursor: string): Map<string, string> | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Array.isArray(v)) return null;
    const out = new Map<string, string>();
    for (const p of v) {
      if (!Array.isArray(p) || typeof p[0] !== "string" || typeof p[1] !== "string") return null;
      out.set(p[0], p[1]);
    }
    return out;
  } catch { return null; }
}

export function offPageMarks(rows: FleetRow[], cursor: Map<string, string> | null): Map<string, string> | null {
  if (!cursor) return null;
  for (const r of rows) if (!cursor.has(r.threadId)) return null;
  const seen = new Set(rows.map(r => r.threadId));
  const off = new Map<string, string>();
  for (const [id, mark] of cursor) if (!seen.has(id)) off.set(id, mark);
  return off;
}

export function offPageNeedsDetail(off: Map<string, string>): string[] {
  const ids: string[] = [];
  for (const [id, mark] of off) {
    const state = markState(mark);
    if (state === "needs_input" || state === "interrupted" || state === "quota" || mark.includes("+asking")) ids.push(id);
  }
  return ids;
}

export function fleetPageSettled(rows: FleetRow[], complete: boolean, off: Map<string, string> | null): boolean {
  if (rows.some(row => rowWaitsForPlan(row) || rowOpen(row))) return false;
  if (complete) return true;
  if (!off) return false;
  for (const mark of off.values()) {
    const state = markState(mark);
    if (state === "parked" || state === "interrupted" || mark.includes("+asking") || markOpen(mark)) return false;
  }
  return true;
}

export function fleetSummaryRows(rows: FleetRow[], off?: Map<string, string> | null): FleetRow[] {
  if (!off?.size) return rows;
  const extra: FleetRow[] = [];
  for (const [threadId, mark] of off) extra.push({ threadId, state: markState(mark), live: false, working: false });
  return [...rows, ...extra];
}

const atId = (id: string, machine?: string) => `${machine ? `${machine}: ` : ""}${id} (${id})`;

export function offPageEvents(before: Map<string, string>, off: Map<string, string>, machine?: string): WatchEvent[] {
  const out: WatchEvent[] = [];
  for (const [id, mark] of off) {
    if (before.get(id) === mark) continue;
    const state = markState(mark);
    if (!state || state === "interrupted" || state === "parked" || markOpen(mark)) continue;
    out.push({ threadId: id, kind: state, line: `[act] ${atId(id, machine)} ${state}`, ...(machine ? { machine } : {}) });
  }
  return out;
}

export function offPageAnswerEvents(before: Map<string, string>, off: Map<string, string>, machine?: string): WatchEvent[] {
  const out: WatchEvent[] = [];
  const at = (id: string, kind: WatchKind, said: string) => out.push({ threadId: id, kind, line: `[act] ${atId(id, machine)} ${said}`, ...(machine ? { machine } : {}) });
  for (const [id, mark] of off) {
    if (before.get(id) === mark) continue;
    const state = markState(mark);
    if (state === "needs_input") at(id, "needs_input", "needs input");
    else if (mark.includes("+asking")) at(id, "workflow_asks", "workflow asks");
  }
  return out;
}

export function fleetGoneEvents(before: Map<string, string>, rows: FleetRow[], cursor: Map<string, string>, machine?: string): WatchEvent[] {
  const seen = new Set(rows.map(r => r.threadId));
  for (const id of cursor.keys()) seen.add(id);
  const out: WatchEvent[] = [];
  for (const [id, mark] of before) if (!seen.has(id) && markOpen(mark)) out.push(goneEvent(id, machine));
  return out;
}

export interface RunSnap {
  runId: string;
  name: string;

  state: string;

  asks: { title?: string }[];

  waiting?: { reason?: string; until?: number };

  agents?: { key: string; label: string; state: string; reason?: string; until?: number }[];
  error?: string | null;
  short?: { failed: number; notRun: string[] };
}

const RUN_ENDS = new Set(["completed", "failed", "stopped", "superseded"]);

interface RunStep {
  line: string | null;
  mark: string;

  exit: boolean;
}

function runMark(mark: string | null): { run: string; agents: Record<string, string> } | null {
  if (!mark) return null;
  try {
    const v: unknown = JSON.parse(mark);
    if (!Array.isArray(v) || v.length !== 5 || !v[4] || typeof v[4] !== "object") return null;
    return { run: JSON.stringify(v.slice(0, 4)), agents: v[4] as Record<string, string> };
  } catch { return null; }
}

function agentNews(snap: RunSnap, before: Record<string, string>): string[] {
  const news: string[] = [];
  for (const a of snap.agents ?? []) {
    if (before[a.key] === a.state) continue;
    const reason = a.reason?.slice(0, 160);
    if (a.state === "failed") news.push(`${a.label} failed${reason ? `: ${reason}` : ""}`);
    else if (a.state === "parked") news.push(`${a.label} parked${reason ? ` (${reason})` : ""}${a.until ? ` until ${isoMinute(a.until)}` : ""}`);
    else if (a.state === "waiting") news.push(`${a.label} held${reason ? ` (${reason})` : ""}${a.until ? ` until ${isoMinute(a.until)}` : ""}`);
  }
  return news;
}

export function runStep(snap: RunSnap, before: string | null, machine?: string): RunStep {
  const at = `${machine ? `${machine}: ` : ""}run ${snap.name || snap.runId} (${snap.runId})`;
  const agents: Record<string, string> = {};
  for (const a of snap.agents ?? []) agents[a.key] = a.state;
  const run = JSON.stringify([snap.state, snap.asks.length, snap.waiting?.reason ?? null, snap.waiting?.until ?? null]);
  const mark = `${run.slice(0, -1)},${JSON.stringify(agents)}]`;
  if (before !== null && mark === before) return { line: null, mark, exit: false };
  if (snap.asks.length > 0 || snap.state === "awaiting_approval") {
    const q = snap.asks[0]?.title?.trim();
    return { line: q ? `[act] ${at} asks: ${q}` : `[act] ${at} asks`, mark, exit: true };
  }
  if (RUN_ENDS.has(snap.state)) {
    const why = snap.state === "failed" && snap.error ? errTail(snap.error) : "";
    const s = snap.state === "completed" ? snap.short : undefined;
    const short = s ? ` short of its plan: ${[s.failed ? `${s.failed} failed` : "", s.notRun.length ? `${s.notRun.length} phase${s.notRun.length === 1 ? "" : "s"} not run` : ""].filter(Boolean).join(", ")}` : "";
    return { line: `[act] ${at} ${snap.state}${why}${short}`, mark, exit: true };
  }
  if (snap.state === "paused") return { line: `[act] ${at} paused`, mark, exit: true };
  const prev = runMark(before);
  const news = agentNews(snap, prev?.agents ?? {});
  if (snap.state === "waiting") {

    if (prev !== null && prev.run === run) {
      if (news.length) return { line: `[act] ${at}: ${news.join("; ")}`, mark, exit: false };
      return { line: null, mark, exit: false };
    }
    const why = snap.waiting?.reason ? `: ${snap.waiting.reason}` : "";
    const until = snap.waiting?.until ? ` until ${isoMinute(snap.waiting.until)}` : "";
    return { line: `[act] ${at} waiting${why}${until}`, mark, exit: false };
  }
  if (news.length) return { line: `[act] ${at}: ${news.join("; ")}`, mark, exit: false };
  return { line: null, mark, exit: false };
}

export const WATCH_MAX_MS = 29 * 60 * 1000;

export function deadlineLine(threadId: string): string {
  return `[act] ${threadId} still working. Arm the watcher again.`;
}

export function runDeadline(snap: RunSnap, machine?: string): string {
  return `[act] ${machine ? `${machine}: ` : ""}run ${snap.name || snap.runId} (${snap.runId}) still ${snap.state}. Arm the watcher again.`;
}

export function followDeadline(rows: FleetRow[], filters: string): string {
  const counts = new Map<string, number>();
  for (const r of rows) if (rowOpen(r) || rowWaitsForPlan(r)) { const s = rowSettledOnOwnWork(r) ? "waiting on own work" : r.state; counts.set(s, (counts.get(s) ?? 0) + 1); }
  const going = [...counts.entries()].map(([s, n]) => `${n} ${s}`).join(", ");
  return `[act] follow (${filters}) reached Monitor's 30 minute cap${going ? ` with ${going}` : ""}: arm the same command again (nothing it told is told twice), or add these filters to the plugin's monitor with --follow --add, which needs no arming.`;
}

const FOLLOW_RECENT_MS = 15 * 60_000;

export function primeNews(row: FleetRow, now: number): boolean {
  if (rowWaitsOnPerson(row)) return true;
  if (rowOpen(row)) return false;
  return typeof row.updatedAt === "number" && now - row.updatedAt <= FOLLOW_RECENT_MS;
}

export interface Follows { lanePrefixes: string[]; threads: string[]; machines?: string }

const followStrings = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((s): s is string => typeof s === "string" && s.trim() !== "").map(s => s.trim()))].slice(0, 40) : [];

export function followsOf(v: unknown): Follows {
  const o = v && typeof v === "object" ? v as Record<string, unknown> : {};
  const machines = typeof o.machines === "string" ? o.machines.trim() : "";
  return { lanePrefixes: followStrings(o.lanePrefixes), threads: followStrings(o.threads), ...(machines ? { machines } : {}) };
}

export function editFollows(prev: Follows, edit: { remove?: boolean; lanePrefixes: string[]; threads: string[]; machines?: string }): Follows {
  const merge = (a: string[], b: string[]) => edit.remove ? a.filter(x => !b.includes(x)) : [...new Set([...a, ...b])];
  const machines = edit.machines === undefined ? prev.machines : edit.remove ? undefined : edit.machines || undefined;
  return followsOf({ lanePrefixes: merge(prev.lanePrefixes, edit.lanePrefixes), threads: merge(prev.threads, edit.threads), machines });
}

export function followsLabel(f: Follows): string {
  const parts = [...f.lanePrefixes.map(p => `lane prefix ${p}`), ...(f.threads.length ? [`${f.threads.length} named chat${f.threads.length === 1 ? "" : "s"}`] : [])];
  return parts.length ? `${parts.join(", ")}${f.machines ? ` on ${f.machines === "*" ? "every machine" : f.machines}` : ""}` : "nothing";
}

export function unseen(cursor: string | null, line: string): boolean {
  return cursor !== line;
}
