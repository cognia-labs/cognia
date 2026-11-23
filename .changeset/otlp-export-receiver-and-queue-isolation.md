---
"cognia-next": patch
---

Telemetry export no longer sends queued data after you turn trace export off or point it at a different collector, and a collector that rejects part of a batch now shows as degraded with the rejected count instead of healthy. Trace IDs are sent as standard OTLP hex, so stock OpenTelemetry collectors accept them.
