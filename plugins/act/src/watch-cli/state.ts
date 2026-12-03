import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { followsOf, type Follows } from "../watch.js";

export function readCursor(path: string | null): string | null {
  if (!path) return null;
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

export function writeCursor(path: string | null, line: string) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, line);
  renameSync(tmp, path);
}

interface Persisted { v: 2; scope: string; cursors: Record<string, string>; marks: Record<string, Record<string, string>>; runs: Record<string, string> }

export function loadPersisted(path: string | null, scope: string): Persisted {
  if (!path) return { v: 2, scope, cursors: {}, marks: {}, runs: {} };
  try {
    const p = JSON.parse(readFileSync(path, "utf8")) as Partial<Persisted>;
    if (p && p.v === 2 && p.scope === scope) {
      return {
        v: 2, scope,
        cursors: p.cursors && typeof p.cursors === "object" ? p.cursors : {},
        marks: p.marks && typeof p.marks === "object" ? p.marks : {},
        runs: p.runs && typeof p.runs === "object" ? p.runs : {},
      };
    }
  } catch {}
  return { v: 2, scope, cursors: {}, marks: {}, runs: {} };
}

export function savePersisted(path: string | null, state: Persisted) {
  if (!path) return;
  writeCursor(path, JSON.stringify(state));
}

interface FollowSource { cursor?: string; marks: Record<string, string>; at: number }
interface FollowFile { v: 3; sources: Record<string, FollowSource>; told: Record<string, Record<string, string>>; follows?: Follows }
const FOLLOW_KEEP_MS = 7 * 24 * 3600_000;

export function loadFollow(path: string): FollowFile {
  try {
    const p = JSON.parse(readFileSync(path, "utf8")) as Partial<FollowFile>;
    if (p?.v === 3 && p.sources && typeof p.sources === "object") {
      return { v: 3, sources: p.sources, told: p.told && typeof p.told === "object" ? p.told : {}, ...(p.follows ? { follows: followsOf(p.follows) } : {}) };
    }
  } catch {}
  return { v: 3, sources: {}, told: {} };
}

export function saveFollow(path: string, mine: Record<string, FollowSource>, told: Record<string, Record<string, string>>, now = Date.now()) {
  const file = loadFollow(path);
  Object.assign(file.sources, mine);
  for (const [k, s] of Object.entries(file.sources)) if (now - (s.at ?? 0) > FOLLOW_KEEP_MS) delete file.sources[k];
  for (const [label, byId] of Object.entries(told)) file.told[label] = { ...file.told[label], ...byId };
  const live = new Set(Object.values(file.sources).flatMap(s => Object.keys(s.marks ?? {})));
  for (const byId of Object.values(file.told)) for (const id of Object.keys(byId)) if (!live.has(id)) delete byId[id];
  writeCursor(path, JSON.stringify(file));
}
