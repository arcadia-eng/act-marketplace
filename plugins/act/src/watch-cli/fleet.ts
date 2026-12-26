import {
  fleetDeadline, fleetSettled, fleetStep, fleetSummary, followDeadline, followsLabel, primeNews, rowMark,
  type FleetRow, type WatchEvent,
} from "../watch.js";
import { base, cliReach, cursorPath, deadline, emit, emitEvent, exitAtDeadline, follow, followFile, forever, lanePrefix, lanePrefixes, note, resolveTargets, threadIds, usage, type Reach } from "./cli.js";
import { loadFollow, loadPersisted, saveFollow, savePersisted } from "./state.js";
import { backoffMs, fleetRowsOf, pause, WAIT_S } from "./wire.js";
import { failure, unavailable } from "../local.js";

const DOWN_AFTER = 3;
const DOWN_TELL_MS = 2 * 60_000;

type Filter = { lanePrefix: string } | { ids: string[] } | null;
const filterKey = (f: Filter) => f === null ? "all" : "lanePrefix" in f ? `prefix:${f.lanePrefix}` : `ids:${[...f.ids].sort().join(",")}`;

type Parsed = ReturnType<typeof fleetRowsOf>;

interface Spec { lanePrefixes: string[]; threadIds: string[]; reach: Reach }
const cliSpec: Spec = { lanePrefixes, threadIds, reach: cliReach };

const monitorNotes = new Set<string>();

export async function watchSources(spec: Spec = cliSpec, stop?: AbortSignal): Promise<void> {
  let report = () => "[act] Still looking up machines. Arm the watcher again.";
  exitAtDeadline(() => report());
  let current = await resolveTargets(spec.reach, stop);
  while (!stop?.aborted) {
    const { targets, notes } = current;
    for (const n of notes) if (!forever || !monitorNotes.has(n)) { monitorNotes.add(n); note(`[act] ${n}`); }
    if (!forever || (!spec.reach.machine && !spec.reach.machines)) {
      if (!targets.length) usage("no machine to watch");
      return watchTargets(spec, targets, fn => { report = fn; }, stop);
    }
    const ctrl = new AbortController();
    const signal = stop ? AbortSignal.any([ctrl.signal, stop]) : ctrl.signal;
    const refresh = async () => {
      do {
        await pause(60_000, signal);
        if (signal.aborted) return;
        current = await resolveTargets(spec.reach, signal);
      } while (!signal.aborted && current.targets.length === targets.length && current.targets.every((t, i) => t.id === targets[i]!.id && t.label === targets[i]!.label));
    };
    try {
      if (targets.length) await Promise.race([refresh(), watchTargets(spec, targets, undefined, signal)]);
      else await refresh();
    } finally {
      ctrl.abort();
    }
  }
}

