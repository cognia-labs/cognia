---
"cognia-next": patch
---

Compose self-updates no longer give the update agent the Docker socket: it reaches Docker through a second docker proxy that only lets it recreate cognia-server from a digest-pinned image, with nothing wider than the container it replaces.
