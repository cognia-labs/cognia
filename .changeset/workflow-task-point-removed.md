---
"cognia-next": patch
---

The plugin extension point workflow.task, which no plugin could register, is removed. Workflow steps call plugin tools, and plugins add steps of their own with workflow.node.
