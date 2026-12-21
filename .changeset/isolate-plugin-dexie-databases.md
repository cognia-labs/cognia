---
"cognia-next": patch
---

Isolate plugin-declared Dexie tables into per-(accountDb, pluginId) IndexedDB databases so plugin lifecycle changes no longer close, bump, or block the core CogniaDB database.
