---
"cognia-next": patch
---

Backup: archives are encrypted, uploaded and restored in small parts instead of in memory, and `cognia-server restore --from-object-store` uses the remote copy when the local one is damaged.
