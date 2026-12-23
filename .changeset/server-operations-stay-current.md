---
"cognia-next": patch
---

The Servers page keeps its operation list current when the event stream drops: it catches up on what changed, says whether it is live, reconnecting, polling or refused, and asks for a new token when the controller rejects the current one.
