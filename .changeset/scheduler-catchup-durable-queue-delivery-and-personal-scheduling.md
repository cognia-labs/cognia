---
"cognia-next": minor
---

Add unified missed-run catch-up policies, durable restart-resilient queued starts, separate notification delivery tracking & resend, and personal scheduling / condition monitoring:

- Add explicit `missedRunPolicy` (`"skip"` / `"latest"` / `"bounded-all"`) with shared slot planning across both App Scheduler tasks and Workflow cron triggers (`VisualWorkflow.triggerCronState` watermarks + Rust `CronDaemon` late-wake reporting), surfacing missed-run attention signals and workflow cron catch-up configuration.
- Persist buffered starts (`PendingQueuedStart`) atomically alongside `dispatch: "queued"` execution rows with configurable `queueRetentionMs` TTL so queued manual and overlapping runs recover in FIFO order across restarts instead of being cancelled as `interrupted-on-restart`.
- Separate notification delivery outcomes (`TaskExecution.delivery`) from task execution status, surface a `"delivery-failed"` attention signal and per-channel delivery ledger in `RunDetailSheet`, and add standalone `resendExecutionNotification` (retrying failed channels by default without re-running the task executor).
- Add one-shot next-run controls (`skipNextOccurrence` and `rescheduleNextOccurrence` with `nextRunOverride`), timezone-aware holiday/blackout `excludedDates` across scheduling, calendar projections, and backfill, plus `notifyOnlyOnChange` digest suppression and declarative `stopCondition` (`output-matches` / `output-changed` / `on-success`) auto-pausing.
