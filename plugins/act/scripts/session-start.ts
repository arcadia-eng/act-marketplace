#!/usr/bin/env bun

import { fleetLines, liveLanes } from "../src/format.js";
import { readLocalLanes } from "../src/watch-cli/wire.js";
import { failure, localClient, unavailable } from "../src/local.js";

try {
  const lanes = await readLocalLanes(await localClient(), 1500);
  if (!liveLanes(lanes).length) process.exit(0);
  const text = ["Act work already running:", ...fleetLines(lanes)].join("\n");
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text },
  })}\n`);
} catch (error) {
  if (!unavailable(error)) console.error(failure(error));
}
