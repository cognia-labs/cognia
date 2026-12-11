---
"cognia-next": patch
---

Harden visual workflow AI nodes: enforce strict full-label classification with optional fallback (W01), gate cloud `ai.embed` requests through `guardWorkflowEgress` (W02), and surface errors instead of silently falling back to deterministic hash vectors when semantic embedding fails (W03).
