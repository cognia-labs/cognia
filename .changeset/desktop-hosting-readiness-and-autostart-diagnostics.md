---
"cognia-next": patch
---

Surfaced desktop Host readiness blockers (locked local account, uninitialized scheduler, recovery safe mode, and OS sleep-prevention failures) in Desktop preferences, Connectivity overview, and the lock screen; added login-item effective status diagnostics and last verified login-launch receipts; and added a two-phase native liveness probe so hidden Host WebViews recover from main-thread hangs without false reloads during background timer throttling.
