---
"cognia-next": patch
---

Fix Bot agent-turn unattended tool approvals: pause the outer Bot execution-time budget during approval waits (with a bounded cumulative approval-wait ceiling), unify the turn's execution and approval run identity with parent lineage and project scope, resolve hashed long interrupt IDs for desktop cockpit Approve/Deny actions, surface and route child tool approvals in Bot run details, harden permission mode validation and handler runCharacterTurn lineage, and fix Bot cancellation subtree cleanup and delivery heartbeat resilience.
