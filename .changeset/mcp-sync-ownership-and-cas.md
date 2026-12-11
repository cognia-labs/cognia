---
"cognia-next": patch
---

Restrict MCP agent config `managedNames` and tombstones to namespaces actually projected to each target agent, reject unsupported Codex/Claude Desktop transports before mutating existing files (M01), and add transactional generation/lease CAS guards to `drainMcpSyncJobs` so stale syncs cannot overwrite newer edits or tombstones (M02).
