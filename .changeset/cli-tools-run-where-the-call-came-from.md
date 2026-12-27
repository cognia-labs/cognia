---
"cognia-next": patch
---

Plugin CLI tools now run in the directory of the conversation or workflow run that called them, including its worktree or subproject, and stay there if you switch projects while a prompt is open or the call retries. Port and protocol limits in a plugin's network rules now also hold in the native host, so a redirect from an allowed local service can no longer reach another local port.
