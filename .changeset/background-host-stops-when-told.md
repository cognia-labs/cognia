---
"cognia-next": patch
---

`cognia-agent serve` stops at once when its Host goes away or asks it to while the first connection is still being retried, and exits with code 78 when a later reconnect is refused instead of staying up without a Host. A worker replaces a workspace helper that stopped answering after a minute instead of waiting for it forever, large diffs from a worker are read up to twelve times faster, and `workflow-chat --desktop` exits with 1 after a broken or oversized frame.
