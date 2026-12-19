import { expect, test } from "bun:test";
import { checkCommitMessages, scanSecrets } from "./check-repo";

test("flags credential patterns", () => {
  const fakeToken = ["ACT_MCP_TOKEN", "abcdef1234567890abcdef"].join("=");
  expect(scanSecrets([{ path: "docs/a.md", content: fakeToken }]).length).toBe(1);
});

test("commit summaries reject secret values", () => {
  const msg = ["ACT_MCP_TOKEN", "a".repeat(20)].join("=");
  expect(checkCommitMessages([msg]).length).toBeGreaterThan(0);
});
