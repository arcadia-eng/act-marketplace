#!/usr/bin/env bun

import { resolveDelegatePlan } from "../src/delegate-parse.js";

const plan = await resolveDelegatePlan(process.argv.slice(2), process.cwd());

if (!plan.ok) {
  console.error(plan.error);
  process.exit(2);
}

console.log(JSON.stringify(plan));
