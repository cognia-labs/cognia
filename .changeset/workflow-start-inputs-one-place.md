---
"cognia-next": patch
---

Workflows: a start input is read as `{{ $trigger.payload.<field> }}` however the workflow starts, instead of silently giving nothing when it was started through the API, MCP, an app, an agent tool or another workflow; the older `$trigger.payload.input.<field>` keeps working, and the editor's Run asks for the declared inputs first.
