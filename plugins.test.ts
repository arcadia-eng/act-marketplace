import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { localFetch } from "./plugins/act/src/local";

const root = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
const market = read(".claude-plugin/marketplace.json") as {
  name: string;
  plugins: { name: string; source: string; version: string }[];
};

describe("claude code marketplace", () => {
  test("every entry resolves to a plugin with the same name and version", () => {
    expect(market.plugins.length).toBeGreaterThan(0);
    for (const entry of market.plugins) {
      expect(entry.source).toBe(`./plugins/${entry.name}`);
      const manifest = join(entry.source, ".claude-plugin", "plugin.json");
      const plugin = read(manifest) as { name: string; version: string };
      expect(plugin.name).toBe(entry.name);
      expect(plugin.version).toBe(entry.version);
    }
  });

  test("the act plugin starts its MCP server through the Bun launcher", () => {
    const mcp = read("plugins/act/.mcp.json") as { mcpServers: Record<string, { command: string; args: string[] }> };
    expect(mcp.mcpServers.act?.args[0]).toBe("${CLAUDE_PLUGIN_ROOT}/scripts/bun.sh");
    expect(existsSync(join(root, "plugins/act/scripts/bun.sh"))).toBe(true);
  });

  test("worker frontmatter blocks Monitor and file/shell tools", () => {
    const worker = readFileSync(join(root, "plugins/act/agents/worker.md"), "utf8");
    const header = /^---\n([\s\S]*?)\n---\n/.exec(worker)![1]!;
    const fm = Bun.YAML.parse(header) as { disallowedTools: string };
    const disallowed = (fm.disallowedTools ?? "").split(",").map(s => s.trim());
    for (const tool of ["Write", "Edit", "NotebookEdit", "Agent", "Bash", "Read", "Grep", "Glob", "Monitor"]) {
      expect(disallowed).toContain(tool);
    }
  });

  test("plugin instructions never send a raw session header", () => {
    for (const mdPath of new Bun.Glob("plugins/act/**/*.md").scanSync({ cwd: root, absolute: true })) {
      const body = readFileSync(mdPath, "utf8");
      expect(body).not.toMatch(/x-act-session(?!-proof|-answer)/);
    }
  });
});

test("the local client signs the exact request and rejects an unverified answer", async () => {
  const home = mkdtempSync(join(tmpdir(), "act-proof-"));
  const secret = "local-test-key";
  try {
    writeFileSync(join(home, "local-session.key"), secret);
    const digest = createHash("sha256").update(secret).digest();
    let signed = false;
    const fetchFn = (async (_url, init) => {
      const proof = new Headers(init?.headers).get("x-act-session-proof");
      const [at, nonce, mac] = proof?.split(".") ?? [];
      const hash = createHash("sha256").update("payload").digest("base64url");
      signed = mac === createHmac("sha256", digest)
        .update(["act-session/1", "localhost:1", "POST", "/check?q=1", at, nonce, hash].join("\n"))
        .digest("base64url");
      return new Response("{}", { headers: { "x-act-session-answer": "A".repeat(43) } });
    }) as typeof fetch;
    await expect(localFetch("http://localhost:1/check?q=1", { method: "POST", body: "payload" },
      { env: { ACT_HOME: home }, fetchFn })).rejects.toThrow();
    expect(signed).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
