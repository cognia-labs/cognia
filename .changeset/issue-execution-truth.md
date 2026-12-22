---
"cognia-next": patch
---

Issue runs and wakeups follow what really happened: a refused start no longer turns into a success and can be retried, a cancelled task frees its issue only once it has stopped, a timer that comes due in a paused project goes out once on resume, sub-issues finished or deleted together wake their parent once, and a project thread's first message and daily limit respect the coordinator's settings.
