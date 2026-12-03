import { CLIENT_HEADER, HOLD_HEADER, sessionHeaders } from "../local.js";
import type { FleetRow, LaneSnap, RunSnap } from "../watch.js";

export const WAIT_S = 55;
export const READ_SLACK_MS = 60_000;
export const backoffMs = (misses: number) => Math.min(30_000, 1000 * 2 ** Math.min(misses, 5));

function snapOf(row: Record<string, unknown>): LaneSnap | null {
  if (typeof row.state !== "string") return null;
  const asked = row.question && typeof row.question === "object" ? row.question as { title?: unknown; kind?: unknown } : undefined;
  const question = asked?.title;
  const reply = row.lastReply && typeof row.lastReply === "object" ? row.lastReply as { text?: unknown; truncated?: unknown; seq?: unknown } : null;
  const parked = parkedOf(row.parked);
  const openTodos = openTodosOf(row.openTodos);
  const landed = landedOf(row.landed);
  const shells = shellsOf(row.shells);
  const watches = watchesOf(row.watches);
  return {
    state: row.state,
    live: row.live === true,
    working: row.working === true,
    ...(typeof row.title === "string" ? { title: row.title } : {}),
    ...(typeof question === "string" ? { question } : {}),
    ...(asked?.kind === "handoff" ? { handoff: true } : {}),
    ...(typeof reply?.text === "string" ? { lastReply: reply.text, ...(reply.truncated === true ? { replyCut: true } : {}) } : {}),
    ...(typeof reply?.seq === "number" ? { replySeq: reply.seq } : {}),
    ...(typeof row.lastStopReason === "string" ? { lastStopReason: row.lastStopReason } : {}),
    ...(openTodos ? { openTodos } : {}),
    ...(shells ? { shells } : {}),
    ...(watches ? { watches } : {}),
    ...(parked ? { parked } : {}),
    ...(landed ? { landed } : {}),
    ...(typeof row.lane === "string" && row.lane ? { lane: row.lane } : {}),
    ...(typeof row.updatedAt === "number" ? { updatedAt: row.updatedAt } : {}),
    ...askingOf(row.asking),
  };
}

function askingOf(v: unknown): Pick<LaneSnap, "asking"> {
  if (!v || typeof v !== "object") return {};
  const a = v as { id?: unknown; question?: unknown; options?: unknown; to?: { kind?: unknown; name?: unknown } };
  if (typeof a.id !== "string" || typeof a.question !== "string") return {};
  const options = Array.isArray(a.options) ? a.options.filter((o): o is string => typeof o === "string") : [];
  const to = a.to && typeof a.to.kind === "string" && typeof a.to.name === "string" ? { kind: a.to.kind, name: a.to.name } : undefined;
  return { asking: { id: a.id, question: a.question, ...(options.length ? { options } : {}), ...(to ? { to } : {}) } };
}

export function laneOf(body: unknown, threadId: string): LaneSnap | null {
  if (!body || typeof body !== "object") return null;
  const lanes = (body as { lanes?: unknown }).lanes;
  if (!Array.isArray(lanes)) return null;
  const row = lanes.find(l => !!l && typeof l === "object" && (l as { threadId?: string }).threadId === threadId) as Record<string, unknown> | undefined;
  return row ? snapOf(row) : null;
}

function landedOf(v: unknown): LaneSnap["landed"] | undefined {
  if (!v || typeof v !== "object") return undefined;
  const l = v as { pr?: unknown; merge?: unknown; at?: unknown };
  if (typeof l.pr !== "number") return undefined;
  return { pr: l.pr, ...(typeof l.merge === "string" ? { merge: l.merge } : {}), ...(typeof l.at === "number" ? { at: l.at } : {}) };
}

function parkedOf(v: unknown): LaneSnap["parked"] | undefined {
  if (!v || typeof v !== "object") return undefined;
  const p = v as { until?: unknown; model?: unknown };
  return { ...(typeof p.until === "number" ? { until: p.until } : {}), ...(typeof p.model === "string" ? { model: p.model } : {}) };
}

function shellsOf(v: unknown): LaneSnap["shells"] {
  if (!Array.isArray(v)) return undefined;
  const out = v.flatMap(s => {
    if (!s || typeof s !== "object") return [];
    const o = s as { id?: unknown; command?: unknown };
    return [{ ...(typeof o.id === "number" || typeof o.id === "string" ? { id: o.id } : {}), ...(typeof o.command === "string" ? { command: o.command } : {}) }];
  });
  return out.length ? out : undefined;
}

function watchesOf(v: unknown): LaneSnap["watches"] {
  if (!Array.isArray(v)) return undefined;
  const out = v.flatMap(s => {
    if (!s || typeof s !== "object") return [];
    const o = s as { id?: unknown; title?: unknown; until?: unknown };
    return [{
      ...(typeof o.id === "number" || typeof o.id === "string" ? { id: o.id } : {}),
      ...(typeof o.title === "string" ? { title: o.title } : {}),
      ...(typeof o.until === "number" ? { until: o.until } : {}),
    }];
  });
  return out.length ? out : undefined;
}

function openTodosOf(v: unknown): LaneSnap["openTodos"] {
  if (!v || typeof v !== "object") return undefined;
  const o = v as { count?: unknown; lastLine?: unknown };
  return typeof o.count === "number" ? { count: o.count, lastLine: typeof o.lastLine === "string" ? o.lastLine : "" } : undefined;
}

type Read = { ok: true; body: unknown } | { ok: false; status: number; timedOutS?: number; error?: string; detail?: string };

