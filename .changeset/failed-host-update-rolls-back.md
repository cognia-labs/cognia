---
"cognia-next": patch
---

A Host installed with Docker Compose goes back to its previous version by itself when an update fails. Until now the default settings refused every such rollback, because they asked for a version that has not been released. A version whose number cannot be read is still not returned to, and the update status now says so.
