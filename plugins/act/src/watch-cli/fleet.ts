import {
  decodeFleetCursor, fleetDeadline, fleetGoneEvents, fleetPageSettled, fleetStep, fleetSummary, fleetSummaryRows,
  followDeadline, followsLabel, offPageAnswerEvents, offPageEvents, offPageMarks, offPageNeedsDetail, primeNews, rowMark,
  rowWaitsForPlan, sameMark, type FleetRow, type WatchEvent,
} from "../watch.js";
import { base, cliReach, cursorPath, deadline, emit, emitEvent, follow, followFile, forever, lanePrefix, lanePrefixes, monitor, note, resolveTargets, threadIds, usage, type Reach } from "./cli.js";
import { loadFollow, loadPersisted, saveFollow, savePersisted } from "./state.js";
import { backoffMs, cursorRejected, fleetRowsOf, read, WAIT_S, why } from "./wire.js";

const DOWN_AFTER = 3;
const DETAIL_CAP = 400;
const DOWN_TELL_MS = 2 * 60_000;

type Filter = { lanePrefix: string } | { ids: string[] } | null;
const filterKey = (f: Filter) => f === null ? "all" : "lanePrefix" in f ? `prefix:${f.lanePrefix}` : `ids:${[...f.ids].sort().join(",")}`;
function withFilter(p: URLSearchParams, f: Filter): URLSearchParams {
  if (f && "lanePrefix" in f) p.set("lanePrefix", f.lanePrefix);
  else if (f) p.set("ids", f.ids.join(","));
  return p;
}

type Parsed = NonNullable<ReturnType<typeof fleetRowsOf>>;

async function hydrate(api: string, parsed: Parsed, f: Filter) {
  if (parsed.nextPage) {
    const rows = [...parsed.rows];
    let next = parsed.nextPage;
    const pages = new Set<string>();
    while (next && Date.now() < deadline && !pages.has(next)) {
      pages.add(next);
      const got = await read(api, `/api/lanes?${withFilter(new URLSearchParams({ limit: "200", page: next }), f)}`);
      const page = got.ok ? fleetRowsOf(got.body) : null;
      if (!page || page.cursorReset || page.cursor !== parsed.cursor) break;
      rows.push(...page.rows);
      next = page.nextPage ?? "";
    }
    return { rows, off: null, cursor: null, complete: !next && parsed.total !== null && rows.length >= parsed.total };
  }
  if (parsed.complete) return { rows: parsed.rows, off: null as Map<string, string> | null, cursor: null as Map<string, string> | null, complete: true };
  const cursor = parsed.cursor ? decodeFleetCursor(parsed.cursor) : null;
  const off0 = offPageMarks(parsed.rows, cursor);
  if (!off0 || !cursor || (parsed.total !== null && cursor.size < parsed.total))
    return { rows: parsed.rows, off: null, cursor: null, complete: false };
  const need = offPageNeedsDetail(off0);
  const rank = (id: string) => {
    const mark = off0.get(id) ?? "";
    const state = mark.split(/[+~?]/)[0] ?? mark;
    return state === "needs_input" || mark.includes("+asking") || state === "quota" ? 0 : 1;
  };
  const ids = [...need].sort((a, b) => rank(a) - rank(b)).slice(0, DETAIL_CAP);
  const extra: FleetRow[] = [];
  for (let i = 0; i < ids.length; i += 80) {
    const q = withFilter(new URLSearchParams({ limit: "200" }), f);
    q.set("ids", ids.slice(i, i + 80).join(","));
    const got = await read(api, `/api/lanes?${q}`);
    const page = got.ok ? fleetRowsOf(got.body) : null;
    if (!page) return { rows: [...parsed.rows, ...extra], off: offPageMarks([...parsed.rows, ...extra], cursor), cursor, complete: false };
    extra.push(...page.rows);
  }
  const rows = [...parsed.rows, ...extra];
  return { rows, off: offPageMarks(rows, cursor), cursor, complete: rows.length >= (parsed.total ?? Infinity) };
}

async function wholeReplies(api: string, rows: FleetRow[], before: Map<string, string>): Promise<FleetRow[]> {
  const ids = rows.filter(r => r.replyCut && !r.live && !sameMark(before.get(r.threadId), rowMark(r))).map(r => r.threadId);
  if (!ids.length) return rows;
  const whole = new Map<string, Pick<FleetRow, "lastReply" | "replySeq">>();
  for (let i = 0; i < ids.length; i += 40) {
    const got = await read(api, `/api/lanes?${new URLSearchParams({ limit: "200", ids: ids.slice(i, i + 40).join(",") })}`);
    for (const r of (got.ok ? fleetRowsOf(got.body)?.rows : null) ?? [])
      if (!r.replyCut && r.lastReply) whole.set(r.threadId, { lastReply: r.lastReply, ...(r.replySeq !== undefined ? { replySeq: r.replySeq } : {}) });
  }
  return rows.map(r => whole.has(r.threadId) ? { ...r, ...whole.get(r.threadId)!, replyCut: false } : r);
}

