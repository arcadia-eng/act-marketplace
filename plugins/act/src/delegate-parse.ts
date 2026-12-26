import { failure, localClient, unavailable } from "./local.js";

interface DelegateControls {
  model?: string;
  effort?: string;
  machine?: string;
  lane?: string;
  ephemeral: boolean;
  workspace: string;
}

type DelegateParseResult =
  | {
      ok: true;
      mode: "bridged" | "direct";
      background: boolean;
      controls: DelegateControls;
      brief: string;
    }
  | { ok: false; error: string };

type DelegatePlanResult =
  | {
      ok: true;
      mode: "bridged" | "direct";
      background: boolean;
      appUp?: boolean;
      monitorAllowed: boolean;
      fallbackReason?: string;
      controls: DelegateControls;
      brief: string;
    }
  | { ok: false; error: string };

const VALUE_FLAGS = new Set(["--model", "--effort", "--machine", "--lane", "--workspace"]);

function parseDelegateArgs(argv: readonly string[], cwd: string): DelegateParseResult {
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

export async function resolveDelegatePlan(argv: readonly string[], cwd: string): Promise<DelegatePlanResult> {
  const parsed = parseDelegateArgs(argv, cwd);
  if (!parsed.ok) return parsed;
  if (parsed.mode === "bridged") return { ...parsed, monitorAllowed: false };
  try {
    await (await localClient()).health();
    return { ...parsed, appUp: true, monitorAllowed: true };
  } catch (error) {
    if (!unavailable(error)) return { ok: false, error: failure(error) };
    return { ...parsed, mode: "bridged", monitorAllowed: false, fallbackReason: failure(error) };
  }
}
