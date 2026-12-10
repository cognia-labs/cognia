---
"cognia-next": patch
---

Fix mobile external-agent and execution environment P1 audit findings (F1–F4, F7–F10, F13):

- Protect secret non-blocking Codex Q&A inputs from falling back into plain chat messages and route paired non-blocking/blocking Codex & MCP form answers over `external_agent_resolve_decision` (`answers`) (F1, F7).
- Propagate mobile execution placement (`location`, `rootId`, `environmentId`, `worktreeName`, Git `base`) through `session.create`, honor explicit Git baselines in Host managed Task Workspace turns, and preserve local execution context across Host downward sync without shadowing handoff `workingDir` (F2).
- Honor validated thread-handoff `session.workingDir` ahead of project/agent defaults on paired external agent runs, and enforce project runtime environment placement on paired desktop Hosts just like desktop-local turns (F10, F13).
- Emit device-scoped `companion://needs-input` push notifications for external-agent approvals/forms/questions, expose `runStatus` reopen queries to rehydrate pending decisions and settled outcomes, persist Host native session ownership across Host restarts, and block blind duplicate Retry when Host execution outcome is unknown (F3, F8, F9).
- Surface explicit self-signed LAN SPKI pinning diagnostics across HTTP RPC, WebSocket event streams (`getEventStreamDirectRoute`), and mobile connection/settings UI surfaces when no Relay or publicly trusted route is available (F4).
