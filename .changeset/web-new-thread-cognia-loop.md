---
"cognia-next": patch
---

Browser and standalone mobile: a new conversation now starts on the Cognia Agent engine instead of Claude Code, so a first message to a non-Anthropic provider reaches that provider instead of failing with "tauri-only command from web mode: gateway_get_status".
