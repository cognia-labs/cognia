---
"cognia-next": minor
---

A scheduled task that runs after an event can say on which outcomes it runs: succeeded, failed or cancelled. It runs on success only unless you choose otherwise, and that now also applies to the event tasks you already have, so choose "Failed" or "Cancelled" on the ones that must react to those. Squad, goal, plan and agent runs tell their end once, so a finished Squad no longer starts the next task twice and a goal cannot start itself again. Work that needs your acceptance shows as "To accept", and the tasks that follow it start after you accept it. A Bot's scheduled run now lasts until the Bot has handled the event, instead of ending when the event is queued.
