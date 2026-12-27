---
"cognia-next": patch
---

A workflow webhook waits for a reply only when its own branch has a reply step, a repeated delivery gets the same reply, and a late, failed or cancelled run is reported with its run id instead of a normal answer.