export async function read(api: string, path: string, o: { waitS?: number; signal?: AbortSignal } = {}): Promise<Read> {
  const waitS = o.waitS ?? 0;
  const ms = waitS * 1000 + READ_SLACK_MS;
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, ms);
  const abortWith = () => ctrl.abort();
  o.signal?.addEventListener("abort", abortWith, { once: true });
  try {
    const res = await fetch(`${api}${path}`, {
      headers: {
        [CLIENT_HEADER]: "mcp",
        accept: "application/json",
        ...sessionHeaders(api),
        ...(waitS > 0 ? { [HOLD_HEADER]: String(waitS) } : {}),
      },
      signal: ctrl.signal,
    });
    if (!res.ok) return { ok: false, status: res.status, detail: await res.text().then(t => t.slice(0, 300)).catch(() => "") };
    return { ok: true, body: await res.json().catch(() => null) };
  } catch (e) {
    if (timedOut) return { ok: false, status: 0, timedOutS: Math.round(ms / 1000) };
    const code = e && typeof e === "object" && "code" in e && typeof e.code === "string" ? e.code : null;
    return { ok: false, status: 0, error: code ?? (e instanceof Error ? e.message : "no connection") };
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", abortWith);
  }
}

export const why = (o: Read) =>
  o.ok ? "" : o.status ? `HTTP ${o.status}` : o.timedOutS ? `no answer in ${o.timedOutS} s` : `unreachable: ${o.error ?? "no connection"}`;

export const cursorRejected = (o: Read) => !o.ok && o.status === 400 && /cursor/i.test(o.detail ?? "");

export function fleetRowsOf(body: unknown): { rows: FleetRow[]; cursor?: string; nextPage?: string; cursorReset?: boolean; total: number | null; complete: boolean } | null {
  if (!body || typeof body !== "object") return null;
  const lanes = (body as { lanes?: unknown }).lanes;
  if (!Array.isArray(lanes)) return null;
  const rows: FleetRow[] = [];
  for (const l of lanes) {
    if (!l || typeof l !== "object") continue;
    const r = l as Record<string, unknown>;
    const snap = snapOf(r);
    if (typeof r.threadId !== "string" || !snap) continue;
    const resetsAt = r.error && typeof r.error === "object" ? (r.error as { resetsAt?: unknown }).resetsAt : undefined;
    rows.push({
      ...snap,
      threadId: r.threadId,
      ...(typeof r.runsAsking === "number" && r.runsAsking > 0 ? { runsAsking: r.runsAsking } : {}),
      ...(typeof r.crashResume === "string" ? { crashResume: r.crashResume } : {}),
      ...(typeof resetsAt === "number" ? { resetsAt } : {}),
    });
  }
  const b = body as { cursor?: unknown; total?: unknown; nextPage?: unknown; cursorReset?: boolean };
  const total = typeof b.total === "number" ? b.total : null;
  return {
    rows,
    ...(typeof b.cursor === "string" ? { cursor: b.cursor } : {}),
    ...(typeof b.nextPage === "string" ? { nextPage: b.nextPage } : {}),
    ...(b.cursorReset ? { cursorReset: true } : {}),
    total,
    complete: total !== null && total <= rows.length,
  };
}

function shortOf(v: unknown): Pick<RunSnap, "short"> {
  if (!v || typeof v !== "object") return {};
  const f = v as { agentsFailed?: unknown; phasesNotRun?: unknown };
  const failed = typeof f.agentsFailed === "number" ? f.agentsFailed : 0;
  const notRun = Array.isArray(f.phasesNotRun) ? f.phasesNotRun.filter((p): p is string => typeof p === "string") : [];
  return failed || notRun.length ? { short: { failed, notRun } } : {};
}

export function runSnapOf(runId: string, body: unknown): { snap: RunSnap; cursor?: string } | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const view = b.view && typeof b.view === "object" ? b.view as Record<string, unknown> : null;
  const run = b.run && typeof b.run === "object" ? b.run as Record<string, unknown> : null;
  if (!view || typeof view.state !== "string") return null;
  const asks = Array.isArray(b.asks)
    ? (b.asks as unknown[]).map(a => {
      const title = a && typeof a === "object" && typeof (a as { title?: unknown }).title === "string" ? (a as { title: string }).title : undefined;
      return title ? { title } : {};
    })
    : [];
  const w = view.waiting && typeof view.waiting === "object" ? view.waiting as { reason?: unknown; until?: unknown } : undefined;
  const agents = Array.isArray(view.calls)
    ? view.calls.flatMap(c => {
      if (!c || typeof c !== "object") return [];
      const a = c as { key?: unknown; label?: unknown; state?: unknown; reason?: unknown; until?: unknown };
      if (typeof a.key !== "string" || typeof a.state !== "string") return [];
      return [{
        key: a.key,
        label: typeof a.label === "string" && a.label ? a.label : a.key,
        state: a.state,
        ...(typeof a.reason === "string" ? { reason: a.reason.slice(0, 200) } : {}),
        ...(typeof a.until === "number" ? { until: a.until } : {}),
      }];
    })
    : [];
  return {
    snap: {
      runId: typeof run?.id === "string" ? run.id : runId,
      name: typeof run?.name === "string" ? run.name : "",
      state: view.state,
      asks,
      agents,
      ...(w
        ? {
          waiting: {
            ...(typeof w.reason === "string" ? { reason: w.reason } : {}),
            ...(typeof w.until === "number" ? { until: w.until } : {}),
          },
        }
        : {}),
      ...(typeof run?.error === "string" ? { error: run.error } : {}),
      ...shortOf(b.fellShort),
    },
    ...(typeof b.cursor === "string" ? { cursor: b.cursor } : {}),
  };
}
