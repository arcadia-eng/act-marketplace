import { CLIENT_HEADER, localFetch, localGet, probeApp } from "../local.js";
import { deadlineLine, runDeadline, runStep, rowSettledOnOwnWork, rowWaitsForPlan, takeSseEvents, unseen, watchLine, type RunSnap } from "../watch.js";
import { base, cursorPath, deadline, emit, machineFlag, resolveTargets, runId, threadId } from "./cli.js";
import { loadPersisted, readCursor, savePersisted, writeCursor } from "./state.js";
import { backoffMs, laneOf, read, READ_SLACK_MS, runSnapOf, WAIT_S, why } from "./wire.js";

export async function watchRun(): Promise<never> {
  const run = runId!;
  let api = base;
  let machine: string | undefined;
  if (machineFlag !== null) {
    const { targets, notes } = await resolveTargets();
    for (const n of notes) emit(`[act] ${n}`);
    const t = targets[0];
    if (!t) { emit(`[act] run ${run} could not be watched (${machineFlag} is not reachable).`); process.exit(0); }
    api = t.api;
    machine = t.here ? undefined : t.label;
  }
  const state = loadPersisted(cursorPath, JSON.stringify({ base: api, run }));
  const runKey = `run:${run}`;
  let mark: string | null = state.runs[run] ?? null;
  let since: string | undefined = state.cursors[runKey];
  let snap: RunSnap | null = null;
  const path = (waitS: number) =>
    `/api/workflows/${encodeURIComponent(run)}${waitS > 0 || since ? `?${new URLSearchParams({ ...(waitS > 0 ? { wait: String(waitS) } : {}), ...(since ? { since } : {}) })}` : ""}`;
  let first = await read(api, path(0));
  for (let misses = 1; !first.ok && first.timedOutS && Date.now() < deadline; misses++) {
    await Bun.sleep(backoffMs(misses));
    first = await read(api, path(0));
  }
  if (!first.ok) {
    emit(`[act] ${machine ? `${machine}: ` : ""}run ${run} could not be watched (${why(first)}).`);
    process.exit(0);
  }
  let parsed = runSnapOf(run, first.body);
  if (!parsed) {
    emit(`[act] ${machine ? `${machine}: ` : ""}run ${run} could not be read.`);
    process.exit(0);
  }
  for (;;) {
    since = parsed.cursor ?? since;
    const out = runStep(parsed.snap, mark, machine);
    mark = out.mark;
    snap = parsed.snap;
    state.runs[run] = mark;
    if (since !== undefined) state.cursors[runKey] = since;
    savePersisted(cursorPath, state);
    if (out.line) emit(out.line);
    if (out.exit) process.exit(0);
    const leftMs = deadline - Date.now();
    if (leftMs <= 0) {
      emit(runDeadline(snap ?? { runId: run, name: "", state: "unknown", asks: [] }, machine));
      process.exit(0);
    }
    const waitS = Math.max(1, Math.min(WAIT_S, Math.ceil(leftMs / 1000)));
    const started = Date.now();
    const o = await read(api, path(waitS), { waitS });
    if (o.ok) {
      const next = runSnapOf(run, o.body);
      if (next) {
        parsed = next;
        if (Date.now() - started < 1000) await Bun.sleep(1000);
        continue;
      }
    }
    await Bun.sleep(1000);
  }
}

export async function watchThread(): Promise<never> {
  const thread = threadId!;
  const cursor = readCursor(cursorPath);
  const emitUnseen = (l: string | null): boolean => {
    if (l === null || !unseen(cursor, l)) return false;
    emit(l);
    writeCursor(cursorPath, l);
    return true;
  };
  const lanesBody = await localGet(base, `/api/lanes?ids=${encodeURIComponent(thread)}`, READ_SLACK_MS);
  if (lanesBody === null && !(await probeApp(base, READ_SLACK_MS))) {
    console.error("use_bridged: local Act is not answering; use the bridged route instead.");
    process.exit(2);
  }
  const first = laneOf(lanesBody, thread);
  if (first && (rowWaitsForPlan(first) || rowSettledOnOwnWork(first))) emitUnseen(watchLine(thread, first));
  else if (emitUnseen(watchLine(thread, first))) process.exit(0);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(0, deadline - Date.now()));
  try {
    const res = await localFetch(`${base}/api/threads/${encodeURIComponent(thread)}/stream`, {
      headers: { [CLIENT_HEADER]: "mcp", accept: "text/event-stream" },
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) {
      emitUnseen(watchLine(thread, first) ?? `[act] ${thread} could not be watched (HTTP ${res.status}).`);
      process.exit(0);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      if (Date.now() >= deadline) {
        emitUnseen(deadlineLine(thread));
        break;
      }
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const taken = takeSseEvents(buf);
      buf = taken.rest;
      let settled = false;
      for (const ev of taken.events) {
        type Ev = { kind?: string; live?: boolean; item?: { type?: string; name?: string; status?: string } };
        let parsed: Ev | null = null;
        try { parsed = JSON.parse(ev.data) as Ev; } catch { continue; }
        const asked = parsed?.kind === "item" && parsed.item?.type === "result" && parsed.item.name === "AskParent" && parsed.item.status === "ok";
        if (!asked && (parsed?.kind !== "live" || parsed.live !== false)) continue;
        const lane = laneOf(await localGet(base, `/api/lanes?ids=${encodeURIComponent(thread)}`, READ_SLACK_MS), thread);
        if (lane && (rowWaitsForPlan(lane) || rowSettledOnOwnWork(lane))) { emitUnseen(watchLine(thread, lane)); continue; }
        if (emitUnseen(watchLine(thread, lane))) { settled = true; break; }
      }
      if (settled) break;
    }
  } catch {
    if (Date.now() >= deadline) emitUnseen(deadlineLine(thread));
  } finally {
    clearTimeout(timer);
  }
  process.exit(0);
}
