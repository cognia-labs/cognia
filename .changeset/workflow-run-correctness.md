---
"cognia-next": patch
---

Workflows now run what the editor shows: steps no trigger leads to and notes on the canvas no longer run, a catch path runs only after a failure, the run timeout fails the run and is shared by all its resumes, a join's wait limit works, nested parallel loops no longer stall, every loop round asks, waits and calls sub-workflows on its own, and a sub-workflow waiting in its queue is waited for instead of reported as failed.
