#!/usr/bin/env bun

import { renderStatus } from "../src/format.js";
import { failure, localBase, localClient, unavailable } from "../src/local.js";
import { readLocalLanes } from "../src/watch-cli/wire.js";

try {
  const client = await localClient();
  await client.health();
  const [lanes, machines, providers] = await Promise.allSettled([
    readLocalLanes(client, 2500),
    client.machines().then(r => r.machines),
    client.providerStates({ refresh: "none" }).then(r => r.providers),
  ]);
  console.log(renderStatus({ app: localBase() || "this machine", lanes, machines, providers }));
  if ([lanes, machines, providers].some(r => r.status === "rejected")) process.exitCode = 1;
} catch (error) {
  if (unavailable(error)) {
    console.log(`${failure(error)} Use the act MCP tools (act_status, act_machines, act_usage, act_fleet) for the remote account.`);
  } else {
    console.error(failure(error));
    process.exitCode = 1;
  }
}
