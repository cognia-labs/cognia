---
"cognia-next": patch
---

Fix 52 audit findings across agent dispatch, thread handoff, Host placement, Squad settlement, and IM long-wait / approval / continuity flows:

- Enforce execution-tree ownership on Renderer subagent cancel/collect/resume, prevent duplicate side-effect retries on foreground tool-capable dispatches, enforce external subagent tool/turn ceilings and fail-closed policy reads, route CLI external presets to their configured executors, and surface A2A `input-required`/`auth-required` states as waiting rather than completed.
- Harden cross-Host thread handoff provider/credential matching, carry portable tasks/plans/goals/checkpoints, guard freeze against concurrent transcript writes and TTL expiry races, preserve mobile target project bindings, fence Host placement leases against stale attempts, enqueue durable remote cancel on lost ACKs, and avoid settling Room→Squad outbox records on transient report-read errors.
- Fence inbound recovery leases and clean up 30-day purged runs, add overflow rejection notices, eliminate cross-conversation outbound starvation, enforce notification/card expiry and post-semaphore mute checks, preserve notification correlation across failover reroutes, and auto-close delayed approval cards.
- Harden IM workflow/plan/tool/issue approvals, atomic callback cleanup, synchronous expiry enforcement, display-hashed Feishu card control IDs, degraded-card text controls, retry projection updates, and cross-channel approval preview hydration.
- Honor cancellation in workflow `waitReply`, register headless Goal runs for abort and fence turn delivery behind generation checks, decouple Goal driver startup from ack errors with pause/resume handoff, preserve offline safety stop commands, reject expired `/resume #N` snapshots, make `/delegate` atomic and target-bound, bind verified human assignees and pause children on `/handoff`, record recovery child lineage and enqueue replies before completion, and make cross-channel continuity swaps atomic with visible partial-failure warnings.
