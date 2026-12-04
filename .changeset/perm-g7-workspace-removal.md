---
"cognia-next": patch
---

Workspaces: removing a workspace is now refused, with the reason, while one of its conversations is running or being handed off, and nothing new can start in it while the removal runs. A removal that stops part way stays on the workspace with what is done, what is left and why, and Retry finishes only what is left. Deleting a workspace's contents now pauses the schedules that post into its conversations (the confirm lists what happens to each schedule), skips schedules that run on another Host instead of failing, and keeps the workspace listed until cleanup such as the remote search index is finished. Saving, creating, archiving and restoring a workspace report success only once the change is stored, and a workspace deleted or archived on another device no longer stays listed or stays the active one.
