---
"cognia-next": patch
---

Web Vitals now record in-app navigations as their own visits, each with its own route, beside the page load instead of discarding them, so a slow navigation is no longer hidden behind a fast first load. FID, which was never measured, is gone from the panel. With telemetry sampling below 100%, every update of one measurement is sampled together, so a destination can no longer keep an early value while the final one is dropped.
