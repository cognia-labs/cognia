---
"cognia-next": patch
---

Plugin audit log and usage data: deleting a plugin's records can no longer bring them back when a write that was still running fails and retries, a burst of permission checks during a slow write no longer queues a flush per entry (the backlog is capped and the dropped count kept), and a retried usage batch no longer replaces a newer last error with an older one.
