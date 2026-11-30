---
"cognia-next": patch
---

Handing a delegation back after its handoff deadline passed now resolves the handoff instead of silently expiring it, overdue handoffs are flagged within a minute rather than only after a restart, and the attention panel no longer offers to dismiss them.
