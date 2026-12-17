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
