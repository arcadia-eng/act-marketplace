# Boat MCP

Act runs this stdio server on macOS and Linux at `/opt/arcadia/boat/1.0.0/boat-mcp`. Initialize MCP before calling tools. Send one UTF-8 JSON-RPC message per line.

## Build and test

In `servers/boat-mcp`, use Bun 1.4 or later. Run `bun install` and `bun run build` to create `dist/boat-mcp`. Run `bunx tsc --noEmit` and `bun test`. Tests use OpenSSL for local TLS and need no Boat key.

## Configure the connection

Set these variables in the trusted launch configuration, not in the project or tool arguments:

| Variable | Use |
| --- | --- |
| `BOAT_API_KEY` | Required for tool calls. Use a scoped key or an Act Keep placeholder. Tool discovery does not need a key. |
| `BOAT_MCP_STATE_DIR` | Optional absolute path to the private journal directory. Defaults to `$XDG_STATE_HOME/boat-mcp` or `~/.local/state/boat-mcp`. Keep it across restarts. |
| `BOAT_MCP_BINDING_ID` | Required for Keep mutations and paged reads. A direct key defaults to its own binding. Set a stable ID for one approved caller and Boat account. Keep that ID when you rotate the key. Do not reuse it for another caller or account. |
| `BOAT_WORKER_ENVIRONMENT` | The only environment allowed for worker creation and lifecycle changes. Defaults to `base`. Use a dedicated environment for Act workers. |
| `BOAT_ORG` | The fixed Boat wallet for list, create, environment, and limits calls. Defaults to `personal`. |
| `BOAT_MCP_PROXY_URL` | Optional trusted HTTP or HTTPS proxy URL for a direct key. The server ignores ambient proxy variables for direct keys. |
| `BOAT_API_BASE_URL` | For uncompiled tests only. Accepts HTTP or HTTPS on `127.0.0.1` or `localhost`. The compiled binary ignores this variable and connects to `https://boat.dev/api/v1`. |

Restrict the upstream key to the required actions and resources. Keep mutation tools Off or Ask first in the MCP client until a person approves access. With a Keep placeholder, the server requires the local Act proxy and uses the launch trust roots. It does not follow redirects or disable TLS verification.

Use each page cursor with the same tool and binding. Cursors expire after 15 minutes or when the server restarts.

## Creation and retries

Keep the journal private across restarts. The server rejects group or public access to the directory, database or SQLite sidecars. It records the idempotency key and body hash before sending a request, then saves the receipt.

If creation times out, reuse the same `requestId` and arguments. After the retry window expires, check Boat inventory with the operator before creating another sandbox. Never delete the journal to retry.

## Workers

Creation and stop require account retention that allows snapshots. Stop and resume also require confirmed automatic disk snapshots. If Boat returns `worker_not_resumable`, delete the returned sandbox in Boat to avoid charges. The same request ID returns the same error.

Resume the same Act machine without enrolling it again. Never save a snapshot or template of an enrolled disk, fork it, share it or export it. Exclude `snapshot.write` and `sandbox.fork` from the worker key.

Check the auto-stop deadline with `get_sandbox`. Use `extend_worker_ttl` to move it later, never earlier.

## Disposable CI

Native CI requires an eligible paid plan. CI has no account credentials or snapshots. Boat retains a sandbox-local port token. Never enroll an Act device here.

Commands and deletion require a CI receipt for the active binding and current Boat safety flags. A label alone cannot authorize either action. Commands return status and exit code without logs. Check unknown outcomes before retrying.

Deletion is permanent. A receipt confirms acceptance only. Verify completion in Boat.
