---
name: review
description: Review the diff of an Act chat. Use when the user wants to see what an Act agent changed, or before trusting an Act chat's edits.
---

# Review an Act chat

- If the chat is `working`, wait with `act_check {waitSeconds: 600}` before reviewing a half-written tree.
- Use `act_check` for "what did it do" and `act_changes` for "what did it change".
- Never improvise `git checkout` to revert; use Act's review controls only when asked.
