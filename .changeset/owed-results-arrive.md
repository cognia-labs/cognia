---
"cognia-next": patch
---

Projects: two threads started at once no longer exceed the thread limit, and stopping a thread while its message is being sent now stops it. Background work: a result your conversation has not received yet is no longer removed by history cleanup, and a result that arrives later no longer lets older notices past the hourly limit or the budget.
