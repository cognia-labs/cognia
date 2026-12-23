---
"cognia-next": patch
---

Account sync recovers from a connection that died silently, never runs two connections at once, and releases its lock as soon as it is stopped. On Android versions before 8.0, uploads of binary files are no longer sent empty, and a request that has run out of time is not started.
