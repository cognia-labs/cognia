---
"cognia-next": patch
---

Native OTLP export (builds with `otel-export`, such as `cognia-server`) now actually delivers its traces and metrics, follows the network proxy setting, and sends metrics to their own endpoint instead of one rewritten from the traces URL; the telemetry settings show the native exporter as not built in apps that leave it out.
