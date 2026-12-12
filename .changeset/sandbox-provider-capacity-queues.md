---
"cognia-next": minor
---

A remote sandbox provider that is at its limit now queues the run visibly instead of running it outside the sandbox: the placement badge shows the run is waiting (for which resource, in what position), a provider that answers "full" is retried until the queue deadline, and a run still waiting then is refused rather than falling back. A Host's share of a provider can now also cap CPU, memory and storage, not just the number of sandboxes.
