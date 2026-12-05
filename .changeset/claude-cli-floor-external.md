---
"cognia-next": patch
---

A Host that runs its own Claude Code executable (`COGNIA_CLAUDE_EXECUTABLE`, an adjacent or PATH `claude`) now refuses a version older than 2.1.332 before a session that uses `PreSkillShellCommand` hooks or external MCP servers, instead of letting the older CLI skip them silently; the bundled Claude Code needs no check and keeps its prewarm.
