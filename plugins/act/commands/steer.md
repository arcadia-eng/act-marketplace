---
description: Send a follow-up into an existing Act chat
argument-hint: "<threadId> <message>"
---

Arguments: $ARGUMENTS

Split `threadId` and `text` with:

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/bun.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/steer-parse.ts" $ARGUMENTS
```

If it exits 2, ask for the missing argument and stop. Call `act_steer` with `threadId` and `text` (if `interrupted`, call `act_retry` first, then `act_steer`). Then call `act_check` once with `waitSeconds: 600` and return `reply.text` (or `needs_input` question) verbatim.
