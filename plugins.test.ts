import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
const market = read(".claude-plugin/marketplace.json") as {
  name: string;
  plugins: { name: string; source: string; version: string }[];
};

function parseFrontmatter(text: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) return {};
  const out: Record<string, string> = {};
  for (const line of m[1]!.split("\n")) {
    const idx = line.indexOf(":");
    if (idx > 0) out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

function collectMarkdown(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectMarkdown(p));
    else if (entry.name.endsWith(".md")) out.push(p);
  }
  return out;
}

describe("claude code marketplace", () => {
  test("every entry resolves to a plugin with the same name and version", () => {
    expect(market.plugins.length).toBeGreaterThan(0);
    for (const entry of market.plugins) {
      expect(entry.source).toBe(`./plugins/${entry.name}`);
      const manifest = join(entry.source, ".claude-plugin", "plugin.json");
      expect(existsSync(join(root, manifest))).toBe(true);
      const plugin = read(manifest) as { name: string; version: string; description?: string };
      expect(plugin.name).toBe(entry.name);
      expect(plugin.version).toBe(entry.version);
      expect(plugin.description).toContain("HTTP bridge");
    }
  });

  test("the act plugin starts its MCP server through the Bun launcher", () => {
    const mcp = read("plugins/act/.mcp.json") as { mcpServers: Record<string, { command: string; args: string[] }> };
    expect(mcp.mcpServers.act?.args[0]).toBe("${CLAUDE_PLUGIN_ROOT}/scripts/bun.sh");
    expect(existsSync(join(root, "plugins/act/scripts/bun.sh"))).toBe(true);
  });

  test("worker frontmatter blocks Monitor and file/shell tools", () => {
    const fm = parseFrontmatter(readFileSync(join(root, "plugins/act/agents/worker.md"), "utf8"));
    const disallowed = (fm.disallowedTools ?? "").split(",").map(s => s.trim());
    for (const tool of ["Write", "Edit", "NotebookEdit", "Agent", "Bash", "Read", "Grep", "Glob", "Monitor"]) {
      expect(disallowed).toContain(tool);
    }
  });

  test("hooks, monitors, commands, and skills stay valid and free of known prose defects", () => {
    const hooks = read("plugins/act/hooks/hooks.json") as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    const hookCmd = JSON.stringify(hooks);
    expect(hookCmd).toContain("session-start.ts");
    expect(existsSync(join(root, "plugins/act/scripts/session-start.ts"))).toBe(true);

    const monitors = read("plugins/act/monitors/monitors.json") as { command: string }[];
    expect(monitors.some(m => m.command.includes("watch.ts"))).toBe(true);
    expect(existsSync(join(root, "plugins/act/scripts/watch.ts"))).toBe(true);

    for (const file of readdirSync(join(root, "plugins/act/commands"))) {
      const fm = parseFrontmatter(readFileSync(join(root, "plugins/act/commands", file), "utf8"));
      expect(fm.description).toBeTruthy();
    }
    for (const dir of readdirSync(join(root, "plugins/act/skills"))) {
      const fm = parseFrontmatter(readFileSync(join(root, "plugins/act/skills", dir, "SKILL.md"), "utf8"));
      expect(fm.name).toBe(dir);
      expect(fm.description).toBeTruthy();
    }
    for (const mdPath of collectMarkdown(join(root, "plugins/act"))) {
      const body = readFileSync(mdPath, "utf8");
      expect(body).not.toMatch(/x-act-session(?!-proof|-answer)/);
      expect(body).not.toContain("lane.lastReply.text");
    }
  });
});
