---
"cognia-next": patch
---

Workflows waiting for an outside event: an event sent with a correlation key now wakes only the run waiting with that key, never an older general wait. A wake that was interrupted halfway finishes on its own instead of leaving the run waiting, and a plugin that sends the same wake twice after an unclear answer no longer wakes a second run.