async function watchTargets(spec: Spec, targets: Awaited<ReturnType<typeof resolveTargets>>["targets"], onReport?: (report: () => string) => void, stop?: AbortSignal) {
  const prefixes = [...new Set(spec.lanePrefixes)];
  const ids = [...new Set(spec.threadIds)];
  const filters: Filter[] = follow
    ? [...prefixes.map(p => ({ lanePrefix: p })), ...(ids.length ? [{ ids }] : [])]
    : [lanePrefix !== null ? { lanePrefix } : null];
  const desc = followsLabel({ lanePrefixes: prefixes, threads: ids });
  const followPath = follow ? followFile : null;
  const batch = follow ? null : loadPersisted(cursorPath, JSON.stringify({ base, targets: targets.map(t => t.id), lanePrefix }));
  const file = followPath ? loadFollow(followPath) : null;
  const told: Record<string, Record<string, string>> = {};
  for (const [label, byId] of Object.entries(file?.told ?? {})) told[label] = { ...byId };
  const rt = targets.flatMap(t => filters.map(f => {
    const key = `${base} ${t.id} ${filterKey(f)}`;
    const kept = file?.sources[key];
    return {
      t, f, key,
      marks: new Map(Object.entries(batch ? batch.marks[t.label] ?? {} : kept?.marks ?? {})),
      cursor: (batch ? batch.cursors[t.label] : kept?.cursor) || undefined,
      fresh: !!file && !kept,
      rows: [] as FleetRow[],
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
  const step = (r: Source, { rows, cursor }: Parsed) => {
    const machine = r.t.here ? undefined : r.t.label;
    let before = r.marks;
    if (r.fresh && !r.primed) {
      const now = Date.now();
      before = new Map(rows.filter(x => !primeNews(x, now)).map(x => [x.threadId, rowMark(x)] as const));
    }
    const out = fleetStep(rows, before, machine);
    let events = out.events;
    r.marks = out.marks;
    if (follow) {
      const byId = (told[r.t.label] ??= {});
      const markOf = (e: WatchEvent) => e.kind === "gone" ? "gone" : r.marks.get(e.threadId) ?? e.kind;
      events = events.filter(e => byId[e.threadId] !== markOf(e));
      for (const [id, mark] of r.marks) if (before.get(id) !== mark) byId[id] = mark;
      for (const e of events) byId[e.threadId] = markOf(e);
    }
    r.cursor = cursor;
    r.rows = rows;
    r.primed = true;
    save(r);
    return { events, answers: out.answers };
  };
  const readOnce = async (r: Source) => {
    if (r.pause > 0) await pause(r.pause, stop);
    if (stop?.aborted) return null;
    const hold = live(r);
    const waitS = hold ? Math.max(1, Math.min(WAIT_S, Math.ceil((deadline - Date.now()) / 1000))) : 0;
    const started = Date.now();
    try {
      const result = await r.t.client.lanes({ ...r.f, wait: waitS, since: r.cursor }, stop);
      return { r, parsed: fleetRowsOf(result), ms: Date.now() - started };
    } catch (error) {
      if (stop?.aborted) return null;
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      if (!timedOut && !unavailable(error)) throw error;
      return { r, error: failure(error), timedOut, ms: Date.now() - started };
    }
  };
  const pending = new Map(rt.map(r => [r, readOnce(r)] as const));
  onReport?.(() => {
    const rows = rt.flatMap(r => r.rows);
    if (follow) return followDeadline(rows, desc);
    return fleetDeadline(rows);
  });
  let quietTold = false;
  for (;;) {
    const got = await Promise.race(pending.values());
    if (!got || stop?.aborted) return;
    const { r, parsed, ms } = got;
    const name = r.t.here ? "this machine" : r.t.label;
    const wasDown = r.state === "down";
    const out = parsed && step(r, parsed);
    if (stop?.aborted) return;
    if (!out) {
      r.misses++;
      r.fails = got.timedOut ? 0 : r.fails + 1;
      r.pause = backoffMs(r.misses);
      r.failingSince ||= Date.now();
      if (forever) {
        if (r.fails >= DOWN_AFTER) r.state = "down";
        else if (r.state !== "down") r.state = "retrying";
        if (!downTold.has(r.t.id) && Date.now() - r.failingSince >= DOWN_TELL_MS) {
          downTold.add(r.t.id);
          note(`[act] ${name} has not answered for ${Math.round((Date.now() - r.failingSince) / 60_000)} min (${got.error}); still following and retrying, nothing to arm again`);
        }
      } else if (r.state !== "down" && r.fails >= DOWN_AFTER) {
        r.state = "down";
        note(`[act] ${name} stopped answering (${got.error}), not watched until it answers again`);
      } else if (r.state !== "down") {
        r.state = "retrying";
        if (!r.told) note(`[act] ${name} ${got.timedOut ? `is slow (${got.error})` : `did not answer (${got.error})`}, still watched; trying again`);
      }
      r.told = true;
    } else {
      if (wasDown && !forever) note(`[act] ${name} answers again, watched again`);
      downTold.delete(r.t.id);
      Object.assign(r, { state: "ok", misses: 0, fails: 0, told: false, failingSince: 0 });
      for (const e of out.events) emitEvent(e);
      if (!follow && out.answers > 0) process.exit(0);
      r.pause = ms < 1000 ? 1000 : 0;
    }
    if (follow) {
      if (!quietTold && !forever && rt.every(x => live(x) && x.rows.length === 0)) {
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
    if (rt.every(x => live(x) && x.rows.length === 0)) {
      emit(`[act] fleet: no chats to watch${lanePrefix !== null ? ` under lane prefix ${lanePrefix}` : ""}.`);
      process.exit(0);
    }

    if (rt.every(x => live(x) && fleetSettled(x.rows))) {
      emit(fleetSummary(rt.flatMap(x => x.rows), rt.length));
      process.exit(0);
    }
    pending.set(r, readOnce(r));
  }
}
