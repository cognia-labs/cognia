---
"cognia-next": minor
---

Several collaboration servers can share one database. Connection tickets work on any of them, and live changes, shared chat and Canvas reach people connected to different servers. A server told to stop (SIGTERM) now finishes its requests and stops at once; in a container it used to be killed after the grace period.
