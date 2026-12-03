import { fstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { editFollows, followsLabel, followsOf, type Follows } from "../watch.js";
import { editing, emit, fleetish, follow, followFile, forever, lanePrefixes, machineFlag, machinesFlag, monitor, reachOf, removing, runId, threadIds } from "./cli.js";
import { watchSources } from "./fleet.js";
import { watchRun, watchThread } from "./single.js";
import { loadFollow, writeCursor } from "./state.js";

const FOLLOWS_POLL_MS = 3000;
const SESSION_POLL_MS = 10_000;

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: string }).code === "EPERM"; }
};

function endWithSession(): void {
  let piped = false;
  try { const st = fstatSync(0); piped = st.isFIFO() || st.isSocket(); } catch {}
  if (piped) void (async () => { for await (const _ of Bun.stdin.stream()) {} process.exit(0); })();
  const parent = process.ppid;
  const claude = Number(process.env.CLAUDE_PID) || 0;
  setInterval(() => { if (process.ppid !== parent || (claude > 1 && !alive(claude))) process.exit(0); }, SESSION_POLL_MS);
  for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(sig, () => process.exit(0));
}

const monitorsDir = () => join(dirname(followFile), "monitors");

function liveMonitors(): number[] {
  let names: string[] = [];
  try { names = readdirSync(monitorsDir()); } catch { return []; }
  return names.flatMap(n => {
    const pid = Number(n.replace(/\.json$/, ""));
    if (!Number.isInteger(pid) || pid <= 1) return [];
    if (alive(pid)) return [pid];
    rmSync(join(monitorsDir(), n), { force: true });
    return [];
  });
}

const noFollows = (): Follows => followsOf(null);
const followsNow = () => JSON.stringify(loadFollow(followFile).follows ?? noFollows());

async function followFromFile(): Promise<never> {
  const mine = join(monitorsDir(), `${process.pid}.json`);
  mkdirSync(monitorsDir(), { recursive: true });
  writeFileSync(mine, JSON.stringify({ pid: process.pid, claudePid: Number(process.env.CLAUDE_PID) || null, startedAt: Date.now() }));
  process.on("exit", () => rmSync(mine, { force: true }));
  for (;;) {
    const key = followsNow();
    const set = followsOf(JSON.parse(key));
    const ctrl = new AbortController();
    const poll = setInterval(() => { if (followsNow() !== key) ctrl.abort(); }, FOLLOWS_POLL_MS);
    if (set.lanePrefixes.length || set.threads.length) {
      await watchSources({ lanePrefixes: set.lanePrefixes, threadIds: set.threads, reach: reachOf(set.machines) }, ctrl.signal)
        .catch(e => console.error(`watch: ${e instanceof Error ? e.message : String(e)}`));
      if (!ctrl.signal.aborted) await Promise.race([Bun.sleep(30_000), new Promise(res => ctrl.signal.addEventListener("abort", res, { once: true }))]);
    } else await new Promise(res => ctrl.signal.addEventListener("abort", res, { once: true }));
    clearInterval(poll);
  }
}

function editFollowFile(entryPath: string): never {
  const reach = machinesFlag ?? machineFlag;
  const edit = { remove: removing, lanePrefixes, threads: threadIds, ...(reach !== null ? { machines: reach } : {}) };
  let want: Follows | null = null;
  for (let i = 0; i < 5; i++) {
    const file = loadFollow(followFile);
    if (want && JSON.stringify(file.follows ?? noFollows()) === JSON.stringify(want)) break;
    want = editFollows(file.follows ?? noFollows(), edit);
    writeCursor(followFile, JSON.stringify({ ...file, follows: want }));
    Bun.sleepSync(150);
  }
  emit(`[act] follow.json follows ${followsLabel(want!)}.`);
  const mons = liveMonitors();
  if (mons.length) emit(`[act] the monitor (pid ${mons.join(", ")}) takes it up within ${FOLLOWS_POLL_MS / 1000} s; nothing to arm.`);
  else emit(`[act] no monitor runs on this file (plugin monitors start only in interactive sessions): arm Monitor with persistent true and no timeout_ms on: sh "${join(dirname(entryPath), "bun.sh")}" "${entryPath}" --follow --forever --cursor "${followFile}"`);
  process.exit(0);
}

export async function main(entryPath: string): Promise<void> {
  if (forever) endWithSession();
  if (editing) editFollowFile(entryPath);
  else if (runId !== null) await watchRun();
  else if (monitor) await followFromFile();
  else if (fleetish || follow) await watchSources();
  else await watchThread();
}
