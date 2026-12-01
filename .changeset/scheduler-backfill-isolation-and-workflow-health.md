---
"cognia-next": patch
---

Fix scheduled-task backfill account isolation, workflow trigger registration health surfacing, and backfill/run status reporting:

- Pin `SchedulerDatabase.pinned()` to both database name and activation epoch, and lock `backfillTask` (plus sibling execution settlement and buffering paths) to the originating account, epoch, scheduler lifecycle, host ownership, pause state, and `maxRuns` quota so account switches, lock/re-unlock cycles, stops, deletions, or host migrations never execute remaining slots in another account.
- Reject workflow `pause()`/`resume()` when runtime trigger registration projection returns `{ ok: false, error }`, subscribe the workflow scheduler source to live registration health, drop `active` status and projected `nextRunAt` on registration failures, and surface a critical `registration-failed` attention signal and runtime registration fact in the Scheduler workbench.
- Replace raw execution-row counts with a structured `BackfillSummary` (`completed`, `failed`, `skipped`, `pending`, `running`, `cancelled`) across the scheduler store, `BackfillDialog`, and `action.scheduler.task.backfill` workflow node, and display `scheduledFor` plus localized `terminalReason` outcomes in `RunRow` and `RunDetailSheet`.
