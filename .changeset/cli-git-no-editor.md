---
"cognia-next": patch
---

CLI `/stack continue` (and every other git step the TUI runs) no longer starts the user's editor, which could not show under the TUI and left the command hanging until its 60-second timeout; the continued commit keeps its prepared message.
