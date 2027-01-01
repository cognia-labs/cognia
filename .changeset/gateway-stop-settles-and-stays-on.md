---
"cognia-next": patch
---

Model gateway: ending the app or server lets running requests finish, saves their usage and leaves the gateway turned on for the next start. A stalled error answer, a client that stops reading or a cancelled request no longer keeps slots or budget, unknown usage is no longer counted as zero, mixed-protocol account pools are translated, and refusals keep their reason, reset time and retry hint.
