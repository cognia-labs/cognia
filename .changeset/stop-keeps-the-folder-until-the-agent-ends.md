---
"cognia-next": patch
---

When you stop a chat, its folder stays reserved until the agent has really stopped, for at most five seconds. Before, a chat waiting for the same folder could start while the stopped agent was still changing files in it.
