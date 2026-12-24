---
"cognia-next": minor
---

Account sync preview, phase 3b: a new device downloads an encrypted snapshot of your account instead of replaying every change ever made (5.6 MB instead of 44 MB for 10,000 messages), and an interrupted download goes on where it stopped. Your devices write these snapshots on their own, so the stored history no longer grows without end, and a device that was away for a long time catches up without losing its offline edits. A device whose local data was cleared now also gets back what it had written itself. Still off unless the account sync build flag is on.
