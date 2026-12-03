---
"cognia-next": patch
---

Creating a scheduled task that cannot be armed no longer leaves a saved task behind that runs after a restart, and a retry creates it once. One-time tasks from the Scheduler Tools plugin and the scheduler skill read a time without a UTC offset in the task's time zone (refusing times a daylight-saving change skips or repeats) instead of the machine's local zone.
