---
"cognia-next": patch
---

Agent hooks now respect managed decisions across external agents, plan steps, and CLI tools. Cancelled plans stay cancelled while hooks finish. Hook settings show timeouts in seconds and identify enabled built-in hooks that cannot run. Preview saved rules and test sample events locally, edit tool kinds and failure policies, and inspect timing and superseded decisions in traces. OpenCode users can reinstall the fleet plugin to pick up the listener cleanup fix.

Hook previews distinguish SDK model matching from local matching. The editor keeps undo history with the right rule and can check native Codex event support on desktop. Traces retain each rule’s identity, timing and final effect after permission and privacy decisions. Desktop AI SDK chats can opt into a short startup summary for trusted local workspaces.
