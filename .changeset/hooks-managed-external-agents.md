---
"cognia-next": minor
---

External agents now run your hooks where they can, and an agent that can't honour a managed hook no longer starts. A `UserPromptSubmit` hook can block a prompt to an external agent or add context to it, and a `PermissionRequest` hook can deny an agent's approval request. When your organisation's managed settings guard tool calls, OpenClaude, Pi and OpenCode V2 are made to check each call with the hook first. Other external agents can't be made to, so they are refused before they start, with a message naming each managed hook they can't enforce. Claude Code applies managed settings itself and starts as before. Cognia's own tools, when an external agent uses them on the desktop or in the CLI, now run your `PreToolUse`, `PostToolUse` and `PostToolUseFailure` hooks too.
