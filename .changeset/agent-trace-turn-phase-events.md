---
"cognia-next": patch
---

A chat turn's trace now marks when the turn was admitted, dispatched, produced its first text and first painted it, and each tool call shows how long it waited for permission and how that ended (allowed, denied, timed out with no answer, or interrupted). The answer is recorded the moment it is given, so a denied call can no longer lose it, and these events also reach remote OTLP and Langfuse exports as content-free codes and durations.
