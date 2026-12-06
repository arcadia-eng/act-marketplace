---
description: Hand a task to an Act agent and get its result back
argument-hint: "[--model id] [--effort level] [--machine name] [--lane key] [--ephemeral] [--background] [--direct] <brief>"
---

Hand this to Act: $ARGUMENTS

Parse and validate flags + local app availability first:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/bun.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/delegate-parse.ts" $ARGUMENTS
```

If it exits 2, report its error and stop. Otherwise follow `mode` in its JSON output:

## Bridged route (`mode: "bridged"`)

1. Call `Agent` with `subagent_type: "act:worker"` passing `brief` and non-null `controls`.
2. Wait for the agent unless `background: true`, and return its message verbatim.
3. Do not arm `Monitor` on this route.

## Direct route (`mode: "direct"` and `monitorAllowed: true`)

1. Call `act_delegate` with `brief` and `controls`.
2. Arm `Monitor` with `sh "${CLAUDE_PLUGIN_ROOT}/scripts/bun.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/watch.ts" --thread <threadId>`, `timeout_ms: 1740000`, `persistent: false`, and a description naming `threadId`.
3. Report `threadId` and `lane`. Do not loop `act_check`.
