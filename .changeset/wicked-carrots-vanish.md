---
"cognia-next": patch
---

Reduce development memory by limiting Tailwind scans, skipping browser-only modules during server rendering and fixing repeated translation errors for Sync and Plugin libraries. Retire stale stylesheets after successful or failed desktop hot updates and pause job and CLI polling while the window is hidden. Bound the history of render and startup timings and drop queued compilation requests from closed windows. Load plugin evaluation and image generation clients on demand and cancel pending requests if the active account changes. Defer the tokenizer, plugin embedding adapter, audio codecs and workflow export tools until needed.
