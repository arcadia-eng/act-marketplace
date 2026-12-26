#!/usr/bin/env bun

import { runningSegment } from "../src/format.js";
import { readLocalLanes } from "../src/watch-cli/wire.js";
import { failure, localClient, unavailable } from "../src/local.js";

try {
  const lanes = await readLocalLanes(await localClient(), 800);
  const line = runningSegment(lanes);
  if (line) process.stdout.write(`${line}\n`);
} catch (error) {
  if (!unavailable(error)) console.error(failure(error));
}
