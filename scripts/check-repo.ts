import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const SECRET_PATTERNS: { name: string; re: RegExp }[] = [
  { name: "private key block", re: /-----BEGIN (?:RSA|EC|OPENSSH|PGP|DSA|PRIVATE) KEY-----/ },
  { name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/ },
  { name: "ACT_MCP_TOKEN assignment", re: /\bACT_MCP_TOKEN\s*=\s*["']?[A-Za-z0-9._-]{16,}["']?/ },
  { name: "API key prefix", re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b/ },
];

const SUPPRESSION_PATTERNS: { name: string; re: RegExp }[] = [
  { name: "@" + "ts-ignore", re: new RegExp("@" + "ts-ignore\\b") },
  { name: "@" + "ts-expect-error", re: new RegExp("@" + "ts-expect-error\\b") },
  { name: "eslint-" + "disable", re: new RegExp("eslint-" + "disable\\b") },
  { name: "as " + "any", re: new RegExp("\\bas\\s+" + "any\\b") },
];

export function scanSuppressions(files: { path: string; content: string }[]): string[] {
  const findings: string[] = [];
  for (const file of files) {
    if (!/\.(?:ts|tsx)$/.test(file.path)) continue;
    const lines = file.content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      for (const p of SUPPRESSION_PATTERNS) {
        if (p.re.test(line)) {
          findings.push(`${file.path}:${i + 1}: banned suppression ${p.name}`);
        }
      }
    }
  }
  return findings;
}

export function scanSecrets(files: { path: string; content: string }[]): string[] {
  const findings: string[] = [];
  for (const file of files) {
    if (file.path.endsWith(".test.ts")) continue;
    const lines = file.content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      for (const p of SECRET_PATTERNS) {
        if (p.re.test(line)) {
          findings.push(`${file.path}:${i + 1}: matched ${p.name}`);
        }
      }
    }
  }
  return findings;
}

export interface ListingEntry {
  id: string;
  [key: string]: unknown;
}

export function checkListingDiff(beforeRaw: string, afterRaw: string): string[] {
  if (beforeRaw === afterRaw) return [];
  const before = (JSON.parse(beforeRaw) as { listings: ListingEntry[] }).listings;
  const after = (JSON.parse(afterRaw) as { listings: ListingEntry[] }).listings;
  const beforeMap = new Map(before.map(l => [l.id, JSON.stringify(l)]));
  const afterMap = new Map(after.map(l => [l.id, JSON.stringify(l)]));
  const changed = new Set<string>();
  for (const [id, json] of afterMap) {
    if (beforeMap.get(id) !== json) changed.add(id);
  }
  for (const id of beforeMap.keys()) {
    if (!afterMap.has(id)) changed.add(id);
  }
  if (changed.size > 1) {
    return [`listings.json changed ${changed.size} entries (${[...changed].join(", ")}); max 1 per PR`];
  }
  return [];
}

export function checkServerBump(changedFiles: readonly string[], beforeVersion: string, afterVersion: string): string[] {
  const touchedServer = changedFiles.some(
    f => f.startsWith("servers/act-mcp/src/") && !f.endsWith(".test.ts"),
  );
  if (touchedServer && beforeVersion === afterVersion) {
    return [`servers/act-mcp/src changed without bumping servers/act-mcp/package.json version (${afterVersion})`];
  }
  return [];
}

export function checkPublicOneLine(label: "release notes" | "tag message", raw: string): string[] {
  const trimmed = raw.replace(/\r?\n$/, "");
  if (trimmed.trim().length === 0) {
    return [`${label} must be a non-empty single line`];
  }
  if (/[\r\n]/.test(trimmed)) {
    return [`${label} must be a single line (no line breaks)`];
  }
  if ([...trimmed].length > 72) {
    return [`${label} exceeds 72 characters (${[...trimmed].length})`];
  }
  return [];
}

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const tracked = git(["ls-files", "--cached", "--others", "--exclude-standard"]).trim().split("\n").filter(Boolean);
  const files = tracked
    .filter(p => existsSync(join(root, p)) && !p.endsWith(".ico") && !p.endsWith(".png") && !p.endsWith(".jpg"))
    .map(p => ({ path: p, content: readFileSync(join(root, p), "utf8") }));
  const errors = [...scanSecrets(files), ...scanSuppressions(files)];

  const notesIdx = argv.indexOf("--release-notes");
  if (notesIdx >= 0) {
    const text = argv[notesIdx + 1];
    if (text === undefined) {
      console.error("Usage: bun scripts/check-repo.ts --release-notes <text>");
      process.exit(2);
    }
    errors.push(...checkPublicOneLine("release notes", text));
  }
  const tagIdx = argv.indexOf("--tag-message");
  if (tagIdx >= 0) {
    const text = argv[tagIdx + 1];
    if (text === undefined) {
      console.error("Usage: bun scripts/check-repo.ts --tag-message <text>");
      process.exit(2);
    }
    errors.push(...checkPublicOneLine("tag message", text));
  }

  const prIdx = argv.indexOf("--pr-diff");
  if (prIdx >= 0) {
    const base = argv[prIdx + 1];
    const head = argv[prIdx + 2] ?? "HEAD";
    if (!base) {
      console.error("Usage: bun scripts/check-repo.ts [--pr-diff <base> [head]]");
      process.exit(2);
    }
    const changed = git(["diff", "--name-only", `${base}...${head}`]).trim().split("\n").filter(Boolean);
    if (changed.includes("listings.json")) {
      const beforeListings = git(["show", `${base}:listings.json`]);
      const afterListings = git(["show", `${head}:listings.json`]);
      errors.push(...checkListingDiff(beforeListings, afterListings));
    }
    const beforePkg = JSON.parse(git(["show", `${base}:servers/act-mcp/package.json`])) as { version: string };
    const afterPkg = JSON.parse(git(["show", `${head}:servers/act-mcp/package.json`])) as { version: string };
    errors.push(...checkServerBump(changed, beforePkg.version, afterPkg.version));
  }

  if (errors.length) {
    for (const e of errors) console.error(e);
    process.exit(1);
  }
  console.log(`check-repo ok: ${files.length} file(s) scanned`);
}
