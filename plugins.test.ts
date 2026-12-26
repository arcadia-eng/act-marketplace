import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { probeBridge } from "./plugins/act/src/local";

const root = dirname(fileURLToPath(import.meta.url));

describe("claude code marketplace", () => {
  test("worker frontmatter blocks Monitor and file/shell tools", () => {
    const worker = readFileSync(join(root, "plugins/act/agents/worker.md"), "utf8");
    const header = /^---\n([\s\S]*?)\n---\n/.exec(worker)![1]!;
    const fm = Bun.YAML.parse(header) as { disallowedTools: string };
    const disallowed = (fm.disallowedTools ?? "").split(",").map(s => s.trim());
    for (const tool of ["Write", "Edit", "NotebookEdit", "Agent", "Bash", "Read", "Grep", "Glob", "Monitor"]) {
      expect(disallowed).toContain(tool);
    }
  });
});

test("bridge discovery does not send the local session to the listener", async () => {
  const home = mkdtempSync(join(tmpdir(), "act-bridge-"));
  const priorHome = process.env.ACT_HOME;
  try {
    process.env.ACT_HOME = home;
    writeFileSync(join(home, "session.token"), randomBytes(32).toString("hex"), { mode: 0o600 });
    const requests: { url: string; credentials: boolean }[] = [];
    using bridge = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const credentials = request.headers.has("authorization") || request.headers.has("x-act-session");
        requests.push({ url: request.url, credentials });
        return Response.json({ service: "act-mcp" });
      },
    });
    expect(await probeBridge(bridge.url.origin)).toBe(true);
    expect(requests).toEqual([{ url: bridge.url.origin + "/health", credentials: false }]);
  } finally {
    if (priorHome === undefined) delete process.env.ACT_HOME;
    else process.env.ACT_HOME = priorHome;
    rmSync(home, { recursive: true, force: true });
  }
});
