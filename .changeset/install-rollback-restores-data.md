---
"cognia-next": patch
---

When replacing a plugin fails after the new version already migrated its data, the rollback now puts the data back from the snapshot that migration took, so the restored version can start again; if no snapshot can bring the data back, the plugin stays stopped with an error saying why instead of failing to start.
