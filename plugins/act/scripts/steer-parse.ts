#!/usr/bin/env bun

import { parseSteerArgs } from "../src/steer-parse.js";

const parsed = parseSteerArgs(process.argv.slice(2));
if (!parsed.ok) {
  console.error(parsed.error);
  process.exit(2);
}

console.log(JSON.stringify(parsed));
