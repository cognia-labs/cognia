---
"cognia-next": patch
---

Workspace Runtime: a stopped Agent no longer leaves child processes running, a stop sent while an Agent is starting cancels it, a failed start no longer blocks shutdown, and concurrent Cloud Browser creates respect the session limit and finish before shutdown returns.
