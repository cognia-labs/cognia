---
"cognia-next": minor
---

Safe boot now really pauses work left over from the failed start: interrupted workflow runs, connector jobs, bot deliveries, overdue scheduled tasks, queued chat turns, Agent Team runs and background tasks wait instead of replaying, while new messages and new work keep flowing. Each page says how much is paused and why, and "Resume automatic tasks" runs it at once without a restart.
