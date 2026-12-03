#!/usr/bin/env bun

import { fleetLines, liveLanes } from "../src/format.js";
import { readLocalLanes } from "../src/local.js";
import { LOCAL_APP_URL } from "../src/target.js";

try {
  const base = (process.env.ACT_URL ?? LOCAL_APP_URL).replace(/\/$/, "");
  const lanes = await readLocalLanes(base, 1500) ?? [];
  if (!liveLanes(lanes).length) process.exit(0);
  const text = ["Act work already running:", ...fleetLines(lanes)].join("\n");
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text },
  })}\n`);
} catch {
  process.exit(0);
}
