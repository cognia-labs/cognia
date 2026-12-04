---
"cognia-next": patch
---

A2A agents: a dropped stream or a still-running task is now followed to its end (resubscribe, then backoff polling for up to an hour) instead of ending the turn after one look, and repeated status messages are no longer shown twice.
