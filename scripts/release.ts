import { execFileSync } from "node:child_process";
import { checkPublicOneLine } from "./check-repo";

function run(cmd: string, args: string[]): void {
  execFileSync(cmd, args, { stdio: "inherit" });
}

if (import.meta.main) {
  const [tag, title, notes, ...assets] = process.argv.slice(2);
  if (!tag || !title || notes === undefined) {
    console.error("Usage: bun scripts/release.ts <tag> <title> <notes> [asset ...]");
    process.exit(2);
  }
  const errors = [
    ...checkPublicOneLine("release notes", notes),
    ...checkPublicOneLine("tag message", notes),
  ];
  if (errors.length > 0) {
    for (const e of errors) console.error(e);
    process.exit(1);
  }
  run("git", ["tag", "-a", tag, "-m", notes]);
  run("git", ["push", "origin", tag]);
  run("gh", ["release", "create", tag, ...assets, "--title", title, "--notes", notes]);
}
