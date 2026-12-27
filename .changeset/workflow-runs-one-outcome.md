---
"cognia-next": patch
---

Workflow runs: a step that finished is recorded again instead of run again when the log refuses a write, a result that arrives just after the time limit counts, and a cancelled run ends only once its steps have stopped. Loops keep failed items, error branches and budget stops across a wait, a race drops the losing branch as soon as one arrives, and a pinned branch or loop result is used as it is. Waits of weeks work and survive a restart. Continuing from a step reuses only complete results, says which ones are missing and never runs earlier steps again. Queued runs keep their place.
