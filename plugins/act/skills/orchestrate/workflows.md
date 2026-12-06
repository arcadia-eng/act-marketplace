# Workflow runs from Claude Code

Use when `act_run_workflow` is exposed. If `runs_off`, ask the user to enable Workflows on that machine; never work around it.

## Rules

- Call `act_workflows {reference: true}` for the full runtime API instead of guessing signatures.
- Act workflow agents read workspace rules (`AGENTS.md`, `CLAUDE.md`, `.act/rules`, `.cursor/rules`) only; inline any user-level rules into briefs.
- Return compact summaries (counts, verdicts, paths) from workflow programs and write long findings to files.
- Before resuming an edited workflow, call `act_run_workflow {resume, path, dryRun: true}` first to surface parse/diff errors.
- Watch a run via `sh "${CLAUDE_PLUGIN_ROOT}/scripts/bun.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/watch.ts" --run <wfr_id> --cursor /tmp/watch-<wfr_id>.json`.
- For multi-lens reviews, mix at least two distinct model families picked dynamically from `act_models`.
