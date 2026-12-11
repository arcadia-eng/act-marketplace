# Boat MCP

Boat MCP is a local stdio server for Boat sandbox reads, worker lifecycle, and disposable CI.

The controller runs on macOS and Linux. The Act connector expects the executable at `/opt/arcadia/boat/1.0.0/boat-mcp`.

## Build and test

Use Bun 1.4 or later. Run `bun install` and `bun run build` to write `dist/boat-mcp`. Run `bunx tsc --noEmit` and `bun test` after the build. The tests use OpenSSL to make a local TLS certificate. They do not need a Boat account or key.

From the `act-marketplace` repository root, run `bun run validate && bun test && bun run typecheck && bun run check-repo`.

Run the executable directly from the MCP client. The server uses one UTF-8 JSON-RPC message per line. Complete the MCP initialization handshake before calling a tool.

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

## Operate a sandbox

Reuse the same `requestId` and arguments for uncertain worker or CI creation. The journal stores the UUID key and body hash before the server sends the request. It also stores the receipt. An unresolved request outside the safe retry window requires a person to reconcile inventory at Boat before requesting another creation. Do not delete the journal to retry a creation. The server refuses to open a journal directory, database, or SQLite sidecar with group or other permissions.

Worker creation and stop refuse zero data retention or account settings that turn off snapshots. If Boat creates a worker without snapshots, `worker_not_resumable` returns its sandbox ID. Delete that sandbox in Boat to avoid compute charges. A retry with the same request ID returns the same error without creating another sandbox.

Stop and resume require Boat to confirm that automatic disk snapshots are enabled. A normal stop saves private disk state. Resume restarts the same enrolled VM with the same Act machine ID. Do not enroll it again. Use `get_sandbox` to check state.

Do not save snapshots or templates of an enrolled worker disk. Do not fork, share, or export the disk. Exclude `snapshot.write` and `sandbox.fork` from the worker key.

Check the returned auto-stop deadline during long work. Use `extend_worker_ttl` before the worker reaches the deadline. This tool cannot move the deadline earlier.

## Operate a CI sandbox

CI starts without account credentials or snapshots. Boat retains a sandbox-local port-hosting token. Native CI requires an eligible paid plan. Do not enroll an Act device from a CI sandbox.

Commands require a CI receipt for the active binding and current Boat metadata that confirms the sandbox is safe for CI. A worker cannot pass this check by changing its label. Commands return status and exit code, not stdout or stderr. If the outcome is unknown, check the sandbox before you retry.

Deletion requires the same checks as a command. Deletion is permanent. A receipt means Boat accepted the request. Check the deletion operation at Boat to verify completion.
