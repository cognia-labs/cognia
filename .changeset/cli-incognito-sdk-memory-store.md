---
"cognia-next": patch
---

`cognia-agent chat --no-session` and `cognia-agent run --no-session` now keep the built-in Claude engine's conversation in memory: the Claude Agent SDK session lives in the sidecar's memory store and runs (along with its native model hooks, which also disable session persistence) on a private temporary config home that is removed after every turn, so no session file is written, while multi-turn conversation keeps working. Because the private config home is isolated from the user's real Claude Code directory, user-level Claude Code settings, memory, and skills are not loaded in incognito mode (Cognia emits a warning when user settings are requested). With an external agent (Codex, Claude Code, …), incognito chat warns at startup that the agent keeps its own session history, which Cognia cannot turn off.
