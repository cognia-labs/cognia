---
"cognia-next": patch
---

Removing a workspace is now refused while an agent is still working on one of its issues, and the workspace dialog says so, instead of deleting the run's record while its agent kept working. Cancel the run, then remove the workspace; nothing in the workspace is moved or deleted by the refused attempt.
