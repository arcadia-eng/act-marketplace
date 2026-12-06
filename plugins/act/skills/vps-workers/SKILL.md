---
name: vps-workers
description: Run Act chats on the user's Linux VPSs instead of this Mac, to spread CPU and memory. Enroll a VPS as an Act machine, get a repository onto it, place chats by load, wait, collect, push and merge their work, and clean up. Use when the user wants Act agents on a VPS, more parallel agents than this Mac should carry, or load balanced across machines.
---

# Act agents on a VPS

Control plane stays on this Mac; place heavy/parallel chats on enrolled VPSs (never move Act Agents unless the user asks for `agentsHost: true`).

## Enroll and configure

1. Check `act_machines` first; if already listed, skip enrollment (use `act_configure_machine {upgrade: true}` if `outdated`). If `act` user already runs another node, add `ACT_USER=<name>`.
2. Get install command via `act_install_line {name}`, run over `ssh root@HOST '<line>'` (add `ACT_MEMORY_MAX=6G ACT_CPU_WEIGHT=20` on CI boxes), then `act_open_add_link {link}` and ask the user to approve on a member device (never web).
3. Run `act_doctor {machine}` and `act_models {machine}`. Sync provider auth only via vault; never copy tokens or auth files via `scp`, heredoc, `setup`, or prompts.
4. For private git repos, ask for a scoped token and run `act git setup` on the box; omit `--host` when the box uses SSH deploy keys.
5. Install toolchains as user `act` and restart `systemctl --user -M act@ restart act.service`; never edit the systemd unit or hand-wire `PATH`. Declare requirements via `act_configure_project {requires, path, env}`.
6. On `providers.heldBack`, use `act providers use-account <p>` only when the account copy should win, else `keep <p>`.

## Placement and cleanup

- `act_delegate {machine: "auto", repo, worktree: true, lane, model, prompt}` must always pass `model`. After initial clone, reuse `projectId` with that explicit `machine` (not `auto`).
- Approve `.act/worktree.json` on each machine via `act_configure_project {machine, projectId, approveWorktree: <fingerprint>}` before `setup`/`teardown`/`path`/`env` run.
- Cleanup: always run `act_archive {threadIds, removeWorktree: true}` before `act_delete_project {machine, projectId}` (`act_delete_project` alone keeps worktrees on disk). Leave the user's own repositories untouched.
