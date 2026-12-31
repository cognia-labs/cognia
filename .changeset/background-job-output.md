---
"cognia-next": patch
---

Background job logs stay within their size when the disk is full or a log file cannot be replaced: new output is dropped and counted, and the log says how much is missing. Reading the output of a finished job goes on at the right place after the start of its log was removed, and the total space of all job logs is measured from the files, running jobs included.
