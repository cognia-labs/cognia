---
"cognia-next": patch
---

Account sync: a new device can start on a sync service that does not offer snapshots yet, instead of stopping at its first download. After a failure, sending and receiving each keep one planned retry, so a poor connection no longer piles up requests, and closing or changing the account ends a request that was still waiting.
