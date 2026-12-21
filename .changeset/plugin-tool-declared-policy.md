---
"cognia-next": patch
---

WASM and Python plugin tools now keep what their manifest declares for each tool: a tool marked not retryable is run once instead of being retried by the plugin-wide default, and its own timeout, file-access class, path parameters and approval requirement apply.
