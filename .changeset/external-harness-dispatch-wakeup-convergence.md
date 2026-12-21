---
"cognia-next": minor
---

Converge external-harness background wake-up, cross-engine child-run authority/grants, unified Host MCP filtering proxy, and Squad external delegation lifecycle:

- **Background wake-up (Desktop + Host Brain)**: enable durable `externalDispatch` acceptance and turn-end drain for external-harness sessions on desktop; extend `host-delivery-lane` and `runtime-brain` with `resolveHostSessionRuntime` (eliminating `deviceLane` wrong-runtime builtin wakes via `remoteExternalOwners`) and `HostExternalTurnRunner` using the 4-layer unattended permission stack (`createUnattendedPark` 30-minute push approval).
- **Child-run authority & grants**: enforce `LaunchChildRunInput.authority` on launched children across `agent`, `twin`, `external`, and `squad` targets, and add protocol-aware fail-closed `AgentCapabilityGrantV1` mapping for `external` and `squad` launches.
- **Unified Host MCP filtering proxy**: close `disallowedMcpToolPatterns` fail-open bypass and paired-host local MCP crash; extend sidecar `tool-host.ts` to proxy Cognia-managed upstream MCP servers at `/mcp/<name>` with filtered `tools/list`, four-axis `tools/call` policy + approval bridging, and Host-side `remote-run-service` mounting.
- **Squad delegation & external teammates**: isolate `team_delegate` external/background runs in worktrees (with read-only `plan` fallback for non-git directories), mount `team_*` collaboration tools on MCP-capable external teammates, add `team_delegation_status` / `team_collect_delegation`, durable `squadDelegations` persistence (Dexie v283), board comment + `coordinator.steer` completion delivery, `DelegationsPanel` result display, and A2A `waiting` reverse settlement.
