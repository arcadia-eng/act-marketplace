---
name: models
description: Pick an Act model from provider quotas. Use when the user wants a model chosen by remaining plan, a free model, or before a long Act run that must not die on an exhausted window.
---

# Pick a model by quota

Use the local Act catalog and provider quotas to pick a runnable model. A null `leftPercent` means the provider reported no window.

```bash
sh "${CLAUDE_PLUGIN_ROOT}/scripts/bun.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/pick-model.ts" [--trivial]
```

For hosted MCP, use `act_usage` and `act_models`.

When the user did not name a model or effort, omit both on `act_delegate` so the server default applies.
