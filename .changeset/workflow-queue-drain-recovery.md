---
"cognia-next": patch
---

Queued workflow runs no longer stay stuck when a slot frees while the queue is being drained, and a queued run that cannot start (for example, its workflow no longer validates) now fails instead of holding a concurrency slot forever.
