---
name: boat
description: Manage Boat workers and disposable CI sandboxes for Act tasks.
---

# Boat workers

## Worker selection and enrollment

1. List existing workers before you create a new worker.
2. Enroll a new worker through Devices in Act. Never ask for join codes, add links, or API keys in chat.
3. Use `resume_worker` for an enrolled worker. Boat restores the automatic private disk state that a normal stop saves.
4. Use the same Act machine ID. Do not enroll it again.
5. Wait until the Act machine ID is online before you delegate work.

Do not save snapshots or templates of an enrolled worker disk. Do not fork, share, or export the disk. Use a worker key that excludes `snapshot.write` and `sandbox.fork`.

## Auto-stop and cleanup

1. Pass a finite `ttlSeconds` when you create a worker.
2. If creation times out, retry with the same request ID and arguments.
3. Check the returned auto-stop deadline before and during long work. Use `extend_worker_ttl` before the deadline if work will continue.
4. Collect build and chat artifacts through `act files` before you stop the worker.
5. Use `stop_worker` when the worker is idle. Check its state with `get_sandbox` until it stops.

## Disposable CI sandboxes

1. Use CI sandboxes only for disposable CI and branch previews without account credentials. Boat retains a sandbox-local port-hosting token.
2. Use an eligible paid plan for native CI. A trial rejection is a plan limit, not a connector failure.
3. Do not enroll an Act device from a CI sandbox.
4. Use `create_ci_sandbox` to create the sandbox. If creation times out, retry with the same request ID and arguments.
5. Use `exec_in_ci_sandbox` to run a command. If the outcome is unknown, check the sandbox before you retry.
6. Use `destroy_ci_sandbox` when the check ends. Deletion is permanent.
