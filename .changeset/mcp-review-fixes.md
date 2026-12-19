---
"cognia-next": patch
---

Fix MCP review findings: deleting a duplicated server no longer deletes the original's credentials, and a duplicate gets a unique name; `@` resource mentions and MCP prompt commands use the right credential context; only text a person typed is sent to Claude as human input; MCP Apps keep their state when switching to fullscreen, and approval dialogs stay visible there; HTTP 401 detection no longer relies on error wording; a lost legacy SSE stream ends the relay instead of hanging requests; MCP chat surfaces reset on account switch and skip servers that cannot run; the bridge server refuses to start without its sidecar; the agent sync banner only warns about real drift; and a server that connects but cannot list its tools now trips the circuit breaker.
