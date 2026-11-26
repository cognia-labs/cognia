---
"cognia-next": patch
---

Turning off a trace destination stops the sidecar sending to it at once: the request in flight and its retries are cancelled, and a Langfuse destination switched off while it was still loading no longer sends what it had queued. A receiver that rejects part of a batch or answers with a web page is reported in the logs instead of counted as delivered, a PostHog project listed twice is sent to once, the first turn after start-up waits for telemetry to be ready, and each turn of a long-lived conversation is traced as its own turn rather than under the first one.
