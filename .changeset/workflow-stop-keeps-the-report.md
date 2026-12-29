---
"cognia-next": patch
---

Workflows: a step stopped by its timeout keeps what it had to report and is not repeated when its input may have been delivered. An event that could not start a run no longer uses up the trigger's cooldown, and a Bot no longer runs a workflow here that is pinned to another host.
