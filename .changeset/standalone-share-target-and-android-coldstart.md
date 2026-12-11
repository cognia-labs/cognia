---
"cognia-next": patch
---

Persist standalone Android and standalone PWA text shares directly as idempotent local conversation messages instead of enqueuing into the unconsumed Host outbound queue (P01), and persist optional title/text/url metadata in Android's `CogniaShareIntakeStore` manifest so launcher cold-start recovery preserves them alongside shared files (P02).
