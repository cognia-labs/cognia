---
"cognia-next": patch
---

`cognia-agent chat --no-session` now keeps the built-in Claude engine's conversation in memory: the Claude Agent SDK session lives in the sidecar's memory store and runs on a private temporary config home that is removed after every turn, so no session file is written, while multi-turn conversation keeps working. With an external agent (Codex, Claude Code, …), incognito chat warns at startup that the agent keeps its own session history, which Cognia cannot turn off.
