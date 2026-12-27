---
"cognia-next": patch
---

Fix session context statistics accuracy and cross-conversation persistence across sidecar, standalone, and external agent lanes. Capture last main-loop single-step window occupancy and bounded summary snapshots before Claude Agent SDK session teardown, separate live per-step streaming usage (`metadata.stepUsage`) from settled turn billing totals (`metadata.usage`) to eliminate multi-step double-counting and 100% window spikes, persist context snapshots on `sessionState` and `sessionUsage` behind a shared per-session Zustand store so switching conversations or opening Companion/cold previews no longer drops context stats, and align breakdown classification, CJK/attachment estimation, branch filtering, split-view reads, and UI surfaces.
