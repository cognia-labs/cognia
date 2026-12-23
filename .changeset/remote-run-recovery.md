---
"cognia-next": patch
---

A task sent to a remote worker survives a dropped connection better: a retry finds the task it already started, a run that was never delivered is cancelled instead of blocking the repository, and a worker that is being paused passes new work on to another one.
