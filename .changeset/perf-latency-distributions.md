---
"cognia-next": patch
---

Performance captures now record latency distributions (input delay, event processing, resource duration, frame gaps, app operations) instead of one p95 per second, and comparisons and budgets read the median and p95 of all events. A single slow second no longer drags a capture's p95 up, and busy seconds past 500 events keep their percentile.
