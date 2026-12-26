#!/usr/bin/env bun

import { fstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { failure, unavailable } from "../src/local.js";
import { writePrivateFile } from "../src/private-file.js";
import { editFollows, followsLabel, followsOf, type Follows } from "../src/watch.js";
import { pause } from "../src/watch-cli/wire.js";
import { editing, emit, fleetish, follow, followFile, forever, lanePrefixes, machineFlag, machinesFlag, monitor, reachOf, removing, runId, threadIds } from "../src/watch-cli/cli.js";
import { watchSources } from "../src/watch-cli/fleet.js";
import { watchRun, watchThread } from "../src/watch-cli/single.js";
import { loadFollow, writeCursor } from "../src/watch-cli/state.js";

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
  if (parent <= 1) process.exit(0);
  const claude = Number(process.env.CLAUDE_PID) || 0;
  setInterval(() => { if (process.ppid !== parent || (claude > 1 && !alive(claude))) process.exit(0); }, SESSION_POLL_MS);
  for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(sig, () => process.exit(0));
}

const monitorsDir = join(dirname(followFile), "monitors");
const cursor = basename(followFile);

function liveMonitors(): number[] {
  let names: string[] = [];
  try { names = readdirSync(monitorsDir); } catch { return []; }
  return names.flatMap(n => {
    const pid = Number(n.replace(/\.json$/, ""));
    if (!Number.isInteger(pid) || pid <= 1) return [];
    const file = join(monitorsDir, n);
    if (alive(pid)) {
      try { return JSON.parse(readFileSync(file, "utf8")).cursor === cursor ? [pid] : []; }
      catch { return []; }
    }
    rmSync(file, { force: true });
    return [];
  });
}

const noFollows = (): Follows => followsOf(null);
const followsNow = () => JSON.stringify(loadFollow(followFile).follows ?? noFollows());

async function followFromFile(): Promise<never> {
  const mine = join(monitorsDir, `${process.pid}.json`);
  writePrivateFile(mine, JSON.stringify({ cursor, pid: process.pid, claudePid: Number(process.env.CLAUDE_PID) || null, startedAt: Date.now() }));
  process.on("exit", () => rmSync(mine, { force: true }));
  for (;;) {
    const key = followsNow();
    const set = followsOf(JSON.parse(key));
    const ctrl = new AbortController();
    const poll = setInterval(() => { if (followsNow() !== key) ctrl.abort(); }, FOLLOWS_POLL_MS);
    try {
      if (set.lanePrefixes.length || set.threads.length) {
        await watchSources({ lanePrefixes: set.lanePrefixes, threadIds: set.threads, reach: reachOf(set.machines) }, ctrl.signal);
      } else {
        await new Promise(resolve => ctrl.signal.addEventListener("abort", resolve, { once: true }));
      }
    } catch (e) {
      if (ctrl.signal.aborted) continue;
      console.error(`watch: ${failure(e)}`);
      await pause(30_000, ctrl.signal);
    } finally {
      clearInterval(poll);
      ctrl.abort();
    }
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

try {
  if (forever) endWithSession();
  if (editing) editFollowFile(import.meta.path);
  else if (runId !== null) await watchRun();
  else if (monitor) await followFromFile();
  else if (fleetish || follow) await watchSources();
  else await watchThread();
} catch (error) {
  if (unavailable(error)) {
    console.error(`use_bridged: ${failure(error)} Use the bridged route instead.`);
    process.exit(2);
  }
  console.error(`watch: ${failure(error)}`);
  process.exit(1);
}
