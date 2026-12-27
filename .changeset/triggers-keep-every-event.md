---
"cognia-next": patch
---

Workflow triggers no longer drop events that arrive while the workflow is running or while the app is still starting: only events the workflow caused itself are skipped, and the cooldown counts per trigger.
