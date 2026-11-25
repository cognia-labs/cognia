---
"cognia-next": patch
---

External agents such as Claude Code and Codex get Cognia's module tools again. The content-safety check on the tool list ran out of budget on a full session's tools (a CLI session offers about 140), so the tool server for external agents exited at start and the agent saw none of them. The same check could also fail Claude Agent SDK sessions while their plugin tools were set up, and refuse every send of a bot with prompt-injection protection on. Each tool's name, description and argument schema are now checked on their own. A tool whose text is flagged still withholds the list, and the error now names that tool.
