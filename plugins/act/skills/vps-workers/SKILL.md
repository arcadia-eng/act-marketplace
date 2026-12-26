---
name: vps-workers
description: Run Act chats on the user's Linux VPSs instead of this Mac, to spread CPU and memory. Use a checkout on the worker, place chats by load, wait, collect their work and clean up. Use when the user wants Act agents on a VPS, more parallel agents than this Mac should carry, or load balanced across machines.
---

# Act agents on a VPS

Keep control on this Mac and place heavy or parallel chats on enrolled VPSs.

## Check enrolled machines

Use `act_machines` to find an enrolled machine, then check `act_doctor {machine}` and `act_models {machine}`. Never copy tokens or auth files.

## Placement and cleanup

- Choose a machine with a checkout of the repository. Pass its absolute folder as `workspace` in `act_delegate {machine, workspace, worktree: true, lane, model, prompt}`. Reuse the returned `projectId` on that machine.
- Approve `.act/worktree.json` on each machine via `act_configure_project {machine, projectId, approveWorktree: <fingerprint>}` before `setup`/`teardown`/`path`/`env` run.
- Cleanup: always run `act_archive {threadIds, removeWorktree: true}` before `act_delete_project {machine, projectId}` (`act_delete_project` alone keeps worktrees on disk). Leave the user's own repositories untouched.
