import { probeApp } from "./local.js";
import { LOCAL_APP_URL } from "./target.js";

export interface DelegateControls {
  model?: string;
  effort?: string;
  machine?: string;
  lane?: string;
  ephemeral: boolean;
  workspace: string;
}

export type DelegateParseResult =
  | {
      ok: true;
      mode: "bridged" | "direct";
      background: boolean;
      controls: DelegateControls;
      brief: string;
    }
  | { ok: false; error: string };

export type DelegatePlanResult =
  | {
      ok: true;
      mode: "bridged" | "direct";
      background: boolean;
      appUp: boolean;
      monitorAllowed: boolean;
      fallbackReason?: "local_app_down";
      controls: DelegateControls;
      brief: string;
    }
  | { ok: false; error: string };

const VALUE_FLAGS = new Set(["--model", "--effort", "--machine", "--lane", "--workspace"]);

export function parseDelegateArgs(argv: readonly string[], cwd: string): DelegateParseResult {
  const controls: DelegateControls = { ephemeral: false, workspace: cwd };
  let background = false;
  let direct = false;
  const words: string[] = [];
  let endOfFlags = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!endOfFlags && arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return { ok: false, error: `missing value for ${arg}` };
      }
      i++;
      const key = arg.slice(2) as "model" | "effort" | "machine" | "lane" | "workspace";
      controls[key] = next;
      continue;
    }
    if (!endOfFlags && arg === "--ephemeral") {
      controls.ephemeral = true;
      continue;
    }
    if (!endOfFlags && arg === "--background") {
      background = true;
      continue;
    }
    if (!endOfFlags && arg === "--direct") {
      direct = true;
      continue;
    }
    if (!endOfFlags && arg.startsWith("-")) {
      return { ok: false, error: `unknown flag: ${arg}` };
    }
    words.push(arg);
  }

  if (background && direct) {
    return { ok: false, error: "--background and --direct cannot be combined" };
  }

  const brief = words.join(" ").trim();
  if (!brief) {
    return { ok: false, error: "brief is required" };
  }

  return {
    ok: true,
    mode: direct ? "direct" : "bridged",
    background,
    controls,
    brief,
  };
}

export async function resolveDelegatePlan(
  argv: readonly string[],
  cwd: string,
  opts: { base?: string; probe?: (base: string) => Promise<boolean> } = {},
): Promise<DelegatePlanResult> {
  const parsed = parseDelegateArgs(argv, cwd);
  if (!parsed.ok) return parsed;
  if (parsed.mode !== "direct") {
    return {
      ok: true,
      mode: "bridged",
      background: parsed.background,
      appUp: true,
      monitorAllowed: false,
      controls: parsed.controls,
      brief: parsed.brief,
    };
  }
  const base = (opts.base ?? LOCAL_APP_URL).replace(/\/$/, "");
  const probe = opts.probe ?? ((url: string) => probeApp(url));
  const appUp = await probe(base);
  if (!appUp) {
    return {
      ok: true,
      mode: "bridged",
      background: false,
      appUp: false,
      monitorAllowed: false,
      fallbackReason: "local_app_down",
      controls: parsed.controls,
      brief: parsed.brief,
    };
  }
  return {
    ok: true,
    mode: "direct",
    background: false,
    appUp: true,
    monitorAllowed: true,
    controls: parsed.controls,
    brief: parsed.brief,
  };
}
