import { failure } from "./local.js";
import type { MachineSnap, ProviderSnap } from "./rows.js";
import type { FleetRow } from "./watch.js";

const WORKING = new Set(["running", "needs_input", "background", "compacting", "restoring"]);

export function liveLanes(lanes: readonly FleetRow[]): FleetRow[] {
  return lanes.filter(l => l.working || WORKING.has(l.state));
}

export function runningSegment(lanes: readonly FleetRow[]): string {
  const live = liveLanes(lanes);
  if (!live.length) return "";
  const needs = live.filter(l => l.state === "needs_input").length;
  const base = `act ${live.length} running`;
  return needs ? `${base}, ${needs} need input` : base;
}

export function fleetLines(lanes: readonly FleetRow[]): string[] {
  const live = liveLanes(lanes);
  if (!live.length) return ["No Act chats are running."];
  return live.map(l => {
    const title = l.title?.trim() || l.threadId;
    const lane = l.lane ? ` lane ${l.lane}` : "";
    return `- ${title} (${l.threadId}) ${l.state}${lane}`;
  });
}

function machineLines(machines: readonly MachineSnap[]): string[] {
  if (!machines.length) return ["No machines reported."];
  return machines.map(m => {
    const here = m.current ? " (this machine)" : "";
    const detail = m.presenceDetail ? `: ${m.presenceDetail}` : "";
    return `- ${m.name}${here} ${m.presence}${detail}`;
  });
}

function quotaLines(providers: readonly ProviderSnap[]): string[] {
  if (!providers.length) return ["No provider state."];
  return providers.map(p => {
    const plan = p.plan ? ` ${p.plan}` : "";
    const windows = p.meters.map(m => {
      const label = m.label ?? "window";
      const left = typeof m.leftPercent === "number" ? `${Math.round(m.leftPercent)}% left` : "unread";
      return `${label} ${left}${m.exhausted ? " spent" : ""}`;
    });
    const meter = windows.length ? windows.join(", ") : (p.metered === false ? "unmetered" : "no windows");
    return `- ${p.name} (${p.id}) ${p.connection}${plan}: ${meter}`;
  });
}

interface StatusInput {
  app: string;
  lanes: PromiseSettledResult<readonly FleetRow[]>;
  machines: PromiseSettledResult<readonly MachineSnap[]>;
  providers: PromiseSettledResult<readonly ProviderSnap[]>;
}

function section<T>(result: PromiseSettledResult<T>, lines: (rows: T) => string[]) {
  return result.status === "fulfilled" ? lines(result.value) : [failure(result.reason)];
}

export function renderStatus(input: StatusInput): string {
  return [
    `Act at ${input.app}`,
    "",
    "Running",
    ...section(input.lanes, fleetLines),
    "",
    "Machines",
    ...section(input.machines, machineLines),
    "",
    "Quotas",
    ...section(input.providers, quotaLines),
  ].join("\n");
}
