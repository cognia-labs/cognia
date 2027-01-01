---
"cognia-next": patch
---

Servers: an operation whose result is not known is shown as "Result unknown" and holds its target until the agent reports or an operator closes it, instead of being queued again or shown as cancelled. A failed rollback or first release is no longer recorded as the running version, a hung operation no longer blocks its target for ever, and Compose snapshots, log collection, preflight checks and the choice of providers match what the target really supports. Update the controller and its agents together.
