---
"cognia-next": patch
---

Performance Hotspots now reports p50/p95 for long spans (20 s, 60 s, 2 min) instead of flattening them all to 33.6 s, and marks a percentile beyond 4 h as "≥". The renderer and the Rust registry share one latency bucket table.
