---
"cognia-next": patch
---

Plugins keep a consistent state when the runtime refuses or restarts: a disable refused because another plugin still depends on it no longer saves the disabled setting, installing an unrelated package no longer marks a running GitHub Delivery as off, locking the account while plugins are still starting no longer blocks them after unlocking the same account, and restarting only the headless plugin runtime boots a new plugin manager and restores its tools.
