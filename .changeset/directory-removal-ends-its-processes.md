---
"cognia-next": patch
---

Deleting or archiving a workspace, or removing a worktree, first ends the background processes that run in it. If one of them cannot be confirmed as ended, the directory stays, the message names the process, and you can choose "Stop again". Nothing new starts in a directory while it is being removed.
