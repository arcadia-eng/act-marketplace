import { deadlineLine, runDeadline, runStep, rowSettledOnOwnWork, rowWaitsForPlan, watchLine, type RunSnap } from "../watch.js";
import { base, cursorPath, deadline, emit, exitAtDeadline, resolveTargets, runId, threadId } from "./cli.js";
import { loadPersisted, readCursor, savePersisted, writeCursor } from "./state.js";
import { runSnapOf, snapOf, WAIT_S } from "./wire.js";
import { localClient } from "../local.js";

export async function watchRun(): Promise<void> {
  const run = runId!;
  const { targets, notes } = await resolveTargets();
  for (const n of notes) emit(`[act] ${n}`);
  const target = targets[0];
  if (!target) throw new Error(`No reachable machine for run ${run}.`);
  const machine = target.here ? undefined : target.label;
  const state = loadPersisted(cursorPath, JSON.stringify({ base, machine: target.id, run }));
  const runKey = `run:${run}`;
  let snap: RunSnap = { runId: run, name: "", state: "unknown", asks: [] };
  exitAtDeadline(() => runDeadline(snap, machine));
  let wait = 0;
  for (;;) {
    const since = state.cursors[runKey];
    const current = await target.client.workflowStatus(run, { wait, since });
    snap = runSnapOf(current);
    const out = runStep(snap, state.runs[run] ?? null, machine);
    state.runs[run] = out.mark;
    state.cursors[runKey] = current.cursor;
    savePersisted(cursorPath, state);
    if (out.line) emit(out.line);
    if (out.exit) return;
    wait = Math.max(1, Math.min(WAIT_S, Math.ceil((deadline - Date.now()) / 1000)));
  }
}

export async function watchThread(): Promise<void> {
  const thread = threadId!;
  exitAtDeadline(() => deadlineLine(thread));
  let cursor = readCursor(cursorPath);
  const client = await localClient(base);
  for await (const row of client.watchThread(thread)) {
    const lane = snapOf(row);
    const line = watchLine(thread, lane);
    if (!line || line === cursor) continue;
    emit(line);
    writeCursor(cursorPath, line);
    cursor = line;
    if (!rowWaitsForPlan(lane) && !rowSettledOnOwnWork(lane)) return;
  }
  throw new Error(`The Act event stream for ${thread} ended. Arm the watcher again.`);
}
