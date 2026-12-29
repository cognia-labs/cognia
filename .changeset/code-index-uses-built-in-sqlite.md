---
"cognia-next": patch
---

The code index runs on the SQLite that Node and Bun ship. The desktop app, the
CLI binary and the Host archive no longer carry a native SQLite module, so the
index cannot fail to load over one built for another platform or Node version.
