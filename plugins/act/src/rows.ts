import type { LocalClient } from "./local.js";

export const isRow = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export type ProviderSnap = Awaited<ReturnType<LocalClient["providerStates"]>>["providers"][number];
export type MachineSnap = Awaited<ReturnType<LocalClient["machines"]>>["machines"][number];
export type ModelSnap = Awaited<ReturnType<LocalClient["models"]>>["data"][number];
