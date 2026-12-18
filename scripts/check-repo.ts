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

interface ListingEntry {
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

export function checkPublicOneLine(
  label: "release notes" | "tag message" | "commit message" | "PR title",
  raw: string,
): string[] {
  const line = raw.replace(/\r?\n$/, "");
  if (!line.trim()) return [`${label} must be a non-empty single line`];
  const errors: string[] = [];
  const [subject, ...rest] = line.split(/[\r\n\u0085\u2028\u2029]/);
  if ([...subject!].length > 72) {
    errors.push(`${label} exceeds 72 characters (${[...subject!].length})`);
  }
  if (rest.length) errors.push(`${label} must be a non-empty single line`);
  const document = /\.(?:md|mdx|markdown|rst)\b|\b(?:internal|private)[ -]+(?:docs?|documentation|process|playbook|runbook)\b/i;
  const path = /(?:^|[\s("'`])(?:~?\/|\.\.?\/|[a-z]:\\|docs\/)\S+/i;
  if (document.test(line) || path.test(line) || /^\s*[-*•]\s/.test(line)) {
    errors.push(`${label} must be a public summary without document or process references`);
  }
  if (SECRET_PATTERNS.some(p => p.re.test(line))) errors.push(`${label} contains a credential pattern`);
  return errors;
}

export function checkCommitMessages(messages: readonly string[]): string[] {
  return messages.flatMap(msg => checkPublicOneLine("commit message", msg));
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

  const oneLineFlags = [
    ["--release-notes", "release notes"],
    ["--tag-message", "tag message"],
    ["--commit-msg", "commit message"],
    ["--pr-title", "PR title"],
  ] as const;
  for (const [flag, label] of oneLineFlags) {
    const index = argv.indexOf(flag);
    if (index < 0) continue;
    const value = argv[index + 1];
    if (value === undefined) {
      console.error(`Usage: bun scripts/check-repo.ts ${flag} <text>`);
      process.exit(2);
    }
    errors.push(...checkPublicOneLine(label, value));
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
    const log = git(["log", "--format=%B", "-z", `${base}..${head}`]);
    errors.push(...checkCommitMessages(log.split("\0").slice(0, -1)));
  } else if (process.env.GITHUB_EVENT_NAME !== "pull_request") {
    const eventPath = process.env.GITHUB_EVENT_NAME === "push" && process.env.GITHUB_EVENT_PATH;
    const event: { commits?: { message: string }[] } = eventPath ? JSON.parse(readFileSync(eventPath, "utf8")) : {};
    const messages = event.commits?.map(commit => commit.message);
    errors.push(...checkCommitMessages(messages?.length ? messages : [git(["log", "-1", "--format=format:%B", "HEAD"])]));
  }

  if (errors.length) {
    for (const e of errors) console.error(e);
    process.exit(1);
  }
  console.log(`check-repo ok: ${files.length} file(s) scanned`);
}
