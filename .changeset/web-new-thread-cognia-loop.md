---
"cognia-next": patch
---

Browser and standalone mobile: conversations (both new threads and existing, synced, or project-remembered threads) now run on the Cognia Agent engine instead of routing through Claude Code's desktop gateway, so messages to a non-Anthropic provider reach that provider instead of failing with "tauri-only command from web mode: gateway_get_status".
