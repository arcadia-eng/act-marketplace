---
name: orchestrate
description: Orchestrate a fleet of Act chats from Claude Code. Delegate, steer, check, and collect results across lanes and machines, and arm the watcher instead of polling. Use when the user wants several Act agents, lanes, or a long Act task.
---

# Orchestrating Act

## Delegation choices

- Give each line of work one `lane` on `act_delegate`; continue with `act_steer` on `threadId`.
- Omit `model` and `effort` unless the user named them or `models` picked one.
- Pass `multitask: false` for single-line work and scan lanes; pass `multitask: true` only when two or more parts can run in parallel.
- For concurrent edits in one repo, pass `worktree: true`. If the repo's `AGENTS.md` defines its own worktree/landing workflow, create the tree that way and pass `workspace` without `worktree: true`.
- On `grant_needed` or `outside_grant`, ask the user to allow the folder in `Settings > App access > Apps > <client> > Add projects`; never work around via another folder.
- Use `onQuota: "wait"` (or `"fallback"` with user-approved `fallbacks`) for unattended lanes; never invent unapproved fallbacks.
- For structured output, pass `schema` and read `lane.result` rather than parsing prose. Read full replies from `reply.text` (`lane.lastReply` only points at it).
- For background batches, use one batch watcher instead of one `act:worker` subagent per chat (and never both on one chat).

## Watchers and channels

- Interactive sessions run the plugin monitor over `${CLAUDE_PLUGIN_DATA}/follow.json`. Add/remove filters with `watch.ts --follow --add|--remove --lane-prefix <p> --thread <id>`, and remove finished filters.
- For a single batch without adding to `follow.json`, run `sh "${CLAUDE_PLUGIN_ROOT}/scripts/bun.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/watch.ts" --fleet --lane-prefix <p> --cursor /tmp/watch-<p>.json --machines "*"` via `Monitor` (`timeout_ms: 1740000`, `persistent: false`). On hosted MCP without the local app, wait on `act_fleet {waitSeconds}`.
- In `-p` sessions (no plugin monitor), arm `watch.ts --follow --forever --cursor "${CLAUDE_PLUGIN_DATA}/follow.json"` with `persistent: true` and no `timeout_ms`.
- With `ACT_CHANNEL=1`, name chats in `channel.json` or `follow.json`, never both.
- Never retry a `parked` lane. Answer `asks while it works` (`AskParent`) promptly with `act_steer`.

## Work orders and context handoff

- End work orders with: "Ask me with AskParent when a question comes up whose answer changes what you deliver, and keep going; small choices are yours to make and mention in your report. Put a decision you still need when you finish in a closing paragraph that starts `Decision for the lead:`."
- When `lane.context` exceeds half the window, start the next work order as a fresh chat on that chat's branch (`act_delegate` with a new `lane` and `base`).
- Call `act_handoff` before ending a long session with live lanes. Never land repos with custom landing scripts via `act_merge_worktree` or `act_push_worktree`.
