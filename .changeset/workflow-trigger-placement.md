---
"cognia-next": patch
---

Workflow triggers: an event that is delivered again stays on the Host that took it first, even when load or the Run Policy has changed since. When every Host is full, "auto" placement now queues or refuses the run on this Host as the workflow's overflow setting says, instead of dropping it. Publishing a workflow again no longer replays the times it would have run while it was unpublished.
