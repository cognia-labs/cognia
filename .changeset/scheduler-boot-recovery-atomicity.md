---
"cognia-next": patch
---

Hardened built-in task scheduler boot recovery: stale-execution cleanup now runs inside a single read-write transaction with conditional status checks so concurrent completions cannot be overwritten back to `cancelled`, transient DB errors during boot recovery are retried boundedly on subsequent periodic checks without interrupting post-boot runs, and claimed task slots keep their durable pending entry until immediately before executor dispatch so crashes before execution still recover cleanly.
