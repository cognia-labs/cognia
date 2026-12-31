---
"cognia-next": patch
---

Log files stay within their size while Cognia runs, on the desktop, on an always-on host and in the worker daemon. When the disk is full, new log lines are dropped instead of filling memory or stopping the host, and the log says how much is missing. The performance page lists the latest recorder traces again.
