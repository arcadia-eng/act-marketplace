#!/usr/bin/env bun

import type { ProviderSnap } from "../src/format.js";
import { localGet } from "../src/local.js";
import { pickModel, type ModelCandidate } from "../src/pick-model.js";
import { LOCAL_APP_URL } from "../src/target.js";

const argv = process.argv.slice(2);
const trivial = argv.includes("--trivial");
const urlIdx = argv.indexOf("--url");
const refreshIdx = argv.indexOf("--refresh");
const base = ((urlIdx >= 0 ? argv[urlIdx + 1] : undefined) ?? process.env.ACT_URL ?? LOCAL_APP_URL).replace(/\/$/, "");
const refresh = (refreshIdx >= 0 ? argv[refreshIdx + 1] : undefined) ?? "force";

const [providersBody, modelsBody] = await Promise.all([
  localGet(base, `/api/providers?refresh=${encodeURIComponent(refresh)}`, 5000),
  localGet(base, "/api/models", 5000),
]);

if (!providersBody || typeof providersBody !== "object") {
  console.error("Failed to read /api/providers from local Act.");
  process.exit(1);
}

const providers = Array.isArray((providersBody as { providers?: unknown }).providers)
  ? (providersBody as { providers: ProviderSnap[] }).providers
  : [];

const models = modelsBody && typeof modelsBody === "object" && Array.isArray((modelsBody as { data?: unknown }).data)
  ? (modelsBody as { data: ModelCandidate[] }).data
  : [];

const picked = pickModel(providers, models, { trivial });
if (!picked) {
  console.error("No runnable model with open quota found.");
  process.exit(1);
}

console.log(JSON.stringify(picked));
