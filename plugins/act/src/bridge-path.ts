import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const ENTRY = join("src", "mcp", "stdio.ts");

function findStdioEntry(starts: readonly string[], limit = 8): string | null {
  const seen = new Set<string>();
  for (const start of starts) {
    if (!start.trim()) continue;
    let dir = resolve(start);
    for (let i = 0; i < limit; i++) {
      if (seen.has(dir)) break;
      seen.add(dir);
      const candidate = join(dir, ENTRY);
      if (existsSync(candidate)) return candidate;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

export interface Bridge { entry: string; bun: string }

function installedRoots(home = homedir()): { root: string; bun: string }[] {
  const app = (base: string) => {
    const root = join(base, "Act.app", "Contents", "Resources", "app.asar.unpacked", "snapshot");
    return { root, bun: join(root, "bin", "bun") };
  };
  return [
    app("/Applications"),
    app(join(home, "Applications")),
    { root: join(home, ".act", "cli", "current"), bun: join(home, ".act", "cli", "bun", "bin", "bun") },
  ];
}

export function findBridge(starts: readonly string[], installed = installedRoots()): Bridge | null {
  const fromCheckout = findStdioEntry(starts);
  if (fromCheckout) return { entry: fromCheckout, bun: "bun" };
  for (const i of installed) {
    const entry = join(i.root, ENTRY);
    if (existsSync(entry)) return { entry, bun: existsSync(i.bun) ? i.bun : "bun" };
  }
  return null;
}
