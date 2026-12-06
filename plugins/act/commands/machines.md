---
description: List Act machines, and optionally select one
argument-hint: "[name to select]"
---

Arguments: $ARGUMENTS

Call `act_machines` and report each machine's name, presence, `thisMachine`, and `presenceDetail` verbatim.

If an argument names a machine, call `act_use_machine` with it (warn if not `online` or `degraded`). Pass `local` only when the user asked for this machine.
