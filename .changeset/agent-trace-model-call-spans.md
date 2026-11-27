---
"cognia-next": patch
---

Traces now show each model call of an AI SDK turn as its own step, with its model, tokens, latency and status, in both the sidecar runtime and the in-browser engine. The turn's usage is still counted once, the sidecar's copies stay in the local trace view instead of reaching remote OTLP, Langfuse or PostHog exporters a second time, and evaluation runs no longer count these calls as extra steps.
