---
"cognia-next": patch
---

Codex, A2A and ACP agents: a reply can no longer pick up late text, images or token counts of the message before it, a second message on a session that is still working is refused instead of getting the same answer, and a stop the agent did not confirm is shown as such instead of as idle. A message the agent may already have received is never sent again by itself, an A2A task that finished while Cognia was closed appears as its own message, and Codex gets changed instructions again when the turn that carried them was refused.
