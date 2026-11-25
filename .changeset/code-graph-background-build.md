---
"cognia-next": patch
---

Code search no longer holds up a search while a repository's code index is still being built. A search waits up to 20 seconds. If the index isn't ready by then, the code part of the answer says how many files are indexed so far. The other sources still answer, and the index keeps building in the background. An index that is building is no longer closed when it sits idle or when other indexes push it out.

After a file changes, Code Graph now relinks only the references that change can affect, instead of every reference in the repository. On a repository of about 34,000 files, the search after an edit now answers in under two seconds. Linking now runs in small transactions and lets other work run between them, instead of holding the process for a minute at a time. A retrieval search now times out after two minutes instead of five.

An index written by an earlier version is rebuilt once, the first time it is used.
