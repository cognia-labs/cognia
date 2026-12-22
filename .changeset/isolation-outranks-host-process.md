---
"cognia-next": patch
---

A project that requires isolation no longer runs as a host process on an always-on host: the two settings cannot be saved together, and a run whose project already holds both is refused with the reason.
