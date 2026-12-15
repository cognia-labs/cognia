---
"cognia-next": patch
"@cognia/agent-cli": patch
---

Claude Agent SDK chats preserve message blocks, attachments and fork history across turns. Desktop and CLI sessions handle steering, interruption, manual compaction, and file checkpoint recovery more consistently. Usage reports separate per-turn totals from conversation context. Session management respects the original workspace and storage backend, and streamed text travels in fewer frames.
