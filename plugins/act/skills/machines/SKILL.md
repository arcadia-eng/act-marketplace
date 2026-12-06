---
name: machines
description: See and pick Act machines (this Mac, other Macs, a VPS). Use when work should run on a specific machine, or the user asks which machines are online.
---

# Machines

- Show `presenceDetail` verbatim; never invent a different cause.
- Do not select a machine the user did not name, unless they asked to balance load or use VPSs (then pass `machine: "auto"` on `act_delegate`).
- Never fan one task out across every machine. `act_fleet {machines: "*"}` reads all machines at once.
- A chat stays on the machine where it started; steering reaches it without `act_use_machine`.
