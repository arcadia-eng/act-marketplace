#!/usr/bin/env bun

import { runningSegment } from "../src/format.js";
import { readLocalLanes } from "../src/local.js";
import { LOCAL_APP_URL } from "../src/target.js";

try {
  const base = (process.env.ACT_URL ?? LOCAL_APP_URL).replace(/\/$/, "");
  const lanes = await readLocalLanes(base, 800) ?? [];
  const line = runningSegment(lanes);
  if (line) process.stdout.write(`${line}\n`);
} catch {
  /* a status line that throws is worse than a blank one */
}
process.exit(0);
