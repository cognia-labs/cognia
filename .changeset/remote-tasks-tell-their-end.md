---
"cognia-next": minor
---

Work paused at an external agent stays yours to answer after a restart or a long wait, takes the result of a task that finished meanwhile instead of starting it again, and is only called stopped once the agent confirmed it. Plugins that dispatch a subagent in the background now get a handle at once and can read its result with `agent.getSubagentRun`
