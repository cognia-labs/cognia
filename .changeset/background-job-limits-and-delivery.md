---
"cognia-next": patch
---

A background command that an agent hands over to the app is stopped after 24 hours. One hour before, a notification says so, and the Job Center (also on a paired phone) shows the time and can extend it by 24 hours each time. Every result a conversation was not given yet now reaches it, however long the app was closed; a result older than 6 hours goes with the next turn of the conversation instead of starting one. A Monitor result is delivered later when the agent did not receive it. Starting several background commands at the same time no longer goes past the limit, ended jobs are kept for 30 days and at most 2,000 of them, and waiting for a job no longer uses the processor all the time.
