---
"cognia-next": patch
---

Project threads: Merge and Create PR on the thread board now use the GitHub client the watcher signed in with, including GitHub Enterprise repositories. CI, review and conflict feedback that a thread refused (or that waits while auto-fix is off) is no longer marked as sent, so it is offered again instead of being lost after a restart. A thread waiting on you (an approval, a declared block, a failed turn) is never auto-resolved, and a resolved thread with a pending approval shows as waiting.
