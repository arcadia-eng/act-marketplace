import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDelegateArgs, resolveDelegatePlan } from "./delegate-parse";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

describe("delegate argument parser", () => {
  test("extracts all flags and defaults workspace to cwd", () => {
    const res = parseDelegateArgs(
      ["--model", "gpt-6.2-sol", "--effort", "high", "--machine", "vps-1", "--lane", "fix-auth", "--ephemeral", "fix", "the", "login", "bug"],
      "/work/repo",
    );
    expect(res).toEqual({
      ok: true,
      mode: "bridged",
      background: false,
      controls: {
        model: "gpt-6.2-sol",
        effort: "high",
        machine: "vps-1",
        lane: "fix-auth",
        ephemeral: true,
        workspace: "/work/repo",
      },
      brief: "fix the login bug",
    });
  });

  test("rejects --background with --direct and empty briefs", () => {
    expect(parseDelegateArgs(["--background", "--direct", "run", "tests"], "/w")).toEqual({
      ok: false,
      error: "--background and --direct cannot be combined",
    });
    expect(parseDelegateArgs(["--ephemeral"], "/w")).toEqual({
      ok: false,
      error: "brief is required",
    });
    expect(parseDelegateArgs(["--model"], "/w")).toEqual({
      ok: false,
      error: "missing value for --model",
    });
  });

  test("downgrades --direct to bridged when local app is down", async () => {
    const down = await resolveDelegatePlan(["--direct", "audit", "diff"], "/w", {
      probe: async () => false,
    });
    expect(down).toMatchObject({
      ok: true,
      mode: "bridged",
      appUp: false,
      monitorAllowed: false,
      fallbackReason: "local_app_down",
      brief: "audit diff",
    });

    const up = await resolveDelegatePlan(["--direct", "audit", "diff"], "/w", {
      probe: async () => true,
    });
    expect(up).toMatchObject({
      ok: true,
      mode: "direct",
      appUp: true,
      monitorAllowed: true,
      brief: "audit diff",
    });
  });

  test("CLI exits 2 on invalid flags via bun.sh", () => {
    const proc = spawnSync("sh", [join(root, "scripts/bun.sh"), join(root, "scripts/delegate-parse.ts"), "--background", "--direct", "hi"], {
      encoding: "utf8",
    });
    expect(proc.status).toBe(2);
    expect(proc.stderr).toContain("--background and --direct cannot be combined");
  });
});
