#!/usr/bin/env bun

import { renderStatus, type MachineSnap, type ProviderSnap } from "../src/format.js";
import { localGet, readLocalLanes } from "../src/local.js";
import { LOCAL_APP_URL } from "../src/target.js";

const base = (process.env.ACT_URL ?? LOCAL_APP_URL).replace(/\/$/, "");
const health = await localGet(base, "/api/health", 1500);
if (!health) {
  console.log(`Local Act is not answering at ${base}. Use the act MCP tools (act_status, act_machines, act_usage, act_fleet) for the remote account.`);
  process.exit(0);
}

const [lanes, machinesBody, providersBody] = await Promise.all([
  readLocalLanes(base, 2500),
  localGet(base, "/api/network/machines", 2500),
  localGet(base, "/api/providers?refresh=none", 2500),
]);

const notes: string[] = [];
if (lanes === null) notes.push("Chats: the lanes read failed.");

const machines = machinesBody && typeof machinesBody === "object" && Array.isArray((machinesBody as { machines?: unknown }).machines)
  ? (machinesBody as { machines: MachineSnap[] }).machines
  : [];
if (!machinesBody) notes.push("Machines: not available from this app (signed out, or the network is off).");

const providers = providersBody && typeof providersBody === "object" && Array.isArray((providersBody as { providers?: unknown }).providers)
  ? (providersBody as { providers: ProviderSnap[] }).providers
  : [];
if (!providersBody) notes.push("Quotas: GET /api/providers failed.");

console.log(renderStatus({ app: base, lanes: lanes ?? [], machines, providers, notes }));