interface Spec { lanePrefixes: string[]; threadIds: string[]; reach: Reach }
const cliSpec: Spec = { lanePrefixes, threadIds, reach: cliReach };

const monitorNotes = new Set<string>();

export async function watchSources(spec: Spec = cliSpec, stop?: AbortSignal): Promise<void> {
  const { targets, notes } = await resolveTargets(spec.reach);
  if (stop?.aborted) return;
  for (const n of notes) if (!monitor || !monitorNotes.has(n)) { monitorNotes.add(n); note(`[act] ${n}`); }
  if (!targets.length) {
    if (!monitor) usage("no machine to watch");
    await Promise.race([Bun.sleep(60_000), new Promise(res => stop?.addEventListener("abort", res, { once: true }))]);
    return;
  }
  const prefixes = [...new Set(spec.lanePrefixes)];
  const ids = [...new Set(spec.threadIds)];
  const filters: Filter[] = follow
    ? [...prefixes.map(p => ({ lanePrefix: p })), ...(ids.length ? [{ ids }] : [])]
    : [lanePrefix !== null ? { lanePrefix } : null];
  const desc = followsLabel({ lanePrefixes: prefixes, threads: ids });
  const followPath = follow ? followFile : null;
  const batch = follow ? null : loadPersisted(cursorPath, JSON.stringify({ base, targets: targets.map(t => t.api), lanePrefix }));
  const file = followPath ? loadFollow(followPath) : null;
  const told: Record<string, Record<string, string>> = {};
  for (const [label, byId] of Object.entries(file?.told ?? {})) told[label] = { ...byId };
  const query = (f: Filter, waitS: number, since?: string) => {
    const p = withFilter(new URLSearchParams({ limit: "200" }), f);
    if (waitS > 0) p.set("wait", String(waitS));
    if (since) p.set("since", since);
    return `/api/lanes?${p.toString()}`;
  };
  const rt = targets.flatMap(t => filters.map(f => {
    const key = `${t.api} ${filterKey(f)}`;
    const kept = file?.sources[key];
    return {
      t, f, key,
      marks: new Map(Object.entries(batch ? batch.marks[t.label] ?? {} : kept?.marks ?? {})),
      cursor: (batch ? batch.cursors[t.label] : kept?.cursor) || undefined,
      fresh: !!file && !kept,
      rows: [] as FleetRow[],
      pageComplete: true,
      off: null as Map<string, string> | null,
      state: "ok" as "ok" | "retrying" | "down",
      primed: false,
      misses: 0,
      fails: 0,
      told: false,
      pause: 0,
      failingSince: 0,
    };
  }));
  const downTold = new Set<string>();
  type Source = (typeof rt)[number];
  const live = (r: Source) => r.state === "ok" && r.primed;
  const save = (r: Source) => {
    if (batch) {
      batch.cursors[r.t.label] = r.cursor ?? "";
      batch.marks[r.t.label] = Object.fromEntries(r.marks);
      return savePersisted(cursorPath, batch);
    }
    const mine = rt.filter(s => s.primed || !s.fresh).map(s => [s.key, { ...(s.cursor ? { cursor: s.cursor } : {}), marks: Object.fromEntries(s.marks), at: Date.now() }] as const);
    saveFollow(followPath!, Object.fromEntries(mine), told);
  };
  const step = async (r: Source, body: unknown) => {
    const parsed = fleetRowsOf(body);
    if (!parsed) return null;
    const hydrated = await hydrate(r.t.api, parsed, r.f);
    const machine = r.t.here ? undefined : r.t.label;
    let before = r.marks;
    if (r.fresh && !r.primed) {
      const now = Date.now();
      before = new Map([...hydrated.rows.filter(x => !primeNews(x, now)).map(x => [x.threadId, rowMark(x)] as const), ...(hydrated.off ?? [])]);
    }
    const whole = await wholeReplies(r.t.api, hydrated.rows, before);
    if (stop?.aborted) return null;
    const out = fleetStep(whole, before, { machine, complete: hydrated.complete });
    const answerExtra = hydrated.off ? offPageAnswerEvents(before, hydrated.off, machine) : [];
    let events = [
      ...out.events,
      ...(hydrated.off ? offPageEvents(before, hydrated.off, machine) : []),
      ...answerExtra,
      ...(hydrated.cursor ? fleetGoneEvents(before, hydrated.rows, hydrated.cursor, machine) : []),
    ];
    r.marks = new Map(out.marks);
    if (hydrated.off && hydrated.cursor) {
      for (const [id, mark] of hydrated.off) {
        const state = mark.split(/[+~?]/)[0] ?? mark;

        if (state === "interrupted") {
          const prev = before.get(id);
          if (prev?.startsWith("interrupted~")) r.marks.set(id, prev);
          continue;
        }
        r.marks.set(id, mark);
      }
      const seen = new Set([...hydrated.rows.map(x => x.threadId), ...hydrated.cursor.keys()]);
      for (const id of [...r.marks.keys()]) if (!seen.has(id)) r.marks.delete(id);
    }
    if (follow) {
      const byId = (told[r.t.label] ??= {});
      const markOf = (e: WatchEvent) => e.kind === "gone" ? "gone" : r.marks.get(e.threadId) ?? e.kind;
      events = events.filter(e => byId[e.threadId] !== markOf(e));
      for (const [id, mark] of r.marks) if (before.get(id) !== mark) byId[id] = mark;
      for (const e of events) byId[e.threadId] = markOf(e);
    }
    if (hydrated.complete || hydrated.cursor) r.cursor = parsed.cursor ?? r.cursor;
    r.rows = hydrated.rows;
    r.pageComplete = hydrated.complete;
    r.off = hydrated.off;
    r.primed = true;
    save(r);
    return { events, answers: out.answers + answerExtra.length };
  };
  const readOnce = async (r: Source) => {
    if (r.pause > 0) await Bun.sleep(r.pause);
    const hold = live(r);
    const waitS = hold ? Math.max(1, Math.min(WAIT_S, Math.ceil((deadline - Date.now()) / 1000))) : 0;
    const started = Date.now();
    const out = await read(r.t.api, query(r.f, waitS, r.cursor), { waitS, signal: stop });
    return { r, out, ms: Date.now() - started };
  };
  const pending = new Map(rt.map(r => [r, readOnce(r)] as const));
  const timeUp = forever ? new Promise<null>(() => {}) : Bun.sleep(Math.max(0, deadline - Date.now())).then(() => null);
  const halted = new Promise<"halt">(res => stop?.addEventListener("abort", () => res("halt"), { once: true }));
  let quietTold = false;
  for (;;) {
    const got = await Promise.race([timeUp, halted, ...pending.values()]);
    if (got === "halt") return;
    if (got === null) {
      if (follow) {
        emit(followDeadline(rt.flatMap(r => r.rows), desc));
        process.exit(0);
      }
      const more = rt.flatMap(r => [...(r.off?.values() ?? [])]);
      if (rt.some(r => live(r) && !r.pageComplete && r.off === null))
        emit("[act] part of the fleet was cut off this read and could not be judged.");
      emit(fleetDeadline(rt.flatMap(r => r.rows), more));
      process.exit(0);
    }
    const { r, out: o, ms } = got;
    const name = r.t.here ? "this machine" : r.t.label;
    if (cursorRejected(o) && r.cursor) {

      r.cursor = undefined;
      save(r);
      pending.set(r, readOnce(r));
      continue;
    }
    const wasDown = r.state === "down";
    const out = o.ok ? await step(r, o.body) : null;
    if (stop?.aborted) return;
    if (!out) {
      r.misses++;
      r.fails = o.ok || o.timedOutS ? 0 : r.fails + 1;
      r.pause = backoffMs(r.misses);
      r.failingSince ||= Date.now();
      if (forever) {
        if (r.fails >= DOWN_AFTER) r.state = "down";
        else if (r.state !== "down") r.state = "retrying";
        if (!downTold.has(r.t.api) && Date.now() - r.failingSince >= DOWN_TELL_MS) {
          downTold.add(r.t.api);
          note(`[act] ${name} has not answered for ${Math.round((Date.now() - r.failingSince) / 60_000)} min (${why(o)}); still following and retrying, nothing to arm again`);
        }
      } else if (r.state !== "down" && r.fails >= DOWN_AFTER) {
        r.state = "down";
        note(`[act] ${name} stopped answering (${why(o)}), not watched until it answers again`);
      } else if (r.state !== "down") {
        r.state = "retrying";
        if (!r.told) note(`[act] ${name} ${o.ok ? "answered nothing readable" : o.timedOutS ? `is slow (${why(o)})` : `did not answer (${why(o)})`}, still watched; trying again`);
      }
      r.told = true;
    } else {
      if (wasDown && !forever) note(`[act] ${name} answers again, watched again`);
      downTold.delete(r.t.api);
      Object.assign(r, { state: "ok", misses: 0, fails: 0, told: false, failingSince: 0 });
      for (const e of out.events) emitEvent(e);
      if (!follow && out.answers > 0) process.exit(0);
      r.pause = ms < 1000 ? 1000 : 0;
    }
    if (follow) {
      if (!quietTold && !forever && rt.every(x => live(x) && x.rows.length === 0 && x.pageComplete)) {
        note(`[act] follow: nothing matches ${desc} yet; still following`);
        quietTold = true;
      }
      pending.set(r, readOnce(r));
      continue;
    }
    if (rt.every(x => x.state === "down")) {
      emit("[act] fleet could not be watched (no machine answered).");
      process.exit(0);
    }
    if (rt.every(x => live(x) && x.rows.length === 0 && x.pageComplete)) {
      emit(`[act] fleet: no chats to watch${lanePrefix !== null ? ` under lane prefix ${lanePrefix}` : ""}.`);
      process.exit(0);
    }

    if (rt.every(x => live(x) && fleetPageSettled(x.rows, x.pageComplete, x.off) && !x.rows.some(rowWaitsForPlan))) {
      emit(fleetSummary(rt.flatMap(x => fleetSummaryRows(x.rows, x.pageComplete ? null : x.off)), rt.length));
      process.exit(0);
    }
    pending.set(r, readOnce(r));
  }
}
