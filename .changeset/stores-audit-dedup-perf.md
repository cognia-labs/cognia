---
"cognia-next": patch
---

Deduplicate persistence, account-bucket lifecycle, and mutation helpers across Zustand stores, eliminate redundant localStorage writes and quadratic hot paths, bound unbounded runtime caches, and narrow broad store subscriptions in always-mounted shell and chat consumers.
