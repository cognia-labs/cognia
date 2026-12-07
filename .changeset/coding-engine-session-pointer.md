---
"cognia-next": patch
---

Each conversation now remembers one engine conversation instead of several overlapping ones. Switching a conversation between Claude Code, the Cognia loop and an external agent starts the new engine from the transcript rather than resuming a stale session. A branched conversation stops re-forking from its parent every time it is reopened.
