---
"cognia-next": patch
---

Host storage: images saved again after a cleanup keep their data, an upgrade from the older database keeps its newest changes, a process that lost the database can no longer report a save it did not make, and `durability verify` and Host backups check every database of the account. A backup no longer includes its own output or uses twice its size in memory.
