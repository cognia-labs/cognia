---
"cognia-next": patch
---

Code Graph can now index a large repository without running out of memory. The pass that links calls, imports and inheritance across files used to hold every reference in the repository at once. On a repository of about 34,000 files it grew past 9 GB and the sidecar or CLI process died. It now works through the references a page of names at a time, and a full build of that repository now finishes in about six and a half minutes, staying under 750 MB. An ambiguous link records how many other symbols share its name instead of listing each one.

If indexing is interrupted while it links references, for example because the app quits, the next search finishes the job. Before, the index kept no cross-file links until a file changed.
