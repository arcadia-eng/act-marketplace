#!/usr/bin/env bun

import { localBase, localClient, failure } from "../src/local.js";
import { pickModel } from "../src/pick-model.js";
import { parseArgs } from "node:util";

try {
  const { values } = parseArgs({ options: {
    trivial: { type: "boolean" }, url: { type: "string" }, refresh: { type: "string", default: "force" },
  } });
  const { refresh, trivial } = values;
  if (refresh !== "none" && refresh !== "stale" && refresh !== "force") throw new Error("Invalid refresh mode.");
  const client = await localClient(localBase(values.url));
  const { providers } = await client.providerStates({ refresh });
  const { data } = await client.models();
  const picked = pickModel(providers, data, { trivial });
  if (!picked) throw new Error("No runnable model with open quota found.");
  console.log(JSON.stringify(picked));
} catch (error) {
  console.error(failure(error));
  process.exitCode = 1;
}
