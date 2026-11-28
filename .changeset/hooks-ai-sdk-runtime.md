---
"cognia-next": minor
---

Chats on the AI SDK runtime now run your settings.json hooks. `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`, `StopFailure`, `SessionStart`, `SessionEnd` and `PreCompact` fire as they do on the Claude Agent SDK runtime. A hook can block a prompt or a tool call, rewrite a call's input, ask for or approve a call, and add context the model reads. A hook's approval never skips a prompt you must answer yourself, and a hook that asks for approval where nobody can answer stops the call instead of running it.
