---
"cognia-next": patch
---

Plugin activation now respects disabled dependencies and reports services still waiting after batch enable. Updates and rollbacks preserve runtime state and selected backups. The CLI asks for frontend trust per plugin, and plugin workers retain WASM data and propagate cancellation across Node calls.
