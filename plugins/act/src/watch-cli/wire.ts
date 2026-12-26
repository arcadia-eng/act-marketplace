import { setTimeout as sleep } from "node:timers/promises";
import type { LocalClient } from "../local.js";
import type { FleetRow, RunSnap } from "../watch.js";

export const WAIT_S = 55;
export const READ_SLACK_MS = 60_000;
export const backoffMs = (misses: number) => Math.min(30_000, 1000 * 2 ** Math.min(misses, 5));

export async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await sleep(ms, undefined, { signal });
  } catch (e) {
    if (!signal?.aborted) throw e;
  }
}

type Fleet = Awaited<ReturnType<LocalClient["lanes"]>>;

export function snapOf(row: Fleet["lanes"][number]): FleetRow {
  const { threadId, title, state, live, working, question, lastReply, lastStopReason, openTodos, shells, watches,
    parked, landed, lane, updatedAt, asking, runsAsking, crashResume, error } = row;
  return {
    threadId, title, state, live, working, lastStopReason, openTodos, shells, watches, parked, updatedAt,
    runsAsking, crashResume, asking, resetsAt: error?.resetsAt,
    lane: lane ?? undefined,
    question: question?.title,
    handoff: question?.kind === "handoff",
    lastReply: lastReply?.text,
    replySeq: lastReply?.seq,
    ...(landed?.pr !== undefined ? { landed: { ...landed, pr: landed.pr } } : {}),
  };
}

export async function readLocalLanes(client: LocalClient, ms: number) {
  return fleetRowsOf(await client.lanes({}, AbortSignal.timeout(ms))).rows;
}

export function fleetRowsOf({ lanes, total, cursor, nextPage }: Fleet) {
  if (lanes.length !== total || nextPage) throw new Error("Act returned an incomplete fleet.");
  return { rows: lanes.map(snapOf), cursor };
}

export function runSnapOf({ run, view, asks }: Awaited<ReturnType<LocalClient["workflowStatus"]>>): RunSnap {
  const failed = view.calls.filter(c => c.state === "failed").length;
  const notRun = view.phases.filter(p => p.total > 0 && p.done === 0).map(p => p.title);
  return {
    runId: run.id, name: run.name, state: view.state, asks, waiting: view.waiting, error: run.error,
    ...(failed || notRun.length ? { short: { failed, notRun } } : {}),
    agents: view.calls.map(({ key, label, state, reason, until }) => ({ key, label, state, reason, until })),
  };
}
