import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ENTRY = join("src", "mcp", "stdio.ts");

export function findBridge(starts: readonly string[], limit = 8): string | null {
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
