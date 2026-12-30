---
"cognia-next": minor
---

Plugin API: `ctx.bots.listInstallations()` and `ctx.bots.onInstallationsChange()` tell a plugin which of its Bots are installed and whether each may still use its account, without a run. A plugin's view can hide what a Bot read as soon as the Bot is switched off or its account is switched, revoked or removed.
