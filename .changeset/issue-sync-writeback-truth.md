---
"cognia-next": patch
---

Issue sync reports write-backs truthfully: editing a field back to a value sent earlier is pushed again instead of reusing the earlier job, a GitHub write-back that failed or was refused is reported as such (failed ones are retried as a new write), and resolving a sync conflict whose write the board refused keeps the conflict open and says why.
