---
"cognia-next": patch
---

Plugin data: tables kept by an earlier Cognia version are no longer dropped before they are copied, a data migration runs once across windows and before new unique indexes apply, a failed upgrade or rollback leaves the working version and its older snapshots usable, and deleting data never reaches the workspace you switched to meanwhile.
