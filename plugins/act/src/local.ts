import { findBridge } from "./bridge-path.js";
import { isRow } from "./rows.js";

type Bridge = typeof import("../../../src/mcp/stdio.ts");
export type LocalClient = InstanceType<Bridge["ActClient"]>;

export class MissingCheckout extends Error {
  constructor() {
    super("Cannot find src/mcp/stdio.ts. Set ACT_ROOT to an Act checkout.");
  }
}

export function localBase(url = process.env.ACT_URL) {
  return url?.trim().replace(/\/$/, "") ?? "";
}

export async function localClient(base = localBase()): Promise<LocalClient> {
  const bridge = findBridge([process.env.ACT_ROOT ?? "", process.env.CLAUDE_PLUGIN_ROOT ?? "", import.meta.dir]);
  if (!bridge) throw new MissingCheckout();
  const { ActClient } = await import(bridge) as Bridge;
  return new ActClient(base || undefined);
}

export function unavailable(error: unknown) {
  if (error instanceof MissingCheckout) return true;
  if (!isRow(error) || !isRow(error.body)) return false;
  return error.body.code === "connection_failed" || error.body.operation === "connect" && error.body.code === "unavailable";
}

export function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function probeBridge(origin: string, ms = 400): Promise<boolean> {
  const response = await fetch(origin + "/health", { signal: AbortSignal.timeout(ms), redirect: "error" }).catch(error => {
    if (error.code === "ConnectionRefused" || error.code === "ECONNREFUSED" || error.name === "TimeoutError") return null;
    throw error;
  });
  if (!response) return false;
  if (!response.ok) throw new Error("Local MCP bridge returned HTTP " + response.status);
  const body: unknown = await response.json();
  if (!isRow(body) || body.service !== "act-mcp") throw new Error("Unrecognized local MCP bridge response.");
  return true;
}
