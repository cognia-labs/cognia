---
"cognia-next": patch
---

Langfuse traces queued for one project are no longer delivered to a project you switched to, and spans another request is still delivering are no longer reported as accepted. Turning desktop telemetry fully off no longer falls back to a collector named in the environment, saving or clearing the Grafana Cloud token takes effect immediately for the app and its sidecar, and a Grafana Cloud metrics endpoint is accepted.
