---
"cognia-next": patch
---

Traces now record how a turn really ended. A failed sidecar turn, a step limit, a Stop or an MCP tool that answered with an error no longer show as successful. Tool calls still open when their turn ends close as incomplete instead of lingering, and a long turn that keeps making progress is no longer cut off as stale after 30 minutes. Standalone chat books each failed provider attempt against the provider that ran it, and credits usage and cost to the provider that actually answered.
