#!/usr/bin/env bun

import { resolveDelegatePlan } from "../src/delegate-parse.js";
import { LOCAL_APP_URL } from "../src/target.js";

const plan = await resolveDelegatePlan(process.argv.slice(2), process.cwd(), {
  base: process.env.ACT_URL ?? LOCAL_APP_URL,
});

if (!plan.ok) {
  console.error(plan.error);
  process.exit(2);
}

console.log(JSON.stringify(plan));
