---
"cognia-next": patch
---

Undo is no longer offered for an external agent's turn while a command that the agent left in the background is still running and may still write files. It becomes available once that command ends. This covers agents started on this machine, outside a sandbox.
