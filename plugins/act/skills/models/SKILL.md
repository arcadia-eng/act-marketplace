---
name: models
description: Pick an Act model from provider quotas. Use when the user wants a model chosen by remaining plan, a free model, or before a long Act run that must not die on an exhausted window.
---

# Pick a model by quota

Pick the highest-headroom runnable model against local Act (signed via `localFetch` / `x-act-session-proof`):

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/bun.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/pick-model.ts" [--trivial]
```

From MCP tools instead, use `act_usage` and `act_models`; from the CLI, use `act usage --json` and `act sessions --models --json`.

When the user did not name a model or effort, omit both on `act_delegate` so the server default applies.
