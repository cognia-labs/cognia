---
"cognia-next": patch
---

Workflow schedules: a long run no longer makes the next on-time slot count as missed, a paused trigger starts nothing that was already queued, catch-up after a restart no longer delays other workflows, an old schedule can no longer start a newly published version, 6-field cron and invalid timezones are checked before publishing, a slot delivered more than two minutes late follows the missed-run setting like other scheduled tasks, and the Scheduler shows the real next run and says when no Host runs a schedule.
