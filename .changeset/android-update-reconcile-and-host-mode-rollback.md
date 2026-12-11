---
"cognia-next": patch
---

Reconcile Android `awaiting-restart` update rows against live Play Core version/build state during boot restore and manual update checks (P03), and serialize/compensate desktop `setHostMode(true)` so OS autostart or close-behavior refusal rolls back `host_mode_set` and keeps the switch off (P04).
