---
"cognia-next": patch
---

Changing telemetry or Langfuse settings no longer restarts the agent sidecar, so a reply in progress keeps streaming: the new destinations apply in place, and whatever was still queued for the old ones is discarded instead of sent.
