import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { checkCommitMessages, checkListingDiff, checkPublicOneLine, checkServerBump, scanSecrets, scanSuppressions } from "./check-repo";

describe("scanSecrets", () => {
  test("flags credential patterns and ignores test files", () => {
    const fakeToken = ["ACT_MCP_TOKEN", "abcdef1234567890abcdef"].join("=");
    expect(scanSecrets([{ path: "docs/a.md", content: fakeToken }]).length).toBe(1);
    expect(scanSecrets([{ path: "docs/a.test.ts", content: fakeToken }])).toEqual([]);
    expect(scanSecrets([{ path: "AGENTS.md", content: "Never paste ACT_MCP_TOKEN." }])).toEqual([]);
  });
});

describe("scanSuppressions", () => {
  test("flags type and lint suppressions in TypeScript files and ignores markdown", () => {
    const samples = [
      ["@" + "ts-ignore", "const a = 1;"].join("\n"),
      ["@" + "ts-expect-error", "const b = 1;"].join("\n"),
      ["// " + "eslint-" + "disable-next-line"].join(""),
      ["const x = y " + "as " + "any;"].join(""),
    ];
    for (const content of samples) {
      expect(scanSuppressions([{ path: "src/a.ts", content }]).length).toBe(1);
    }
    expect(scanSuppressions([{ path: "AGENTS.md", content: "@" + "ts-ignore" }])).toEqual([]);
  });
});

describe("PR diff rules", () => {
  test("rejects changing more than one listing in a single diff", () => {
    const before = JSON.stringify({ listings: [{ id: "a", version: "1.0.0" }, { id: "b", version: "1.0.0" }] });
    const oneChanged = JSON.stringify({ listings: [{ id: "a", version: "1.0.1" }, { id: "b", version: "1.0.0" }] });
    const twoChanged = JSON.stringify({ listings: [{ id: "a", version: "1.0.1" }, { id: "b", version: "1.0.1" }] });
    expect(checkListingDiff(before, oneChanged)).toEqual([]);
    expect(checkListingDiff(before, twoChanged).length).toBe(1);
  });

  test("requires package version bump when servers/act-mcp/src changes", () => {
    expect(checkServerBump(["servers/act-mcp/src/tools.ts"], "2.0.0", "2.0.0").length).toBe(1);
    expect(checkServerBump(["servers/act-mcp/src/tools.ts"], "2.0.0", "2.0.1")).toEqual([]);
    expect(checkServerBump(["servers/act-mcp/src/tools.test.ts"], "2.0.0", "2.0.0")).toEqual([]);
  });
});

describe("public one-line message rules", () => {
  test("accepts one line up to 72 characters for releases, tags, commits, and PR titles", () => {
    expect(checkPublicOneLine("release notes", "Boat plugin 1.0.0")).toEqual([]);
    expect(checkPublicOneLine("release notes", "Boat plugin 1.0.0\n")).toEqual([]);
    expect(checkPublicOneLine("tag message", "a".repeat(72))).toEqual([]);
    expect(checkPublicOneLine("PR title", "Boat plugin 1.0.0")).toEqual([]);
    expect(checkCommitMessages(["Boat plugin 1.0.0\n"])).toEqual([]);
  });

  test("rejects empty, over-72-character subjects, and bodies", () => {
    expect(checkPublicOneLine("release notes", "").length).toBe(1);
    expect(checkPublicOneLine("release notes", "   ").length).toBe(1);
    expect(checkPublicOneLine("release notes", "Line one\nLine two").length).toBe(1);
    expect(checkPublicOneLine("release notes", "a".repeat(73)).length).toBe(1);
    expect(checkPublicOneLine("tag message", "Line one\nLine two").length).toBe(1);
    expect(checkPublicOneLine("tag message", "a".repeat(73)).length).toBe(1);
    expect(checkPublicOneLine("PR title", "a".repeat(73)).length).toBe(1);
    expect(checkCommitMessages(["Short subject\n\nBody line"]).length).toBe(1);
    expect(checkCommitMessages([`${"a".repeat(81)}\n\nBody line 1\nBody line 2`]).length).toBe(2);
  });
});

test("commit summaries reject document references, line breaks and secret values", () => {
  for (const msg of ["Update PLAYBOOK.md", "See docs/notes.MDX", "Follow internal docs", "One\rTwo", "One\u2028Two",
    "Release\n\n- item\n- item", "Release\n\n", ["ACT_MCP_TOKEN", "a".repeat(20)].join("=")]) {
    expect(checkCommitMessages([msg]).length).toBeGreaterThan(0);
  }
  expect(checkCommitMessages(["act 0.1.70\r\n", "Update MCP request handling"])).toEqual([]);
});

test("--commit-msg enforces the public rule without printing the input", () => {
  const run = (message: string) => Bun.spawnSync([process.execPath, "scripts/check-repo.ts", "--commit-msg", message],
    { cwd: join(import.meta.dir, ".."), env: { ...process.env, GITHUB_EVENT_NAME: "pull_request" } });
  const result = run("Review PLAYBOOK.md");
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).not.toContain("PLAYBOOK");
  expect(run("Refresh listings").exitCode).toBe(0);
});

test("push checks include earlier commits in the same event", () => {
  const dir = mkdtempSync(join(tmpdir(), "push-"));
  try {
    const event = join(dir, "event.json");
    writeFileSync(event, JSON.stringify({ commits: [{ message: "Update GUIDE.md" }, { message: "Refresh listings" }] }));
    const result = Bun.spawnSync([process.execPath, "scripts/check-repo.ts"], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: event },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).not.toContain("GUIDE");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
