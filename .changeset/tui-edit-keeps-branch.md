---
"cognia-next": minor
---

CLI TUI: editing an earlier message no longer discards the rest of the conversation on submit. The TUI first says what the edit replaces, then offers to fork into a new session that keeps the original (the default), cut this session in place, or keep editing. Under `--no-session` the fork stays in memory.
