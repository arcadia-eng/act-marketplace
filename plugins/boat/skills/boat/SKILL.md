---
name: boat
description: Manage Boat workers and disposable CI sandboxes for Act tasks.
---

# Boat workers

For worker and CI creation, set `ttlSeconds`. After a timeout, retry with the same `requestId` and arguments.

## Workers

1. List existing workers before creating one. Enroll new workers in Act Devices. Never request join codes, add links or API keys in chat.
2. Use `resume_worker` for an enrolled worker. Wait for the same Act machine ID to come online before delegating. Do not enroll it again.
3. Check the auto-stop deadline before and during long tasks. Use `extend_worker_ttl` before it expires.
4. Collect artifacts with `act files`. Call `stop_worker` when idle and check `get_sandbox` until stopped.

A normal stop saves private disk state. Never save a snapshot or template of an enrolled disk, fork it, share it or export it. Exclude `snapshot.write` and `sandbox.fork` from the worker key.

## Disposable CI

Use `create_ci_sandbox` only for disposable CI and branch previews without account credentials. Native CI requires an eligible paid plan. Boat retains a sandbox-local port token. Never enroll an Act device here.

Run commands with `exec_in_ci_sandbox`. Check unknown outcomes before retrying. Finish with `destroy_ci_sandbox`. Deletion is permanent.
