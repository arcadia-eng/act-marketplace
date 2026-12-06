---
description: Sign this plugin in to your Arcadia account, on a machine without the Act app
---

Run with a 10 minute timeout:

```bash
CLAUDE_PLUGIN_DATA="${CLAUDE_PLUGIN_DATA}" sh "${CLAUDE_PLUGIN_ROOT}/scripts/bun.sh" "${CLAUDE_PLUGIN_ROOT}/scripts/login.ts"
```

If the browser does not open, give the person the printed URL. Never read or print the saved token file.
